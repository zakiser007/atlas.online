-- Atlas: make the live database match what the dashboard and the bot expect.
-- Runs BEFORE the bot and security migrations. Only renames and adds; deletes nothing.
--
-- Differences found in the live project (SAAS):
--   * table "dev-app" with columns "insta-page-id" / "insta-page-token"; the code uses
--     dev_app.insta_page_id / insta_page_token
--   * dev_app has no client_email; rows are linked to sellers by the old login id (client_id)
--   * clients has no days_left
--   * the per-seller channel tables (insta-oran-shop, ...) have no user_email, and the
--     Instagram ones lack the lead columns the Audience page shows

-- 1. dev-app -> dev_app, with code-friendly column names
do $$
begin
  if to_regclass('public.dev_app') is null and to_regclass('public."dev-app"') is not null then
    alter table public."dev-app" rename to dev_app;
  end if;
  if exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = 'dev_app' and column_name = 'insta-page-id') then
    alter table public.dev_app rename column "insta-page-id" to insta_page_id;
  end if;
  if exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = 'dev_app' and column_name = 'insta-page-token') then
    alter table public.dev_app rename column "insta-page-token" to insta_page_token;
  end if;
end $$;

-- 2. Link each setup row to its seller's email (by old login id, then by name)
alter table public.dev_app add column if not exists client_email text;

update public.dev_app d
   set client_email = c."User_Email"
  from public.clients c
 where d.client_email is null
   and d.client_id is not null
   and c.client_id = d.client_id
   and (select count(*) from public.clients c2 where c2.client_id = d.client_id) = 1;

update public.dev_app d
   set client_email = c."User_Email"
  from public.clients c
 where d.client_email is null
   and d.client_name is not null
   and c.client_name = d.client_name
   and (select count(*) from public.clients c2 where c2.client_name = d.client_name) = 1;

-- 3. Trial days (empty = no limit, so current sellers keep running)
alter table public.clients add column if not exists days_left integer;

-- 4. Channel tables: who each row belongs to, plus the lead details the bot now saves
do $$
declare
  r record;
begin
  for r in
    select distinct x.tbl, x.kind
      from public.clients c
      cross join lateral (values
        (c."Instagram_Table", 'instagram'), (c."Messenger_Table", 'messenger'),
        (c."Whatsapp_Table", 'whatsapp'), (c."Email_Table", 'email'), (c."Email2_Table", 'email2')
      ) as x(tbl, kind)
     where x.tbl is not null and x.tbl <> ''
  loop
    if to_regclass(format('public.%I', r.tbl)) is null then
      raise notice 'Skipping % (listed in clients but the table does not exist)', r.tbl;
      continue;
    end if;

    execute format('alter table public.%I add column if not exists user_email text', r.tbl);

    if r.kind in ('instagram', 'messenger') then
      execute format('alter table public.%I add column if not exists instagram_id text', r.tbl);
      execute format('alter table public.%I add column if not exists username text', r.tbl);
      execute format('alter table public.%I add column if not exists lead_name text', r.tbl);
      execute format('alter table public.%I add column if not exists full_name text', r.tbl);
      execute format('alter table public.%I add column if not exists lead_contact text', r.tbl);
    end if;

    -- A table listed by exactly one seller: all its existing rows are that seller's.
    execute format($q$
      update public.%1$I t
         set user_email = o.email
        from (select min(c."User_Email") as email, count(*) as n
                from public.clients c
               where %2$L in (c."Instagram_Table", c."Messenger_Table", c."Whatsapp_Table", c."Email_Table", c."Email2_Table")) o
       where t.user_email is null and o.n = 1
    $q$, r.tbl, r.tbl);
  end loop;
end $$;
