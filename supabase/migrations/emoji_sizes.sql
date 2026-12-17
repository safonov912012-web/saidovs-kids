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

-- Набор «SAIDOVS STORE N1», чёрные круглые эмодзи с размерами (по порядку в наборе, 2026-12-17).
insert into emoji_sizes (emoji_id, size, note) values
  ('5395363876017559914', 36, 'набор SAIDOVS STORE N1: чёрные круглые'),
  ('5393526527663037271', 37, 'набор SAIDOVS STORE N1: чёрные круглые'),
  ('5393499280390510716', 38, 'набор SAIDOVS STORE N1: чёрные круглые'),
  ('5393140053620842083', 38.5, 'набор SAIDOVS STORE N1: чёрные круглые'),
  ('5393172085486935612', 39, 'набор SAIDOVS STORE N1: чёрные круглые'),
  ('5395663080619269666', 40, 'набор SAIDOVS STORE N1: чёрные круглые'),
  ('5393070586819795671', 40.5, 'набор SAIDOVS STORE N1: чёрные круглые'),
  ('5393495651143149815', 41, 'набор SAIDOVS STORE N1: чёрные круглые'),
  ('5393359178557316596', 41.5, 'набор SAIDOVS STORE N1: чёрные круглые'),
  ('5393460032979358876', 42.5, 'набор SAIDOVS STORE N1: чёрные круглые'),
  ('5393356017461386353', 43, 'набор SAIDOVS STORE N1: чёрные круглые'),
  ('5393086194730948728', 43.5, 'набор SAIDOVS STORE N1: чёрные круглые'),
  ('5393441358461558105', 44, 'набор SAIDOVS STORE N1: чёрные круглые'),
  ('5393320210319039140', 44.5, 'набор SAIDOVS STORE N1: чёрные круглые'),
  ('5393455076587101220', 45, 'набор SAIDOVS STORE N1: чёрные круглые'),
  ('5395542885959488755', 45.5, 'набор SAIDOVS STORE N1: чёрные круглые'),
  ('5393348307995089311', 46, 'набор SAIDOVS STORE N1: чёрные круглые'),
  ('5393137227532358754', 46.5, 'набор SAIDOVS STORE N1: чёрные круглые'),
  ('5393199800910895313', 47, 'набор SAIDOVS STORE N1: чёрные круглые'),
  ('5393255120089671070', 47.5, 'набор SAIDOVS STORE N1: чёрные круглые'),
  ('5393407114687306130', 48, 'набор SAIDOVS STORE N1: чёрные круглые'),
  ('5393137571129743816', 48.5, 'набор SAIDOVS STORE N1: чёрные круглые')
on conflict (emoji_id) do nothing;
