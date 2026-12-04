-- Atlas security lockdown.
--
-- Before this, the public anon key could read and change every table: every seller's
-- password (clients.client_id), Instagram page token (dev_app.insta_page_token),
-- verification code, trial days and leads.
--
-- After this:
--   * Accounts are Supabase Auth accounts. A seller is matched to their `clients` row by
--     their CONFIRMED login email.
--   * Logged-out visitors (anon) can't read or write any Atlas table.
--   * A logged-in seller sees and edits only their own rows.
--   * Page tokens can be written (through atlas_complete_setup) but never read back by
--     the browser. Only the bot, using the service-role key, reads them.
--   * Trial days and the "setup done" flag are set by the database, not by the browser.
--
-- Safe to run more than once. Run it in the Supabase SQL editor (or `supabase db push`)
-- at the same time as you deploy the updated HTML pages: the old pages stop working once
-- this runs, because they relied on the open access it removes.

-- ---------------------------------------------------------------------------
-- 0. One name for the setup table. The setup page wrote to "dev-app", the dashboard
--    and bot read "dev_app".
-- ---------------------------------------------------------------------------
do $$
begin
  if to_regclass('public.dev_app') is null and to_regclass('public."dev-app"') is not null then
    alter table public."dev-app" rename to dev_app;
    raise notice 'Renamed "dev-app" to dev_app';
  elsif to_regclass('public.dev_app') is not null and to_regclass('public."dev-app"') is not null then
    raise warning 'Both dev_app and "dev-app" exist. Atlas now uses dev_app only; copy any rows you need from "dev-app" into dev_app. "dev-app" is being locked.';
    execute 'alter table public."dev-app" enable row level security';
    execute 'revoke all on public."dev-app" from anon, authenticated';
  end if;
  if to_regclass('public.dev_app') is null then
    raise exception 'Table dev_app not found. Check the table name in the Table Editor.';
  end if;
end $$;

-- ---------------------------------------------------------------------------
-- 1. Who is logged in
-- ---------------------------------------------------------------------------

-- The caller's login email, lower-cased, only if that email has been confirmed.
-- Null for logged-out visitors and unconfirmed accounts.
create or replace function public.atlas_current_email()
returns text
language sql
stable
security definer
set search_path = ''
as $$
  select lower(u.email)
  from auth.users u
  where u.id = auth.uid()
    and u.email_confirmed_at is not null
$$;

-- Gives an integer `id` column without a default an auto-increment, so inserts no longer
-- need to compute max(id)+1. Under the new rules a seller can't see other sellers' rows,
-- so that calculation would collide.
create or replace function public.atlas_ensure_id_default(p_table text)
returns void
language plpgsql
set search_path = public
as $$
declare
  col record;
  seq text := p_table || '_atlas_id_seq';
begin
  select c.column_default, c.is_identity, c.data_type
    into col
    from information_schema.columns c
   where c.table_schema = 'public' and c.table_name = p_table and c.column_name = 'id';
  if not found or col.column_default is not null or col.is_identity = 'YES'
     or col.data_type not in ('integer', 'bigint', 'smallint') then
    return;
  end if;
  execute format('create sequence if not exists public.%I', seq);
  execute format('select setval(%L, greatest((select coalesce(max(id), 0) from public.%I), 1))',
                 format('public.%I', seq), p_table);
  execute format('alter table public.%I alter column id set default nextval(%L)',
                 p_table, format('public.%I', seq));
  execute format('alter sequence public.%I owned by public.%I.id', seq, p_table);
  execute format('grant usage on sequence public.%I to authenticated', seq);
end $$;

select public.atlas_ensure_id_default('clients');
select public.atlas_ensure_id_default('dev_app');

-- New accounts no longer store a password in clients.client_id (Supabase Auth keeps a
-- hashed one), so that column must accept empty values.
do $$
begin
  if exists (select 1 from information_schema.columns
              where table_schema = 'public' and table_name = 'clients'
                and column_name = 'client_id' and is_nullable = 'NO') then
    alter table public.clients alter column client_id drop not null;
  end if;
end $$;

-- Older policies made in the dashboard (the live project had "allow everything"
-- policies using (true) on clients, dev_app, insta, email, email2, mas, test). Once RLS
-- is on they are OR-ed with the per-seller rules below and would open every row to every
-- signed-in seller, so remove every non-Atlas policy in the public schema.
do $$
declare
  p record;
begin
  for p in
    select tablename, policyname from pg_policies
     where schemaname = 'public' and policyname not like 'atlas\_%' escape '\'
  loop
    execute format('drop policy %I on public.%I', p.policyname, p.tablename);
    raise notice 'Dropped old policy "%" on %', p.policyname, p.tablename;
  end loop;
end $$;

-- ---------------------------------------------------------------------------
-- 2. clients: each seller reads only their own row; changes go through functions below
-- ---------------------------------------------------------------------------
alter table public.clients enable row level security;
revoke all on public.clients from anon, authenticated;
grant select on public.clients to authenticated;

drop policy if exists atlas_clients_select_own on public.clients;
create policy atlas_clients_select_own on public.clients
  for select to authenticated
  using (lower("User_Email") = (select public.atlas_current_email()));

-- ---------------------------------------------------------------------------
-- 3. dev_app: the seller can read and edit their bot prompt, never the page token
-- ---------------------------------------------------------------------------
alter table public.dev_app enable row level security;
revoke all on public.dev_app from anon, authenticated;
grant select (id, client_email, insta_page_id, insta_prompt) on public.dev_app to authenticated;
grant update (insta_prompt) on public.dev_app to authenticated;

drop policy if exists atlas_dev_app_select_own on public.dev_app;
create policy atlas_dev_app_select_own on public.dev_app
  for select to authenticated
  using (lower(client_email) = (select public.atlas_current_email()));

drop policy if exists atlas_dev_app_update_own on public.dev_app;
create policy atlas_dev_app_update_own on public.dev_app
  for update to authenticated
  using (lower(client_email) = (select public.atlas_current_email()))
  with check (lower(client_email) = (select public.atlas_current_email()));

-- ---------------------------------------------------------------------------
-- 4. Channel tables (Instagram_Table, Messenger_Table, Whatsapp_Table, Email_Table,
--    Email2_Table, and `insta`)
-- ---------------------------------------------------------------------------

-- atlas_owns_table(t): is table t listed in the caller's clients row?
-- Built from whichever *_Table columns really exist.
do $$
declare
  cols text;
begin
  select string_agg(format('c.%I', column_name), ', ')
    into cols
    from information_schema.columns
   where table_schema = 'public' and table_name = 'clients'
     and column_name in ('Instagram_Table', 'Messenger_Table', 'Whatsapp_Table', 'Email_Table', 'Email2_Table');

  execute format($f$
    create or replace function public.atlas_owns_table(p_table text)
    returns boolean
    language sql
    stable
    security definer
    set search_path = ''
    as $body$
      select %s
    $body$
  $f$,
  case when cols is null then 'false'
       else format('exists (select 1 from public.clients c where lower(c."User_Email") = public.atlas_current_email() and p_table in (%s))', cols)
  end);
end $$;

-- Lock every channel table. Rules per table:
--   * Dedicated table (listed by exactly one seller): that seller can use every row.
--   * Shared table (listed by several sellers, or `insta`): a seller sees rows whose
--     user_email is theirs, plus the settings row (id = 1).
--   * A shared table without a user_email column can't be split by seller, so it is
--     locked to the bot only and reported.
do $$
declare
  t text;
  owners int;
  has_email boolean;
  has_id boolean;
  tbl_cols text;
  shared_cond text;
begin
  select string_agg(format('c.%I', column_name), ', ')
    into tbl_cols
    from information_schema.columns
   where table_schema = 'public' and table_name = 'clients'
     and column_name in ('Instagram_Table', 'Messenger_Table', 'Whatsapp_Table', 'Email_Table', 'Email2_Table');

  for t in
    execute format($q$
      select distinct name from (
        select unnest(array[%s]) as name from public.clients c
        union select 'insta'
      ) x
      where name is not null and name <> ''
        and name not in ('clients', 'dev_app', 'dev-app', 'atlas_messages', 'atlas_events')
    $q$, coalesce(tbl_cols, 'null::text'))
  loop
    if to_regclass(format('public.%I', t)) is null then
      raise notice 'Skipping %: table does not exist', t;
      continue;
    end if;

    execute format($q$ select count(*) from public.clients c where %L in (%s) $q$, t, coalesce(tbl_cols, 'null'))
      into owners;

    select exists (
      select 1 from information_schema.columns
       where table_schema = 'public' and table_name = t and column_name = 'user_email'
    ) into has_email;

    select exists (
      select 1 from information_schema.columns
       where table_schema = 'public' and table_name = t and column_name = 'id'
    ) into has_id;

    perform public.atlas_ensure_id_default(t);

    execute format('alter table public.%I enable row level security', t);
    execute format('revoke all on public.%I from anon, authenticated', t);
    execute format('drop policy if exists atlas_owner_all on public.%I', t);

    if owners = 1 and t <> 'insta' then
      execute format('grant select, insert, update, delete on public.%I to authenticated', t);
      execute format($p$
        create policy atlas_owner_all on public.%I for all to authenticated
          using ((select public.atlas_owns_table(%L)))
          with check ((select public.atlas_owns_table(%L)))
      $p$, t, t, t);
      raise notice '% : dedicated to one seller', t;
    elsif has_email then
      execute format('grant select, insert, update, delete on public.%I to authenticated', t);
      shared_cond := 'lower(user_email) = (select public.atlas_current_email())';
      if has_id then
        shared_cond := shared_cond || format(' or (id = 1 and (select public.atlas_owns_table(%L)))', t);
      end if;
      execute format($p$
        create policy atlas_owner_all on public.%I for all to authenticated
          using (%s) with check (%s)
      $p$, t, shared_cond, shared_cond);
      raise notice '% : shared by % sellers, split by user_email', t, owners;
      if owners > 1 then
        raise warning '% is shared by % sellers. Its on/off switch (row id = 1) is ALSO shared: one seller turning the bot off turns it off for all of them. Give each seller their own table.', t, owners;
      end if;
    else
      raise warning '% is shared by % sellers but has no user_email column, so it cannot be split per seller. Locked: only the bot can use it now.', t, owners;
    end if;
  end loop;
end $$;

-- ---------------------------------------------------------------------------
-- 5. Functions the pages call (instead of writing protected columns directly)
-- ---------------------------------------------------------------------------

-- Called right after login. Returns the seller's profile, creating the clients row on
-- the very first login of a new account. Never returns the old password column.
create or replace function public.atlas_ensure_profile(p_full_name text default null)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_email text := public.atlas_current_email();
  v_name  text;
  v_row   jsonb;
begin
  if v_email is null then
    raise exception 'Please confirm your email first.' using errcode = '28000';
  end if;

  if not exists (select 1 from public.clients where lower("User_Email") = v_email) then
    v_name := coalesce(nullif(trim(p_full_name), ''),
                       nullif(trim((select raw_user_meta_data ->> 'full_name' from auth.users where id = auth.uid())), ''),
                       split_part(v_email, '@', 1));
    insert into public.clients (client_name, "User_Email") values (left(v_name, 120), v_email);
  end if;

  select to_jsonb(c) - 'client_id' - 'verf_code' into v_row
    from public.clients c
   where lower(c."User_Email") = v_email
   order by c.id
   limit 1;
  return v_row;
end $$;

-- Called by the setup page. Saves (or replaces) the Instagram page token and id, marks
-- the account as set up, and starts the 7-day trial only the first time.
create or replace function public.atlas_complete_setup(p_page_token text, p_page_id text)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_email text := public.atlas_current_email();
  v_client_email text;
begin
  if v_email is null then
    raise exception 'Please log in again.' using errcode = '28000';
  end if;
  if coalesce(length(trim(p_page_token)), 0) < 20 then
    raise exception 'Token seems too short. Please check your input.' using errcode = '22023';
  end if;
  if coalesce(trim(p_page_id), '') !~ '^\d+$' then
    raise exception 'Page ID must contain only numbers.' using errcode = '22023';
  end if;

  select "User_Email" into v_client_email
    from public.clients where lower("User_Email") = v_email order by id limit 1;
  if v_client_email is null then
    raise exception 'Account profile not found. Please log in again.' using errcode = '28000';
  end if;

  if exists (select 1 from public.dev_app where insta_page_id::text = trim(p_page_id)
             and lower(client_email) <> v_email) then
    raise exception 'This Instagram account is already connected to another Atlas account.' using errcode = '23505';
  end if;

  -- json_populate_record converts the values to whatever types the columns really have
  -- (insta_page_id may be text or a number; verf_state may be text or boolean).
  if exists (select 1 from public.dev_app where lower(client_email) = v_email) then
    update public.dev_app d
       set insta_page_token = r.insta_page_token, insta_page_id = r.insta_page_id
      from json_populate_record(null::public.dev_app,
             json_build_object('insta_page_token', trim(p_page_token), 'insta_page_id', trim(p_page_id))) r
     where lower(d.client_email) = v_email;
  else
    insert into public.dev_app (client_email, insta_page_token, insta_page_id)
    select r.client_email, r.insta_page_token, r.insta_page_id
      from json_populate_record(null::public.dev_app,
             json_build_object('client_email', v_client_email,
                               'insta_page_token', trim(p_page_token),
                               'insta_page_id', trim(p_page_id))) r;
  end if;

  update public.clients c
     set verf_state = r.verf_state,
         days_left  = coalesce(c.days_left, r.days_left)
    from json_populate_record(null::public.clients,
           json_build_object('verf_state', true, 'days_left', 7)) r
   where lower(c."User_Email") = v_email;
end $$;

-- ---------------------------------------------------------------------------
-- 6. Who may call what
-- ---------------------------------------------------------------------------
revoke all on function public.atlas_current_email() from public, anon;
revoke all on function public.atlas_owns_table(text) from public, anon;
revoke all on function public.atlas_ensure_profile(text) from public, anon;
revoke all on function public.atlas_complete_setup(text, text) from public, anon;
revoke all on function public.atlas_ensure_id_default(text) from public, anon, authenticated;

grant execute on function public.atlas_current_email() to authenticated;
grant execute on function public.atlas_owns_table(text) to authenticated;
grant execute on function public.atlas_ensure_profile(text) to authenticated;
grant execute on function public.atlas_complete_setup(text, text) to authenticated;
