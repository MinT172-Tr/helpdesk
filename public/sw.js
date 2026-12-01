// Service worker tá»‘i giáº£n: cho phÃ©p cÃ i app (PWA) vÃ  má»Ÿ Ä‘Æ°á»£c giao diá»‡n khi máº¡ng cháº­p chá»n.
// KhÃ´ng bao giá» cache /api (dá»¯ liá»‡u cÃ¡ nhÃ¢n, luÃ´n láº¥y má»›i).
const CACHE = 'hn-shell-v16';
const SHELL = ['/', '/style.css', '/app.js', '/pm.js', '/meetings.js', '/alerts.js', '/manifest.webmanifest', '/icons/icon.svg'];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', e => {
  e.waitUntil(caches.keys().then(keys => Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k))))
    .then(() => self.clients.claim()));
});

self.addEventListener('fetch', e => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== location.origin || url.pathname.startsWith('/api/')) return;
  // Máº¡ng trÆ°á»›c, lá»—i máº¡ng thÃ¬ dÃ¹ng báº£n Ä‘Ã£ lÆ°u
  e.respondWith(
    fetch(e.request)
      .then(res => {
        if (res.ok) { const copy = res.clone(); caches.open(CACHE).then(c => c.put(e.request, copy)); }
        return res;
      })
      .catch(() => caches.match(e.request).then(r => r || caches.match('/')))
  );
});
