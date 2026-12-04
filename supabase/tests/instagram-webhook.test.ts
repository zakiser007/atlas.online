// Run with:  node --experimental-strip-types --test supabase/tests/
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import {
  buildContents,
  buildGeminiRequest,
  buildLeadRow,
  buildSystemPrompt,
  extractEvents,
  graphBaseFor,
  isActiveFlag,
  isBotEcho,
  isPausedByOwner,
  isTrialExpired,
  nonEmpty,
  normalizeAlgerianPhone,
  parseGeminiResponse,
  truncate,
  verifySignature,
} from "../functions/instagram-webhook/lib.ts";

const PAGE = "17841400000000001";
const CUSTOMER = "998877665544";

function igWebhook(messaging: unknown[]) {
  return { object: "instagram", entry: [{ id: PAGE, time: 1, messaging }] };
}

test("extracts customer text messages and seller echoes", () => {
  const body = igWebhook([
    { sender: { id: CUSTOMER }, recipient: { id: PAGE }, timestamp: 1, message: { mid: "m1", text: "  prix ?  " } },
    { sender: { id: PAGE }, recipient: { id: CUSTOMER }, timestamp: 2, message: { mid: "m2", text: "3500 DA", is_echo: true } },
    { sender: { id: CUSTOMER }, recipient: { id: PAGE }, timestamp: 3, message: { mid: "m3", attachments: [{ type: "image" }] } },
    { sender: { id: CUSTOMER }, recipient: { id: PAGE }, timestamp: 4, message: { mid: "m4", text: "x", is_deleted: true } },
    { sender: { id: CUSTOMER }, recipient: { id: PAGE }, timestamp: 5, read: { mid: "m1" } },
  ]);
  const { messages, echoes } = extractEvents(body);
  assert.deepEqual(messages, [{ pageId: PAGE, recipientId: PAGE, senderId: CUSTOMER, mid: "m1", text: "prix ?" }]);
  assert.deepEqual(echoes, [{ pageId: PAGE, customerId: CUSTOMER, mid: "m2", text: "3500 DA" }]);
});

test("ignores bodies that are not Instagram/page webhooks", () => {
  assert.deepEqual(extractEvents({ object: "whatsapp_business_account", entry: [] }), { messages: [], echoes: [] });
  assert.deepEqual(extractEvents(null), { messages: [], echoes: [] });
  assert.deepEqual(extractEvents({ object: "instagram" }), { messages: [], echoes: [] });
});

test("verifies Meta's X-Hub-Signature-256", async () => {
  const secret = "app-secret";
  const raw = JSON.stringify(igWebhook([]));
  const good = "sha256=" + createHmac("sha256", secret).update(raw).digest("hex");
  assert.equal(await verifySignature(raw, good, secret), true);
  assert.equal(await verifySignature(raw + " ", good, secret), false);
  assert.equal(await verifySignature(raw, good, "other-secret"), false);
  assert.equal(await verifySignature(raw, null, secret), false);
  assert.equal(await verifySignature(raw, good, ""), false);
  assert.equal(await verifySignature(raw, "sha1=abc", secret), false);
});

test("reads the dashboard's on/off switch and trial days", () => {
  assert.equal(isActiveFlag("true"), true);
  assert.equal(isActiveFlag(true), true);
  assert.equal(isActiveFlag("false"), false);
  assert.equal(isActiveFlag(null), false);
  assert.equal(isTrialExpired(0), true);
  assert.equal(isTrialExpired("-2"), true);
  assert.equal(isTrialExpired(7), false);
  assert.equal(isTrialExpired(null), false);
  assert.equal(isTrialExpired(""), false);
});

test("normalises Algerian phone numbers", () => {
  assert.equal(normalizeAlgerianPhone("0555 12 34 56"), "0555123456");
  assert.equal(normalizeAlgerianPhone("+213 555-12-34-56"), "0555123456");
  assert.equal(normalizeAlgerianPhone("00213661234567"), "0661234567");
  assert.equal(normalizeAlgerianPhone("771234567"), "0771234567");
  assert.equal(normalizeAlgerianPhone("٠٥٥٥١٢٣٤٥٦"), "0555123456");
  assert.equal(normalizeAlgerianPhone("021 23 45 67"), "021234567");
  assert.equal(normalizeAlgerianPhone("0855123456"), null);
  assert.equal(normalizeAlgerianPhone("12345"), null);
  assert.equal(normalizeAlgerianPhone(""), null);
});

test("system prompt contains the owner's instructions and the no-invention rule", () => {
  const p = buildSystemPrompt("Robe kabyle 4500 DA, livraison 58 wilayas 600 DA");
  assert.match(p, /Robe kabyle 4500 DA/);
  assert.match(p, /Never invent anything/);
  assert.match(p, /Darja/);
  assert.match(buildSystemPrompt(""), /has not written any instructions/);
});

test("builds Gemini contents, merging same-side turns and treating owner as business side", () => {
  const contents = buildContents(
    [
      { role: "user", text: "salam" },
      { role: "model", text: "Wa alaykoum salam!" },
      { role: "owner", text: "Oui c'est dispo" },
      { role: "user", text: "ch7al?" },
    ],
    "w livraison l Oran?",
  );
  assert.deepEqual(contents, [
    { role: "user", parts: [{ text: "salam" }] },
    { role: "model", parts: [{ text: "Wa alaykoum salam!\nOui c'est dispo" }] },
    { role: "user", parts: [{ text: "ch7al?\nw livraison l Oran?" }] },
  ]);
  const req = buildGeminiRequest("SYS", [], "hello");
  assert.equal(req.generationConfig.responseMimeType, "application/json");
  assert.equal(req.systemInstruction.parts[0].text, "SYS");
});

function geminiReply(obj: unknown) {
  return { candidates: [{ content: { role: "model", parts: [{ text: typeof obj === "string" ? obj : JSON.stringify(obj) }] } }] };
}

test("parses Gemini's JSON decision and cleans the lead", () => {
  const d = parseGeminiResponse(geminiReply({
    reply: "Sahit! Commande confirmée 👍",
    is_lead: true,
    needs_human: false,
    lead: { name: "Amine", phone: "+213 661 23 45 67", wilaya: "Oran", commune: "Bir El Djir", product: "Robe kabyle T38", notes: "null" },
  }));
  assert.ok(d);
  assert.equal(d.reply, "Sahit! Commande confirmée 👍");
  assert.equal(d.isLead, true);
  assert.equal(d.needsHuman, false);
  assert.deepEqual(d.lead, { name: "Amine", phone: "0661234567", wilaya: "Oran", commune: "Bir El Djir", product: "Robe kabyle T38", notes: null });
});

test("falls back to plain text, and returns null when blocked or empty", () => {
  const d = parseGeminiResponse(geminiReply("Merci, l'équipe vous répond bientôt"));
  assert.equal(d?.reply, "Merci, l'équipe vous répond bientôt");
  assert.equal(d?.isLead, false);
  assert.equal(parseGeminiResponse({ candidates: [] }), null);
  assert.equal(parseGeminiResponse({ promptFeedback: { blockReason: "SAFETY" } }), null);
  assert.equal(parseGeminiResponse(geminiReply({ reply: "  ", is_lead: false, needs_human: false })), null);
  const fenced = parseGeminiResponse(geminiReply('```json\n{"reply":"ok","is_lead":false,"needs_human":true}\n```'));
  assert.equal(fenced?.reply, "ok");
  assert.equal(fenced?.needsHuman, true);
});

test("never sends more than Instagram's 1000-character limit", () => {
  const long = "a".repeat(1500);
  assert.equal(truncate(long).length, 1000);
  const d = parseGeminiResponse(geminiReply({ reply: long, is_lead: false, needs_human: false }));
  assert.equal(d?.reply.length, 1000);
});

test("builds a lead row the dashboard can show", () => {
  const row = buildLeadRow({
    sellerEmail: "seller@example.com",
    customerId: CUSTOMER,
    username: "amine.dz",
    lead: { name: "Amine", phone: "0661234567", wilaya: "Oran", commune: "Bir El Djir", product: "Robe kabyle T38", notes: null },
    lastCustomerText: "Amine 0661234567 Oran",
  });
  assert.deepEqual(row, {
    user_email: "seller@example.com",
    instagram_id: CUSTOMER,
    username: "amine.dz",
    lead_name: "Amine",
    full_name: "Amine",
    lead_contact: "0661234567",
    lead_num: "0661234567",
    lead_message: "Robe kabyle T38 | Oran, Bir El Djir",
  });
  const noPhone = buildLeadRow({
    sellerEmail: "s@e.com",
    customerId: CUSTOMER,
    username: null,
    lead: { name: null, phone: null, wilaya: null, commune: null, product: null, notes: null },
    lastCustomerText: "nheb nchri",
  });
  assert.equal(noPhone.lead_num, CUSTOMER);
  assert.equal(noPhone.lead_message, "nheb nchri");
  assert.deepEqual(Object.keys(nonEmpty(noPhone)).sort(), ["instagram_id", "lead_message", "lead_num", "user_email"]);
});

test("tells the bot's own echoes from the seller typing by hand", () => {
  const echo = { pageId: PAGE, customerId: CUSTOMER, mid: "e1", text: "3500 DA" };
  assert.equal(isBotEcho(echo, new Set(["e1"]), []), true);
  assert.equal(isBotEcho(echo, new Set(), ["3500 DA "]), true);
  assert.equal(isBotEcho(echo, new Set(["other"]), ["something else"]), false);
});

test("picks the Graph API host from the token type", () => {
  assert.equal(graphBaseFor("IGAAxyz"), "https://graph.instagram.com");
  assert.equal(graphBaseFor("EAAxyz"), "https://graph.facebook.com");
  assert.equal(graphBaseFor("IGAAxyz", "https://graph.instagram.com/v99.0/"), "https://graph.instagram.com/v99.0");
  assert.equal(graphBaseFor("IGAAxyz", "  "), "https://graph.instagram.com");
});

test("pauses the bot after the seller replies by hand", () => {
  const now = new Date("2026-12-04T12:00:00Z");
  assert.equal(isPausedByOwner("2026-12-04T05:00:00Z", now, 12), true);
  assert.equal(isPausedByOwner("2026-12-03T20:00:00Z", now, 12), false);
  assert.equal(isPausedByOwner(null, now, 12), false);
  assert.equal(isPausedByOwner("2026-12-04T11:00:00Z", now, 0), false);
});
