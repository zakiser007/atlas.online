-- Run this LAST, in the Supabase SQL editor, after:
--   1. the security migration has run,
--   2. scripts/migrate-users-to-supabase-auth.mjs --apply has run without failures,
--   3. you have checked that an existing seller can log in on the new login page.
--
-- It erases the old plain-text passwords (clients.client_id) and email codes
-- (clients.verf_code). Supabase Auth now holds the passwords, hashed.
-- This cannot be undone, which is the point.

update public.clients
   set client_id = null,
       verf_code = null
 where client_id is not null or verf_code is not null;
