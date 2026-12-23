// Service worker: сеть в приоритете (каталог всегда свежий), кэш — запасной вариант без интернета.
const CACHE = 'saidovs-v5';
const SHELL = ['./', 'index.html', 'logo.png', 'favicon.png', 'icons/icon-192.png', 'icons/icon-512.png', 'icons/logo-shape.png', 'icons/apple-touch-icon.png', 'manifest.webmanifest'];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(SHELL.map(u => new Request(u, {cache: 'reload'})))).then(() => self.skipWaiting()));
});

self.addEventListener('activate', e => {
  e.waitUntil(
    caches.keys()
      .then(keys => Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  // Только файлы самого сайта: Supabase, Telegram и т.п. не трогаем
  if (url.origin !== self.location.origin) return;
  e.respondWith(
    fetch(req, {cache: 'no-cache'}) // всегда сверяемся с сервером, чтобы изменения сайта были видны сразу
      .then(res => {
        if (res.ok) { const copy = res.clone(); caches.open(CACHE).then(c => c.put(req, copy)); }
        return res;
      })
      .catch(() => caches.match(req).then(r => r || (req.mode === 'navigate' ? caches.match('index.html') : Response.error())))
  );
});
