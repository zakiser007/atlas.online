# Security upgrade (do this once, in this order)

Before this upgrade, anyone could use the public key to read every seller's password,
Instagram page token and verification code, and change trial days. After it:
- accounts are Supabase Auth accounts with hashed passwords
- each seller can only see their own data
- page tokens can't be read from the browser at all

**The old pages stop working as soon as step 3 runs, so do steps 3–5 together.**

### 1. Supabase Auth settings (dashboard → Authentication)
- **Sign In / Providers → Email:** enabled, with **Confirm email** ON.
- **URL Configuration:**
  - **Site URL:** your Netlify address, e.g. `https://your-site.netlify.app`
  - **Redirect URLs:** add `https://your-site.netlify.app/login.html`
- **Emails → Templates:**
  - **Confirm signup:** add `Your code: {{ .Token }}` so sellers can type the code. The link
    in the email also works.
  - **Reset password:** the default is fine.
- **Emails → SMTP Settings:** set up your own SMTP, for example Gmail with an app password,
  Brevo or Resend. Supabase's built-in email only delivers to your own team's addresses and
  has a very low hourly limit, so real sellers wouldn't receive their codes.

### 2. Bot tables
If you haven't yet, run `migrations/20261204000000_atlas_bot.sql` in the **SQL Editor**.

### 3. Lock down the database
Run `migrations/20261204010000_atlas_security.sql` in the **SQL Editor**, then read the
messages under the result:
- a **warning** about a table shared by several sellers means their on/off switch is
  shared too
- a table **"locked: only the bot can use it"** has no `user_email` column, so it can't be
  split by seller

### 4. Move existing sellers to Supabase Auth
They keep the same email and password. Run these from the repo folder, using the
service_role key from Settings → API. Never commit or share that key.

```powershell
$env:SUPABASE_URL = "https://YOUR_PROJECT_REF.supabase.co"
```

```powershell
$env:SUPABASE_SERVICE_ROLE_KEY = "paste-the-service-role-key"
```

```powershell
node scripts/migrate-users-to-supabase-auth.mjs
```

That first run only shows what would happen. If it looks right, create the accounts:

```powershell
node scripts/migrate-users-to-supabase-auth.mjs --apply
```

### 5. Deploy the updated pages to Netlify
Push to GitHub. They include the new `atlas-session.js`.

### 6. Test
- Log in as an existing seller.
- Sign up as a new one and confirm the code arrives.
- Try "Forgot password?".

### 7. Erase the old plain-text passwords
Run `scripts/wipe-plaintext-passwords.sql` in the SQL Editor. This can't be undone, which is
the point.

### 8. Tell your sellers
Their old passwords and Instagram page tokens were readable by anyone with the public key.
To be safe:
- ask them to change their Atlas password ("Forgot password?" works)
- ask them to change it anywhere else they reused it
- ask them to generate a new Instagram page token and enter it again on the setup page
  (`DEP_SYSTEME.html`)

### What changed in the pages
- `login.html`: Supabase Auth for sign-in, sign-up with email code, resend code, a working
  "Forgot password?" and a set-new-password screen. Nothing is sent to n8n any more.
- `atlas-session.js` (new): every app page now sends visitors without a real session back to
  login. Logout really signs out.
- `DEP_SYSTEME.html`: saves through `atlas_complete_setup`, so the browser can't set trial
  days.
- `index.html`: no longer reads the page token, and no longer sets itself "verified".
- `instagram.html`: inserts no longer guess row ids, and broadcast reads the right email
  column. Broadcast still points at the old n8n webhook, so it won't send until it's rebuilt.

### Tests
`scripts/` and `migrations/` were checked against a mock of the schema in a real Postgres
engine. The pages were checked in a browser, including fake-login attempts. Your real tables
may differ from the mock: if step 3 fails, send the error message.

---

# Atlas Instagram bot (replaces the n8n workflow)

One Supabase Edge Function answers Instagram DMs for **every** seller. It uses the
tables the dashboard already writes, so `instagram.html`, `analytics.html` and
`audience.html` keep working.

## What it does for each DM

1. Checks Meta's signature (rejects fake requests).
2. Stores the message (also stops duplicates when Meta sends the same one twice).
3. Finds the seller: `dev_app.insta_page_id` → `insta_page_token`, `insta_prompt`, `client_email`,
   then `clients.Instagram_Table` and `days_left`.
4. Skips the message if:
   - the trial has run out (`days_left <= 0`)
   - the bot is switched off (`is_active` in row `id = 1` of the seller's Instagram table)
   - the customer is in `banned_ids`
   - the seller replied by hand in the last 12 hours
5. Asks Gemini for a reply using the seller's prompt and the last 12 messages. The reply
   matches the customer's language (Darja, Arabic, French or English) and never invents
   prices.
6. Sends the reply on Instagram.
7. If it's a lead (wants to order, or gave a name or phone), saves or updates one row per
   customer in the seller's Instagram table: `lead_name`, `lead_contact`, `lead_num`,
   `lead_message`, `instagram_id`, `username`.

Everything it does is written to the `atlas_events` table. When a seller says "the bot didn't
answer", look there first.

## Files

| File | What it is |
|---|---|
| `migrations/20261204000000_atlas_bot.sql` | New tables `atlas_messages` (memory) and `atlas_events` (log) |
| `functions/instagram-webhook/index.ts` | The webhook: database, Gemini, Instagram |
| `functions/instagram-webhook/lib.ts` | The logic, with no network calls (tested) |
| `tests/instagram-webhook.test.ts` | Tests |

## Deploy (about 20 minutes)

### 1. Create the tables
In Supabase, open **SQL Editor**, paste `migrations/20261204000000_atlas_bot.sql` and click **Run**.

### 2. Check the `dev_app` / `dev-app` name
In **Table Editor**, see which one exists. The setup page writes to `dev-app` but the
dashboard reads `dev_app`, so one of the two pages is broken today. The bot uses `dev_app`
unless you set `DEV_APP_TABLE` in step 4.

### 3. Log in to the Supabase CLI
Run these from the repo folder:

```powershell
npx supabase login
```

```powershell
npx supabase link --project-ref YOUR_PROJECT_REF
```

`YOUR_PROJECT_REF` is the part before `.supabase.co` in your Supabase URL.

### 4. Set the secrets
`META_VERIFY_TOKEN` is any random text you make up; you'll paste the same text into Meta in
step 6.

```powershell
npx supabase secrets set GEMINI_API_KEY=your_gemini_key META_APP_SECRET=your_meta_app_secret META_VERIFY_TOKEN=any_random_text_you_choose
```

Optional:

| Secret | Default | When to change it |
|---|---|---|
| `DEV_APP_TABLE` | `dev_app` | Set to `dev-app` if that's the table that exists |
| `GEMINI_MODEL` | `gemini-2.5-flash` | Any Gemini model name |
| `META_GRAPH_BASE` | chosen per seller | Leave it unset. Tokens starting with `IG` (Instagram Login) use `graph.instagram.com` and `EAA` (Facebook Page) tokens use `graph.facebook.com`, each on the app's default API version. Set it only to force one host and version for everyone |
| `HUMAN_PAUSE_HOURS` | `12` | How long the bot stays quiet after the seller replies by hand |
| `HISTORY_LIMIT` | `12` | How many past messages Gemini sees |

`SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY` are provided automatically.

### 5. Deploy
Already done on the SAAS project (`sgppnoelcmqjkppfwtpg`, deployed 2026-12-04). Run this again
only after you change the code.

`--no-verify-jwt` is needed because Meta can't send a Supabase login token. The function
checks Meta's own signature instead.

```powershell
npx supabase functions deploy instagram-webhook --no-verify-jwt
```

### 6. Point Meta at it
In the Meta app dashboard, go to **Webhooks** → **Instagram**:
- **Callback URL:** `https://YOUR_PROJECT_REF.supabase.co/functions/v1/instagram-webhook`
- **Verify token:** the same `META_VERIFY_TOKEN` as in step 4
- **Subscribe to:** `messages`

Each seller's account must also be subscribed to your app, the same as it was for n8n.

### 7. Test
DM your test Instagram account from another account, then check:
- `atlas_events`: you should see `replied`.
- If you see `unknown_page`, the `insta_page_id` stored in `dev_app` doesn't match the account
  id Meta sends. Copy the id from the log into `dev_app`.

Then turn off the old n8n webhook, if anything still points to it.

## Run the tests

```powershell
node --experimental-strip-types --test supabase/tests/instagram-webhook.test.ts
```

## Not done yet

- Comment auto-replies ("prix" under a post → reply and send a DM)
- Broadcast, Messenger, WhatsApp and Email workflows
- Something that counts `days_left` down each day. The old n8n setup probably did this.
- Telling the seller when `needs_human` happens. It's only logged for now.
- The security fixes for login and tokens. Do these before real sellers sign up.
