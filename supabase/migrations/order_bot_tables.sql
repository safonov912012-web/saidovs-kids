create table if not exists public.bot_settings (key text primary key, value text not null);
create table if not exists public.order_chats (
  user_id bigint primary key,
  topic_id integer not null,
  name text,
  created_at timestamptz not null default now()
);
create index if not exists order_chats_topic_idx on public.order_chats(topic_id);
alter table public.bot_settings enable row level security;
alter table public.order_chats enable row level security;
