// Service worker tá»‘i giáº£n: cho phÃ©p cÃ i app (PWA) vÃ  má»Ÿ Ä‘Æ°á»£c giao diá»‡n khi máº¡ng cháº­p chá»n.
// KhÃ´ng bao giá» cache /api (dá»¯ liá»‡u cÃ¡ nhÃ¢n, luÃ´n láº¥y má»›i).
const CACHE = 'hn-shell-v29';
const SHELL = ['/', '/style.css', '/app.js', '/pm.js', '/meetings.js', '/alerts.js', '/team.js', '/manifest.webmanifest', '/icons/icon.svg'];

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

// ---------- Thông báo đẩy từ server (hiện ở góc màn hình kể cả khi đã tắt tab/app) ----------
self.addEventListener('push', e => {
  let d = {};
  try { d = e.data ? e.data.json() : {}; } catch { d = { body: e.data ? e.data.text() : '' }; }
  e.waitUntil(self.registration.showNotification(d.title || 'Helpdesk Notes', {
    body: d.body || '',
    tag: d.tag || undefined,
    renotify: !!d.tag,
    icon: '/icons/icon-192.png',
    badge: '/icons/icon-192.png',
    requireInteraction: !!d.urgent, // cảnh báo quan trọng / họp: giữ trên màn hình đến khi bấm
    data: { url: d.url || '/' },
  }));
});

// Bấm thông báo → về cửa sổ app đang mở (không mở tab mới), chưa mở thì mở app
self.addEventListener('notificationclick', e => {
  e.notification.close();
  const url = new URL(e.notification.data?.url || '/', self.location.origin);
  if (url.origin !== self.location.origin) return;
  e.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(list => {
    const win = list.find(c => new URL(c.url).origin === self.location.origin);
    if (win) { win.postMessage({ type: 'open', hash: url.hash }); return win.focus(); }
    return self.clients.openWindow(url.href);
  }));
});

// Trình duyệt đổi đăng ký (hết hạn khoá) → đăng ký lại và báo server
self.addEventListener('pushsubscriptionchange', e => {
  e.waitUntil((async () => {
    const { key } = await fetch('/api/push/key', { credentials: 'same-origin' }).then(r => r.json());
    const sub = await self.registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
    await fetch('/api/push/subscribe', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ sub }) });
  })().catch(() => {}));
});
