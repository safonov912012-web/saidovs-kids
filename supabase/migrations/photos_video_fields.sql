-- Заставка видео хранится в photos как обычное фото, плюс ссылка на видео в Telegram и длительность.
alter table photos add column if not exists video_url text, add column if not exists video_duration text;
