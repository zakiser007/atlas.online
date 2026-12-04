// Pure logic for the Atlas Instagram bot: no database, no network.
// Everything here runs the same in Supabase (Deno) and in Node (tests).

export type IncomingMessage = {
  pageId: string; // the seller's Instagram account (entry.id)
  recipientId: string; // usually the same as pageId
  senderId: string; // the customer
  mid: string;
  text: string;
};

export type EchoMessage = {
  pageId: string;
  customerId: string; // the customer the seller (or the bot) wrote to
  mid: string;
  text: string;
};

export type Lead = {
  name: string | null;
  phone: string | null;
  wilaya: string | null;
  commune: string | null;
  product: string | null;
  notes: string | null;
};

export type BotDecision = {
  reply: string;
  isLead: boolean;
  needsHuman: boolean;
  lead: Lead;
};

export type HistoryRow = { role: "user" | "model" | "owner"; text: string };

// Instagram rejects DM text longer than 1000 characters.
export const INSTAGRAM_MAX_TEXT = 1000;

// Which Graph API host a token belongs to. Instagram Login tokens ("IGAA...") only work on
// graph.instagram.com; Facebook Page tokens ("EAA...") on graph.facebook.com. No version in
// the path: Meta then uses the app's default version, so the bot doesn't break when a
// pinned version expires. META_GRAPH_BASE (override) wins when set.
export function graphBaseFor(token: string, override?: string | null): string {
  if (override && override.trim()) return override.trim().replace(/\/$/, "");
  return token.startsWith("IG") ? "https://graph.instagram.com" : "https://graph.facebook.com";
}

// ---------------------------------------------------------------------------
// Meta webhook parsing
// ---------------------------------------------------------------------------

// Splits a Meta webhook body into customer messages and echoes (messages sent
// from the seller's account, by the bot or by the seller typing in the app).
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function extractEvents(body: any): { messages: IncomingMessage[]; echoes: EchoMessage[] } {
  const messages: IncomingMessage[] = [];
  const echoes: EchoMessage[] = [];
  if (!body || (body.object !== "instagram" && body.object !== "page")) return { messages, echoes };

  for (const entry of Array.isArray(body.entry) ? body.entry : []) {
    for (const ev of Array.isArray(entry?.messaging) ? entry.messaging : []) {
      const msg = ev?.message;
      if (!msg || msg.is_deleted || !msg.mid) continue;
      const text = typeof msg.text === "string" ? msg.text.trim() : "";
      if (!text) continue; // stickers, images, reactions: not handled in this version

      const senderId = ev?.sender?.id ? String(ev.sender.id) : "";
      const recipientId = ev?.recipient?.id ? String(ev.recipient.id) : "";
      if (!senderId || !recipientId) continue;

      if (msg.is_echo) {
        // Echo: the seller's account is the sender, the customer is the recipient.
        echoes.push({ pageId: String(entry.id ?? senderId), customerId: recipientId, mid: String(msg.mid), text });
      } else {
        messages.push({
          pageId: String(entry.id ?? recipientId),
          recipientId,
          senderId,
          mid: String(msg.mid),
          text,
        });
      }
    }
  }
  return { messages, echoes };
}

// Checks Meta's X-Hub-Signature-256 header (HMAC-SHA256 of the raw body with the app secret).
export async function verifySignature(rawBody: string, header: string | null, appSecret: string): Promise<boolean> {
  if (!header || !header.startsWith("sha256=") || !appSecret) return false;
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(appSecret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(rawBody)));
  const expected = Array.from(sig, (b) => b.toString(16).padStart(2, "0")).join("");
  const given = header.slice("sha256=".length).toLowerCase();
  if (given.length !== expected.length) return false;
  let diff = 0;
  for (let i = 0; i < expected.length; i++) diff |= expected.charCodeAt(i) ^ given.charCodeAt(i);
  return diff === 0;
}

// ---------------------------------------------------------------------------
// Seller settings (values written by the existing dashboard)
// ---------------------------------------------------------------------------

// The dashboard stores the on/off switch as the string 'true' / 'false'.
export function isActiveFlag(value: unknown): boolean {
  return value === true || value === 1 || value === "true" || value === "1";
}

// days_left is set to 7 at setup. Unknown/empty means "don't block".
export function isTrialExpired(daysLeft: unknown): boolean {
  if (daysLeft === null || daysLeft === undefined || daysLeft === "") return false;
  const n = Number(daysLeft);
  return Number.isFinite(n) && n <= 0;
}

// ---------------------------------------------------------------------------
// Phone numbers
// ---------------------------------------------------------------------------

const ARABIC_DIGITS = "٠١٢٣٤٥٦٧٨٩";
const PERSIAN_DIGITS = "۰۱۲۳۴۵۶۷۸۹";

// Normalises an Algerian phone number to 0XXXXXXXXX. Accepts +213 / 00213 / 213
// prefixes, spaces, dots, dashes and Arabic-Indic digits. Returns null if invalid.
export function normalizeAlgerianPhone(input: string | null | undefined): string | null {
  if (!input) return null;
  let s = "";
  for (const ch of String(input)) {
    const a = ARABIC_DIGITS.indexOf(ch);
    const p = PERSIAN_DIGITS.indexOf(ch);
    s += a >= 0 ? String(a) : p >= 0 ? String(p) : ch;
  }
  s = s.replace(/[\s.\-()]/g, "");
  s = s.replace(/^(\+213|00213|213)/, "");
  if (!s.startsWith("0")) s = "0" + s;
  if (/^0[5-7]\d{8}$/.test(s)) return s; // mobile: 05 / 06 / 07
  if (/^0[2-4]\d{7}$/.test(s)) return s; // landline
  return null;
}

// ---------------------------------------------------------------------------
// Gemini
// ---------------------------------------------------------------------------

export function buildSystemPrompt(ownerPrompt: string | null | undefined): string {
  const owner = (ownerPrompt ?? "").trim() || "(The owner has not written any instructions yet. Be polite, ask how you can help, and say the team will reply soon.)";
  return [
    "You answer Instagram direct messages for a small business in Algeria, on behalf of the owner.",
    "",
    "Rules:",
    "- Reply in the same language and dialect the customer uses: Algerian Darja (Arabic script or Latin letters/Arabizi), Modern Standard Arabic, French or English.",
    "- Keep replies short and friendly, like a real DM. No long paragraphs, no markdown.",
    "- Only state prices, products, stock, sizes, delivery fees and delivery times that appear in the owner's instructions. If something is not there, say the team will confirm shortly. Never invent anything.",
    "- When the customer wants to order, collect: full name, phone number, wilaya, commune, product, and size/colour/quantity if relevant. Ask only for what is still missing.",
    "- Payment is cash on delivery unless the owner's instructions say otherwise.",
    "- Set is_lead to true when the customer wants to buy, book or be contacted, or gives contact details. Fill lead with every detail you know so far (null for unknown).",
    "- Set needs_human to true if the customer is angry, asks for a person, has a complaint/refund/problem with an order, or asks something you cannot answer from the instructions.",
    "",
    "Owner's instructions (business details, products, prices, delivery):",
    '"""',
    owner,
    '"""',
  ].join("\n");
}

const NULLABLE_STRING = { type: "STRING", nullable: true };

export const GEMINI_RESPONSE_SCHEMA = {
  type: "OBJECT",
  properties: {
    reply: { type: "STRING", description: "The message to send to the customer." },
    is_lead: { type: "BOOLEAN" },
    needs_human: { type: "BOOLEAN" },
    lead: {
      type: "OBJECT",
      properties: {
        name: NULLABLE_STRING,
        phone: NULLABLE_STRING,
        wilaya: NULLABLE_STRING,
        commune: NULLABLE_STRING,
        product: NULLABLE_STRING,
        notes: NULLABLE_STRING,
      },
    },
  },
  required: ["reply", "is_lead", "needs_human"],
};

// Turns stored history + the new message into Gemini `contents`.
// Owner (human) messages count as the business side, like the bot's own.
// Consecutive turns from the same side are merged.
export function buildContents(history: HistoryRow[], newUserText: string) {
  const turns: { role: "user" | "model"; parts: { text: string }[] }[] = [];
  const push = (role: "user" | "model", text: string) => {
    const last = turns[turns.length - 1];
    if (last && last.role === role) last.parts[0].text += "\n" + text;
    else turns.push({ role, parts: [{ text }] });
  };
  for (const row of history) push(row.role === "user" ? "user" : "model", row.text);
  push("user", newUserText);
  return turns;
}

export function buildGeminiRequest(systemPrompt: string, history: HistoryRow[], newUserText: string) {
  return {
    systemInstruction: { parts: [{ text: systemPrompt }] },
    contents: buildContents(history, newUserText),
    generationConfig: {
      temperature: 0.4,
      maxOutputTokens: 2048,
      responseMimeType: "application/json",
      responseSchema: GEMINI_RESPONSE_SCHEMA,
    },
  };
}

const EMPTY_LEAD: Lead = { name: null, phone: null, wilaya: null, commune: null, product: null, notes: null };

function cleanField(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const t = v.trim();
  return t && t.toLowerCase() !== "null" ? t : null;
}

// Reads Gemini's generateContent response. Returns null when there is nothing
// usable to send (blocked, empty).
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function parseGeminiResponse(json: any): BotDecision | null {
  const parts = json?.candidates?.[0]?.content?.parts;
  if (!Array.isArray(parts)) return null;
  const raw = parts.map((p: { text?: string }) => p?.text ?? "").join("").trim();
  if (!raw) return null;

  // deno-lint-ignore no-explicit-any
  let data: any;
  try {
    data = JSON.parse(raw.replace(/^```(?:json)?\s*|\s*```$/g, ""));
  } catch {
    // Not JSON: use the text as the reply, no lead data.
    return { reply: truncate(raw), isLead: false, needsHuman: false, lead: { ...EMPTY_LEAD } };
  }

  const reply = cleanField(data?.reply);
  if (!reply) return null;
  const l = data?.lead ?? {};
  const lead: Lead = {
    name: cleanField(l.name),
    phone: normalizeAlgerianPhone(cleanField(l.phone)) ?? cleanField(l.phone),
    wilaya: cleanField(l.wilaya),
    commune: cleanField(l.commune),
    product: cleanField(l.product),
    notes: cleanField(l.notes),
  };
  return { reply: truncate(reply), isLead: data?.is_lead === true, needsHuman: data?.needs_human === true, lead };
}

export function truncate(text: string, max = INSTAGRAM_MAX_TEXT): string {
  return text.length <= max ? text : text.slice(0, max - 1).trimEnd() + "…";
}

// ---------------------------------------------------------------------------
// Leads (row shape used by the dashboard's Instagram table)
// ---------------------------------------------------------------------------

export function leadSummary(lead: Lead, lastCustomerText: string): string {
  const where = [lead.wilaya, lead.commune].filter(Boolean).join(", ");
  const bits = [lead.product, where, lead.notes].filter(Boolean);
  return bits.length ? bits.join(" | ") : lastCustomerText;
}

// Columns the dashboard reads: lead_message, lead_num (counted as "leads"),
// lead_name, lead_contact, instagram_id, username, full_name, user_email.
export function buildLeadRow(opts: {
  sellerEmail: string;
  customerId: string;
  username: string | null;
  lead: Lead;
  lastCustomerText: string;
}): Record<string, string | null> {
  const contact = opts.lead.phone;
  return {
    user_email: opts.sellerEmail,
    instagram_id: opts.customerId,
    username: opts.username,
    lead_name: opts.lead.name,
    full_name: opts.lead.name,
    lead_contact: contact,
    // The dashboard counts rows with lead_num set as leads; fall back to the
    // Instagram id so a lead without a phone number still counts.
    lead_num: contact ?? opts.customerId,
    lead_message: truncate(leadSummary(opts.lead, opts.lastCustomerText), 500),
  };
}

// Only keep fields that have a value, so an update never erases what we knew.
export function nonEmpty(row: Record<string, string | null>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(row)) if (v !== null && v !== "") out[k] = v;
  return out;
}

// ---------------------------------------------------------------------------
// Human takeover
// ---------------------------------------------------------------------------

// An echo is the bot's own message if its mid is one we stored, or its text
// matches something the bot sent recently (the echo can arrive before we have
// stored the mid). Anything else was typed by the seller.
export function isBotEcho(echo: EchoMessage, knownBotMids: Set<string>, recentBotTexts: string[]): boolean {
  if (knownBotMids.has(echo.mid)) return true;
  const t = echo.text.trim();
  return recentBotTexts.some((b) => b.trim() === t);
}

// The bot stays quiet in a conversation for `pauseHours` after the seller replies by hand.
export function isPausedByOwner(lastOwnerMessageAt: string | null | undefined, now: Date, pauseHours: number): boolean {
  if (!lastOwnerMessageAt || pauseHours <= 0) return false;
  const t = Date.parse(lastOwnerMessageAt);
  return Number.isFinite(t) && now.getTime() - t < pauseHours * 3600_000;
}
