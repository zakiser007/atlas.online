// One-time move of existing Atlas sellers to Supabase Auth.
//
// Old accounts kept the password in plain text in clients.client_id. This creates a
// Supabase Auth account for each seller with the SAME email and password (Supabase
// stores it hashed), already confirmed, so sellers log in exactly as before.
//
// Usage (PowerShell), from the repo folder. Nothing is changed without --apply:
//   $env:SUPABASE_URL = "https://YOUR_REF.supabase.co"
//   $env:SUPABASE_SERVICE_ROLE_KEY = "your service_role key (Settings > API)"
//   node scripts/migrate-users-to-supabase-auth.mjs            # dry run: shows what it would do
//   node scripts/migrate-users-to-supabase-auth.mjs --apply    # creates the accounts
//
// Never commit or share the service_role key. Passwords are never printed.

const url = (process.env.SUPABASE_URL || "").replace(/\/$/, "");
const key = process.env.SUPABASE_SERVICE_ROLE_KEY || "";
const apply = process.argv.includes("--apply");

if (!url || !key) {
  console.error("Set SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY first (see the top of this file).");
  process.exit(1);
}

const headers = { apikey: key, Authorization: `Bearer ${key}`, "Content-Type": "application/json" };

async function listClients() {
  const res = await fetch(`${url}/rest/v1/clients?select=id,User_Email,client_id,client_name&order=id`, { headers });
  if (!res.ok) throw new Error(`Could not read clients: ${res.status} ${await res.text()}`);
  return res.json();
}

async function existingAuthEmails() {
  const emails = new Set();
  for (let page = 1; ; page++) {
    const res = await fetch(`${url}/auth/v1/admin/users?page=${page}&per_page=1000`, { headers });
    if (!res.ok) throw new Error(`Could not list auth users: ${res.status} ${await res.text()}`);
    const body = await res.json();
    const users = body.users ?? [];
    for (const u of users) if (u.email) emails.add(u.email.toLowerCase());
    if (users.length < 1000) break;
  }
  return emails;
}

async function createUser(email, password, fullName) {
  const res = await fetch(`${url}/auth/v1/admin/users`, {
    method: "POST",
    headers,
    body: JSON.stringify({ email, password, email_confirm: true, user_metadata: { full_name: fullName ?? "" } }),
  });
  if (res.ok) return null;
  const body = await res.json().catch(() => ({}));
  return body.msg || body.message || body.error_description || `HTTP ${res.status}`;
}

const clients = await listClients();
const already = await existingAuthEmails();
const seen = new Set();
const summary = { created: 0, alreadyHadAccount: 0, needReset: [], failed: [] };

console.log(`${clients.length} rows in clients. Mode: ${apply ? "APPLY" : "dry run (add --apply to create accounts)"}\n`);

for (const c of clients) {
  const email = String(c.User_Email ?? "").trim().toLowerCase();
  if (!email || !email.includes("@")) continue; // e.g. a settings row without a real account
  if (seen.has(email)) {
    console.log(`- ${email}: duplicate row (id ${c.id}), skipped`);
    continue;
  }
  seen.add(email);

  if (already.has(email)) {
    summary.alreadyHadAccount++;
    console.log(`- ${email}: already has a Supabase Auth account`);
    continue;
  }

  const password = c.client_id == null ? "" : String(c.client_id);
  if (password.length < 6) {
    summary.needReset.push(email);
    console.log(`- ${email}: no usable old password -> must use "Forgot password?"`);
    continue;
  }

  if (!apply) {
    console.log(`- ${email}: would create account`);
    continue;
  }

  const err = await createUser(email, password, c.client_name);
  if (err) {
    summary.failed.push(`${email} (${err})`);
    console.log(`- ${email}: FAILED: ${err}`);
  } else {
    summary.created++;
    console.log(`- ${email}: created`);
  }
}

console.log("\nSummary");
console.log(`  created:              ${summary.created}`);
console.log(`  already had account:  ${summary.alreadyHadAccount}`);
console.log(`  need password reset:  ${summary.needReset.length}${summary.needReset.length ? " -> " + summary.needReset.join(", ") : ""}`);
console.log(`  failed:               ${summary.failed.length}${summary.failed.length ? " -> " + summary.failed.join(", ") : ""}`);
if (apply && summary.failed.length === 0) {
  console.log("\nNext: check a seller can log in, then run scripts/wipe-plaintext-passwords.sql in the SQL editor.");
}
