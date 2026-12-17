alter table public.order_chats add column if not exists ai_off boolean not null default false;
alter table public.order_chats add column if not exists ai_paused_until timestamptz;
create table if not exists public.order_messages (
  id bigint generated always as identity primary key,
  user_id bigint not null,
  role text not null check (role in ('user','assistant')),
  text text not null,
  created_at timestamptz not null default now()
);
create index if not exists order_messages_user_idx on public.order_messages(user_id, id desc);
alter table public.order_messages enable row level security;
