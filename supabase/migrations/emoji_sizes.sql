-- Таблица соответствия премиум-эмодзи Telegram и размеров обуви.
-- Zapier по ней переводит размеры, набранные эмодзи, в текст «👟35-42 размеры».
create table if not exists emoji_sizes (
  emoji_id text primary key,
  size numeric not null,
  note text
);
alter table emoji_sizes enable row level security;
create policy "emoji_sizes read" on emoji_sizes for select using (true);

insert into emoji_sizes (emoji_id, size, note) values
  ('5395554435126547539', 35, 'saidovswomen: первый размер ряда'),
  ('5393087573415450701', 42, 'saidovswomen: последний размер ряда')
on conflict (emoji_id) do nothing;
