-- Atlas bot tables (replaces the conversation memory and logging the n8n workflows used to do).
-- Run once in the Supabase SQL editor, or with `supabase db push`.
--
-- Row Level Security is ON and there are NO policies on purpose: only the Edge Function
-- (which uses the service-role key) can read or write these tables. The public anon key
-- used by the dashboard cannot see customer conversations.

-- Every DM in and out, per seller page and per customer. Used for:
--   * conversation memory (the last messages are sent to Gemini)
--   * de-duplication (Meta sometimes delivers the same message twice -> unique mid)
--   * human takeover (role = 'owner' when the seller replies by hand from Instagram)
create table if not exists public.atlas_messages (
  id          bigint generated always as identity primary key,
  mid         text unique,
  page_id     text not null,
  sender_id   text not null,               -- the customer's Instagram-scoped id
  role        text not null check (role in ('user', 'model', 'owner')),
  text        text not null,
  created_at  timestamptz not null default now()
);

create index if not exists atlas_messages_convo_idx
  on public.atlas_messages (page_id, sender_id, created_at desc);

alter table public.atlas_messages enable row level security;

-- What the bot did and why (skipped, replied, errors). Read this when a seller says
-- "the bot didn't answer someone".
create table if not exists public.atlas_events (
  id          bigint generated always as identity primary key,
  page_id     text,
  sender_id   text,
  level       text not null default 'info' check (level in ('info', 'warn', 'error')),
  event       text not null,
  detail      jsonb,
  created_at  timestamptz not null default now()
);

create index if not exists atlas_events_created_idx on public.atlas_events (created_at desc);

alter table public.atlas_events enable row level security;
