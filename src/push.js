// Thông báo đẩy (Web Push) tới máy của từng người — không cần cài gì, chỉ bấm "Bật thông báo" 1 lần trên trình duyệt/app.
// Server gửi qua dịch vụ đẩy của trình duyệt (Google / Microsoft / Mozilla / Apple), nội dung mã hoá đầu cuối.
// Thông báo hiện ở góc màn hình kể cả khi đã tắt tab (Chrome/Edge chạy nền).
import webpush from 'web-push';
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { db, dataDir } from './db.js';
import { buildAlerts } from './alerts.js';

db.exec(`
CREATE TABLE IF NOT EXISTS push_subs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  endpoint TEXT NOT NULL UNIQUE,
  p256dh TEXT NOT NULL,
  auth TEXT NOT NULL,
  ua TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now','localtime')),
  last_ok TEXT
);
CREATE TABLE IF NOT EXISTS push_sent (
  user_id INTEGER NOT NULL,
  key TEXT NOT NULL,
  day TEXT NOT NULL,
  PRIMARY KEY (user_id, key, day)
);
`);

// Khoá VAPID: tạo 1 lần, lưu ở data/ (chuyển server thì mang theo để máy con không phải bật lại)
const VAPID_FILE = join(dataDir, 'vapid.json');
function vapid() {
  if (!existsSync(VAPID_FILE)) writeFileSync(VAPID_FILE, JSON.stringify(webpush.generateVAPIDKeys()), { mode: 0o600 });
  return JSON.parse(readFileSync(VAPID_FILE, 'utf8'));
}
const keys = vapid();
webpush.setVapidDetails(process.env.PUSH_SUBJECT || 'mailto:helpdesk-notes@localhost', keys.publicKey, keys.privateKey);
export const publicKey = keys.publicKey;

// Chỉ nhận endpoint của dịch vụ đẩy thật (không để server bị lợi dụng gửi request tới địa chỉ tuỳ ý)
const PUSH_HOSTS = [/^fcm\.googleapis\.com$/, /\.notify\.windows\.com$/, /^updates\.push\.services\.mozilla\.com$/, /(^|\.)push\.apple\.com$/];
const B64URL = /^[A-Za-z0-9_-]+={0,2}$/;

/** Lưu đăng ký của thiết bị cho người đang đăng nhập (thiết bị đổi người dùng → chuyển sang người mới). */
export function subscribe(userId, sub, ua) {
  let url;
  try { url = new URL(String(sub?.endpoint || '')); } catch { throw new Error('Đăng ký thông báo không hợp lệ'); }
  const { p256dh, auth } = sub.keys || {};
  if (url.protocol !== 'https:' || sub.endpoint.length > 1000 || !PUSH_HOSTS.some(r => r.test(url.hostname))
    || !B64URL.test(p256dh || '') || !B64URL.test(auth || '') || p256dh.length > 200 || auth.length > 100) {
    throw new Error('Đăng ký thông báo không hợp lệ');
  }
  const n = db.prepare('SELECT COUNT(*) n FROM push_subs WHERE user_id = ? AND endpoint != ?').get(userId, sub.endpoint).n;
  if (n >= 10) db.prepare('DELETE FROM push_subs WHERE id = (SELECT id FROM push_subs WHERE user_id = ? ORDER BY COALESCE(last_ok, created_at) LIMIT 1)').run(userId);
  db.prepare(`INSERT INTO push_subs (user_id, endpoint, p256dh, auth, ua) VALUES (?,?,?,?,?)
    ON CONFLICT(endpoint) DO UPDATE SET user_id = excluded.user_id, p256dh = excluded.p256dh, auth = excluded.auth, ua = excluded.ua`)
    .run(userId, sub.endpoint, p256dh, auth, String(ua || '').slice(0, 200));
}
export const unsubscribe = (userId, endpoint) => db.prepare('DELETE FROM push_subs WHERE user_id = ? AND endpoint = ?').run(userId, String(endpoint || '')).changes;
export const hasPush = userId => !!db.prepare('SELECT 1 FROM push_subs WHERE user_id = ? LIMIT 1').get(userId);
export const deviceCount = userId => db.prepare('SELECT COUNT(*) n FROM push_subs WHERE user_id = ?').get(userId).n;

/**
 * Gửi tới mọi thiết bị của 1 người. msg: { title, body, tag, url, urgent }.
 * Thiết bị đã gỡ / hết hạn (404, 410) → tự xoá. Trả về số thiết bị nhận.
 */
export async function sendToUser(userId, msg) {
  const subs = db.prepare('SELECT * FROM push_subs WHERE user_id = ?').all(userId);
  let ok = 0;
  await Promise.all(subs.map(async s => {
    try {
      await webpush.sendNotification({ endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } },
        JSON.stringify({ title: msg.title, body: msg.body || '', tag: msg.tag || undefined, url: msg.url || '/', urgent: !!msg.urgent }),
        { TTL: msg.ttl ?? 4 * 3600, urgency: msg.urgent ? 'high' : 'normal' });
      db.prepare("UPDATE push_subs SET last_ok = datetime('now','localtime') WHERE id = ?").run(s.id);
      ok++;
    } catch (e) {
      if (e.statusCode === 404 || e.statusCode === 410) db.prepare('DELETE FROM push_subs WHERE id = ?').run(s.id);
      else console.warn('[push] gửi lỗi:', e.statusCode || '', String(e.body || e.message || e).slice(0, 120));
    }
  }));
  return ok;
}

// ---------- Cảnh báo tồn đọng (quá hạn, đến hạn, ticket đứng yên…) — mỗi cảnh báo 1 lần/ngày/người ----------
const PUSH_FROM = Number(process.env.PUSH_HOUR_FROM ?? 7);
const PUSH_TO = Number(process.env.PUSH_HOUR_TO ?? 20);
const alertUrl = t => (t ? `/#open=${encodeURIComponent(`${t.view}:${t.id}${t.reason ? ':r' : ''}`)}` : '/');

export async function pushAlerts(users) {
  const h = new Date().getHours();
  if (h < PUSH_FROM || h >= PUSH_TO) return; // không nhắc ngoài giờ làm
  const day = new Date().toLocaleDateString('en-CA');
  db.prepare('DELETE FROM push_sent WHERE day < ?').run(day);
  for (const u of users) {
    if (!hasPush(u.id)) continue;
    const sent = new Set(db.prepare('SELECT key FROM push_sent WHERE user_id = ? AND day = ?').all(u.id, day).map(r => r.key));
    const fresh = buildAlerts(u.id).items.filter(i => i.level !== 'info' && !sent.has(i.key));
    if (!fresh.length) continue;
    const mark = db.prepare('INSERT OR IGNORE INTO push_sent (user_id, key, day) VALUES (?,?,?)');
    fresh.forEach(i => mark.run(u.id, i.key, day));
    const crit = fresh.filter(i => i.level === 'critical');
    if (fresh.length <= 3) {
      for (const i of fresh) {
        await sendToUser(u.id, {
          title: `${i.level === 'critical' ? '‼ Quan trọng' : 'Nhắc nhở'}: ${i.title}`, body: i.detail,
          tag: `${i.level === 'critical' ? 'crit' : 'warn'}-${i.key}`, url: alertUrl(i.target), urgent: i.level === 'critical',
        });
      }
    } else {
      await sendToUser(u.id, {
        title: `${fresh.length} cảnh báo mới${crit.length ? ` (${crit.length} quan trọng)` : ''}`,
        body: fresh.slice(0, 4).map(i => `• ${i.title} — ${i.detail.split(' · ')[0]}`).join('\n'),
        tag: `sum-${day}`, url: '/', urgent: crit.length > 0,
      });
    }
  }
}
