// Atlas Instagram DM bot — replaces the lost n8n workflow.
//
// One endpoint for every seller. Meta calls it for each Instagram DM; it finds the
// seller by Instagram account id, checks their on/off switch, ban list and trial,
// asks Gemini for a reply using the seller's prompt from the dashboard, sends it,
// and saves the lead into the seller's Instagram table so the dashboard shows it.
//
// Deploy:  supabase functions deploy instagram-webhook --no-verify-jwt
// Secrets: see README.md in this folder.

import { createClient } from "npm:@supabase/supabase-js@2";
import {
  buildGeminiRequest,
  buildLeadRow,
  buildSystemPrompt,
  type EchoMessage,
  extractEvents,
  graphBaseFor,
  type HistoryRow,
  type IncomingMessage,
  isActiveFlag,
  isBotEcho,
  isPausedByOwner,
  isTrialExpired,
  type Lead,
  nonEmpty,
  parseGeminiResponse,
  verifySignature,
} from "./lib.ts";

const env = (name: string, fallback = "") => Deno.env.get(name) ?? fallback;

const SUPABASE_URL = env("SUPABASE_URL");
const SERVICE_ROLE_KEY = env("SUPABASE_SERVICE_ROLE_KEY");
const META_VERIFY_TOKEN = env("META_VERIFY_TOKEN");
const META_APP_SECRET = env("META_APP_SECRET");
const GEMINI_API_KEY = env("GEMINI_API_KEY");
const GEMINI_MODEL = env("GEMINI_MODEL", "gemini-2.5-flash");
// Optional override; by default the host is chosen from each seller's token type.
const GRAPH_BASE_OVERRIDE = env("META_GRAPH_BASE");
// The setup page writes to `dev-app` but the dashboard reads `dev_app`; set this to whichever really exists.
const DEV_APP_TABLE = env("DEV_APP_TABLE", "dev_app");
const HUMAN_PAUSE_HOURS = Number(env("HUMAN_PAUSE_HOURS", "12"));
const HISTORY_LIMIT = Number(env("HISTORY_LIMIT", "12"));

const db = createClient(SUPABASE_URL, SERVICE_ROLE_KEY, { auth: { persistSession: false } });

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

type Level = "info" | "warn" | "error";

async function logEvent(level: Level, event: string, pageId: string | null, senderId: string | null, detail?: unknown) {
  const line = `[atlas] ${level} ${event} page=${pageId} sender=${senderId}`;
  if (level === "error") console.error(line, detail ?? "");
  else console.log(line, detail ?? "");
  const { error } = await db.from("atlas_events").insert({
    level,
    event,
    page_id: pageId,
    sender_id: senderId,
    detail: detail === undefined ? null : detail,
  });
  if (error) console.error("[atlas] could not write atlas_events", error.message);
}

function runInBackground(p: Promise<unknown>) {
  const safe = p.catch((e) => console.error("[atlas] background task failed", e));
  // deno-lint-ignore no-explicit-any
  const edge = (globalThis as any).EdgeRuntime;
  if (edge?.waitUntil) edge.waitUntil(safe);
}

async function fetchWithRetry(url: string, init: RequestInit, retries = 1): Promise<Response> {
  let res = await fetch(url, init);
  for (let i = 0; i < retries && (res.status === 429 || res.status >= 500); i++) {
    await new Promise((r) => setTimeout(r, 1500));
    res = await fetch(url, init);
  }
  return res;
}

// ---------------------------------------------------------------------------
// Seller lookup (tables written by the existing dashboard)
// ---------------------------------------------------------------------------

type Seller = {
  email: string;
  token: string;
  prompt: string | null;
  table: string | null;
  daysLeft: unknown;
};

async function findSeller(pageIds: string[]): Promise<Seller | null> {
  const { data: app, error } = await db
    .from(DEV_APP_TABLE)
    .select("client_email, insta_page_token, insta_prompt, insta_page_id")
    .in("insta_page_id", [...new Set(pageIds)])
    .limit(1)
    .maybeSingle();
  if (error) throw new Error(`${DEV_APP_TABLE} lookup failed: ${error.message}`);
  if (!app?.insta_page_token || !app?.client_email) return null;

  const { data: client, error: cErr } = await db
    .from("clients")
    .select("Instagram_Table, days_left")
    .eq("User_Email", app.client_email)
    .maybeSingle();
  if (cErr) throw new Error(`clients lookup failed: ${cErr.message}`);

  return {
    email: app.client_email,
    token: app.insta_page_token,
    prompt: app.insta_prompt ?? null,
    table: client?.Instagram_Table ?? null,
    daysLeft: client?.days_left,
  };
}

async function isBotSwitchedOn(table: string): Promise<boolean> {
  const { data } = await db.from(table).select("is_active").eq("id", 1).maybeSingle();
  return isActiveFlag(data?.is_active);
}

async function isBanned(table: string, sellerEmail: string, customerId: string): Promise<boolean> {
  const { data } = await db
    .from(table)
    .select("id")
    .eq("banned_ids", customerId)
    .eq("user_email", sellerEmail)
    .limit(1);
  return Array.isArray(data) && data.length > 0;
}

// ---------------------------------------------------------------------------
// Conversation memory
// ---------------------------------------------------------------------------

// Stores a message; returns false if this mid was already stored (duplicate delivery).
async function storeMessage(row: { mid: string | null; page_id: string; sender_id: string; role: string; text: string }) {
  const { data, error } = await db.from("atlas_messages").insert(row).select("id").single();
  if (error) {
    if (error.code === "23505") return { duplicate: true, id: null };
    throw new Error(`atlas_messages insert failed: ${error.message}`);
  }
  return { duplicate: false, id: data.id as number };
}

async function loadHistory(pageId: string, customerId: string, excludeMid: string): Promise<HistoryRow[]> {
  const { data } = await db
    .from("atlas_messages")
    .select("role, text, mid")
    .eq("page_id", pageId)
    .eq("sender_id", customerId)
    .order("created_at", { ascending: false })
    .limit(HISTORY_LIMIT + 1);
  return (data ?? [])
    .filter((r) => r.mid !== excludeMid)
    .slice(0, HISTORY_LIMIT)
    .reverse()
    .map((r) => ({ role: r.role, text: r.text }));
}

async function lastOwnerMessageAt(pageId: string, customerId: string): Promise<string | null> {
  const { data } = await db
    .from("atlas_messages")
    .select("created_at")
    .eq("page_id", pageId)
    .eq("sender_id", customerId)
    .eq("role", "owner")
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle();
  return data?.created_at ?? null;
}

// ---------------------------------------------------------------------------
// Gemini and Instagram
// ---------------------------------------------------------------------------

async function askGemini(prompt: string | null, history: HistoryRow[], text: string) {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent`;
  const res = await fetchWithRetry(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-goog-api-key": GEMINI_API_KEY },
    body: JSON.stringify(buildGeminiRequest(buildSystemPrompt(prompt), history, text)),
  });
  const json = await res.json().catch(() => null);
  if (!res.ok) throw new Error(`Gemini ${res.status}: ${JSON.stringify(json?.error ?? json).slice(0, 300)}`);
  return parseGeminiResponse(json);
}

async function sendInstagramMessage(token: string, customerId: string, text: string): Promise<string | null> {
  const res = await fetchWithRetry(`${graphBaseFor(token, GRAPH_BASE_OVERRIDE)}/me/messages?access_token=${encodeURIComponent(token)}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ recipient: { id: customerId }, message: { text } }),
  });
  const json = await res.json().catch(() => null);
  if (!res.ok) throw new Error(`Instagram send ${res.status}: ${JSON.stringify(json?.error ?? json).slice(0, 300)}`);
  return json?.message_id ?? null;
}

async function fetchUsername(token: string, customerId: string): Promise<string | null> {
  try {
    const res = await fetch(`${graphBaseFor(token, GRAPH_BASE_OVERRIDE)}/${customerId}?fields=username,name&access_token=${encodeURIComponent(token)}`);
    if (!res.ok) return null;
    const json = await res.json();
    return json?.username ?? json?.name ?? null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Leads -> the seller's Instagram table (what the dashboard shows)
// ---------------------------------------------------------------------------

// The dashboard's tables may not have an auto-increment id (it computes max+1 itself),
// and older tables may lack some columns. Handle both.
async function insertRow(table: string, values: Record<string, unknown>, minimal: Record<string, unknown>) {
  let current = values;
  let needId = false;
  for (let attempt = 0; attempt < 5; attempt++) {
    let payload = current;
    if (needId) {
      const { data: last } = await db.from(table).select("id").order("id", { ascending: false }).limit(1).maybeSingle();
      payload = { ...current, id: Math.max(Number(last?.id) || 0, 1) + 1 }; // id 1 is the settings row
    }
    const { error } = await db.from(table).insert(payload);
    if (!error) return null;
    if (error.code === "23502" && /"id"/.test(error.message)) {
      needId = true;
      continue;
    }
    if (error.code === "23505" && needId) continue; // another insert took that id; try the next one
    if (error.code === "PGRST204" && current !== minimal) {
      current = minimal;
      continue;
    }
    return `${error.code}: ${error.message}`;
  }
  return "insert failed after retries";
}

async function saveLead(seller: Seller, table: string, msg: IncomingMessage, lead: Lead) {
  const { data: existing, error: findErr } = await db
    .from(table)
    .select("id, username")
    .eq("user_email", seller.email)
    .eq("instagram_id", msg.senderId)
    .not("lead_num", "is", null)
    .limit(1)
    .maybeSingle();

  const username = existing?.username ?? (await fetchUsername(seller.token, msg.senderId));
  const row = buildLeadRow({ sellerEmail: seller.email, customerId: msg.senderId, username, lead, lastCustomerText: msg.text });
  const minimal = { user_email: row.user_email, lead_num: row.lead_num, lead_message: row.lead_message };

  if (!findErr && existing) {
    const { error } = await db.from(table).update(nonEmpty(row)).eq("id", existing.id);
    if (error) await logEvent("warn", "lead_update_failed", msg.pageId, msg.senderId, error.message);
    else await logEvent("info", "lead_updated", msg.pageId, msg.senderId, nonEmpty(row));
    return;
  }

  const err = await insertRow(table, row, minimal);
  if (err) await logEvent("error", "lead_insert_failed", msg.pageId, msg.senderId, err);
  else await logEvent("info", "lead_saved", msg.pageId, msg.senderId, nonEmpty(row));
}

// ---------------------------------------------------------------------------
// Main flows
// ---------------------------------------------------------------------------

async function handleCustomerMessage(msg: IncomingMessage) {
  const { pageId, senderId } = msg;

  const stored = await storeMessage({ mid: msg.mid, page_id: pageId, sender_id: senderId, role: "user", text: msg.text });
  if (stored.duplicate) return; // Meta delivered it twice

  const seller = await findSeller([pageId, msg.recipientId]);
  if (!seller) return logEvent("warn", "unknown_page", pageId, senderId, `No ${DEV_APP_TABLE} row with insta_page_id=${pageId}`);
  if (!seller.table) return logEvent("warn", "no_instagram_table", pageId, senderId, seller.email);
  if (isTrialExpired(seller.daysLeft)) return logEvent("info", "skipped_trial_expired", pageId, senderId);
  if (!(await isBotSwitchedOn(seller.table))) return logEvent("info", "skipped_bot_off", pageId, senderId);
  if (await isBanned(seller.table, seller.email, senderId)) return logEvent("info", "skipped_banned", pageId, senderId);
  if (isPausedByOwner(await lastOwnerMessageAt(pageId, senderId), new Date(), HUMAN_PAUSE_HOURS)) {
    return logEvent("info", "skipped_owner_took_over", pageId, senderId);
  }

  const history = await loadHistory(pageId, senderId, msg.mid);
  const decision = await askGemini(seller.prompt, history, msg.text);
  if (!decision) return logEvent("warn", "no_reply_from_gemini", pageId, senderId);

  // Store the reply before sending so its echo is recognised as the bot's own.
  const botRow = await storeMessage({ mid: null, page_id: pageId, sender_id: senderId, role: "model", text: decision.reply });
  let sentMid: string | null;
  try {
    sentMid = await sendInstagramMessage(seller.token, senderId, decision.reply);
  } catch (e) {
    // Not delivered: drop it from memory so the next reply doesn't assume the customer saw it.
    if (botRow.id) await db.from("atlas_messages").delete().eq("id", botRow.id);
    throw e;
  }
  if (sentMid && botRow.id) await db.from("atlas_messages").update({ mid: sentMid }).eq("id", botRow.id);
  await logEvent("info", "replied", pageId, senderId, { needs_human: decision.needsHuman, is_lead: decision.isLead });

  if (decision.needsHuman) await logEvent("warn", "needs_human", pageId, senderId, msg.text);
  if (decision.isLead) await saveLead(seller, seller.table, msg, decision.lead);
}

async function handleEcho(echo: EchoMessage) {
  const since = new Date(Date.now() - 10 * 60_000).toISOString();
  const { data: recent } = await db
    .from("atlas_messages")
    .select("mid, text")
    .eq("page_id", echo.pageId)
    .eq("sender_id", echo.customerId)
    .eq("role", "model")
    .gte("created_at", since);
  const mids = new Set((recent ?? []).map((r) => r.mid).filter(Boolean) as string[]);
  const texts = (recent ?? []).map((r) => r.text as string);
  if (isBotEcho(echo, mids, texts)) return;

  // The seller answered by hand: remember it so the bot steps back in this conversation.
  const stored = await storeMessage({ mid: echo.mid, page_id: echo.pageId, sender_id: echo.customerId, role: "owner", text: echo.text });
  if (!stored.duplicate) await logEvent("info", "owner_replied", echo.pageId, echo.customerId);
}

async function processWebhook(body: unknown) {
  const { messages, echoes } = extractEvents(body);
  for (const echo of echoes) {
    try {
      await handleEcho(echo);
    } catch (e) {
      await logEvent("error", "echo_failed", echo.pageId, echo.customerId, String(e));
    }
  }
  for (const msg of messages) {
    try {
      await handleCustomerMessage(msg);
    } catch (e) {
      await logEvent("error", "message_failed", msg.pageId, msg.senderId, String(e));
    }
  }
}

// ---------------------------------------------------------------------------
// HTTP entry point
// ---------------------------------------------------------------------------

Deno.serve(async (req) => {
  const url = new URL(req.url);

  // Meta's one-time webhook verification when you add the callback URL.
  if (req.method === "GET") {
    const ok = url.searchParams.get("hub.mode") === "subscribe" &&
      META_VERIFY_TOKEN !== "" &&
      url.searchParams.get("hub.verify_token") === META_VERIFY_TOKEN;
    return ok
      ? new Response(url.searchParams.get("hub.challenge") ?? "", { status: 200 })
      : new Response("Forbidden", { status: 403 });
  }

  if (req.method !== "POST") return new Response("Method not allowed", { status: 405 });

  const raw = await req.text();
  if (!(await verifySignature(raw, req.headers.get("x-hub-signature-256"), META_APP_SECRET))) {
    console.warn("[atlas] rejected request with a bad or missing signature");
    return new Response("Invalid signature", { status: 401 });
  }

  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    return new Response("Bad JSON", { status: 400 });
  }

  // Answer Meta straight away (it retries slow webhooks) and do the work in the background.
  runInBackground(processWebhook(body));
  return new Response("EVENT_RECEIVED", { status: 200 });
});
