import 'dotenv/config';
import express from 'express';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readFileSync, writeFileSync } from 'node:fs';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import * as db from './db.js';
import { enqueue, syncState, refreshProjects, pullHelpdesk, syncHooks } from './sync.js';
import { checkEasyhrm, onRecover, isChecking } from './uicheck.js';
import { getHealth } from './uihealth.js';
const HD_PULL_CRON = process.env.HD_PULL_CRON || '*/15 7-19 * * 1-6';
import { startReminder, notify, buildReminder, DEFAULT_REMINDER_CRON } from './reminder.js';
import * as push from './push.js';
import { buildAlerts } from './alerts.js';
import { verifyLogin, saveCookies, clearSession, InvalidCredentials } from './easyhrm.js';
import { encrypt, newToken, hashToken } from './secret.js';
import cron from 'node-cron';
import * as pm from './pmdb.js';
import { pmPull, pmPush, pmState } from './pm.js';
import * as mt from './meetings.js';
import * as files from './files.js';
import { aiEnabled, extractTicket } from './ai.js';
import * as team from './team.js';
import { buildReport, parseRange } from './teamReport.js';

const PORT = Number(process.env.PORT || 5080);
// Mặc định chỉ localhost. Đặt HOST=0.0.0.0 để đồng nghiệp trong mạng LAN dùng chung (nên đặt sau HTTPS).
const HOST = process.env.HOST || '127.0.0.1';
const SESSION_DAYS = 30;
const COOKIE = 'hn_session';

const app = express();
app.disable('x-powered-by');
// Chạy sau Cloudflare Tunnel / reverse proxy trên chính máy này: tin X-Forwarded-* chỉ khi kết nối tới từ loopback,
// để req.ip là IP thật của người dùng (chống dò mật khẩu) và req.secure = true khi truy cập qua HTTPS.
app.set('trust proxy', 'loopback');
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'same-origin');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  res.setHeader('Content-Security-Policy', [
    "default-src 'self'",
    "style-src 'self' https://fonts.googleapis.com",
    "style-src-attr 'unsafe-inline'", // chỉ cho thuộc tính style="" (độ dài thanh biểu đồ), không cho <style>/script inline
    "font-src 'self' https://fonts.gstatic.com",
    "img-src 'self' data: blob:",
    "connect-src 'self'",
    "frame-ancestors 'none'",
    "base-uri 'self'",
    "form-action 'self'",
  ].join('; '));
  if (req.secure) res.setHeader('Strict-Transport-Security', 'max-age=15552000');
  next();
});
// Body JSON nhỏ cho mọi API; riêng tạo việc / thêm ảnh được tới 45MB (ảnh base64, tối đa 10MB/ảnh)
const smallJson = express.json({ limit: '200kb' });
const bigJson = express.json({ limit: '45mb' });
// (chỉ khi đã đăng nhập — người lạ không gửi được body lớn)
let bigInFlight = 0; // tối đa 2 lượt tải ảnh lớn cùng lúc (tránh cạn RAM)
app.use((req, res, next) => {
  const big = req.method === 'POST' && /^\/api\/(tasks(\/\d+\/files)?|ai\/ticket)$/.test(req.path);
  const token = big && readCookie(req, COOKIE);
  if (!(token && db.sessionUser(hashToken(token)))) return smallJson(req, res, next);
  if (bigInFlight >= 2) return res.status(429).json({ error: 'Đang tải ảnh khác, thử lại sau vài giây' });
  bigInFlight++;
  let done = false;
  const release = () => { if (!done) { done = true; bigInFlight--; } };
  res.on('finish', release); res.on('close', release);
  return bigJson(req, res, next);
});
app.use(express.static(join(dirname(fileURLToPath(import.meta.url)), '..', 'public'), {
  setHeaders: (res, path) => { if (/sw\.js$|\.html$/.test(path)) res.setHeader('Cache-Control', 'no-cache'); },
}));

// Lỗi kiểm tra dữ liệu (Error tự ném, không có code) → báo cho người dùng; lỗi hệ thống (SQLite, file…) → thông báo chung
const wrap = fn => async (req, res) => {
  try { await fn(req, res); } catch (e) {
    if (e.code) { console.error('[api]', req.method, req.path, e.message); return res.status(500).json({ error: 'Lỗi máy chủ' }); }
    res.status(400).json({ error: e.message });
  }
};

function readCookie(req, name) {
  const m = (req.headers.cookie || '').split(';').map(s => s.trim()).find(s => s.startsWith(name + '='));
  return m ? decodeURIComponent(m.slice(name.length + 1)) : null;
}
function setSessionCookie(req, res, token, maxAgeSec) {
  const secure = req.secure || process.env.COOKIE_SECURE === 'true' ? '; Secure' : '';
  res.setHeader('Set-Cookie', `${COOKIE}=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAgeSec}${secure}`);
}

// ---------- Auth ----------
// Chống dò mật khẩu (app mở ra internet qua Tailscale Funnel):
// - ghi nhận lượt thử TRƯỚC khi hỏi easyhrm → gửi hàng loạt song song cũng bị đếm; đăng nhập đúng thì xoá lượt đó
// - giới hạn theo IP (IPv6 gộp theo /64) và theo tài khoản; tối đa vài lượt kiểm tra cùng lúc
const LOGIN_WINDOW = 15 * 60_000;
const MAX_PER_IP = 10, MAX_PER_USER = 8, MAX_IN_FLIGHT = 3;
const ipAttempts = new Map(), userAttempts = new Map(); // key → [timestamps]
let loginsInFlight = 0;
function ipKey(ip) {
  ip = String(ip || '').replace(/^::ffff:/, '');
  return ip.includes(':') ? ip.split(':').slice(0, 4).join(':') + '::/64' : ip;
}
function recent(map, key) {
  const now = Date.now();
  const list = (map.get(key) || []).filter(t => now - t < LOGIN_WINDOW);
  if (list.length) map.set(key, list); else map.delete(key);
  return list;
}
setInterval(() => { for (const m of [ipAttempts, userAttempts]) for (const k of [...m.keys()]) recent(m, k); }, 10 * 60_000).unref();

// Chỉ những tài khoản easyhrm trong ALLOWED_USERS (.env) được dùng app; để trống = ai có tài khoản easyhrm cũng vào được
const ALLOWED_USERS = new Set(String(process.env.ALLOWED_USERS || '').split(',').map(s => s.trim().toLowerCase()).filter(Boolean));
const isAllowed = username => !ALLOWED_USERS.size || ALLOWED_USERS.has(String(username).toLowerCase());
const activeUsers = () => db.listUsers().filter(u => isAllowed(u.username)); // job nền chỉ chạy cho người được phép
// Tối đa MAX_USERS tài khoản dùng app (mặc định 20): người đã từng đăng nhập luôn vào được; người mới chỉ khi còn chỗ
const MAX_USERS = Math.max(1, Number(process.env.MAX_USERS) || 20);
const hasSlot = username => {
  const users = db.listUsers();
  return users.some(u => u.username.toLowerCase() === String(username).toLowerCase()) || users.length < MAX_USERS;
};

// Giao diện easyhrm: đồng bộ lỗi → chạy bài tự kiểm tra (chỉ đọc). Lỗi phiên/mạng không phải do giao diện → bỏ qua.
// Đang ổn: tối đa 1 lần/giờ; đang lỗi: 20 phút/lần (để tự chạy lại sớm khi easyhrm ổn).
syncHooks.suspect = e => {
  if (e && /hết hạn|Sai tài khoản|đăng nhập lại|không phản hồi|ENOTFOUND|ECONNRESET|net::ERR/i.test(e.message || '')) return;
  checkEasyhrm(activeUsers(), { minGap: getHealth().ok ? 60 * 60_000 : 20 * 60_000 }).catch(() => {});
};
onRecover(() => {
  enqueue();
  pmPush();
  for (const u of activeUsers()) { pullHelpdesk(u.id); pmPull(u.id); }
});
function uiStatus() {
  const h = getHealth();
  const week = Date.now() - 7 * 86400_000;
  return {
    ok: h.ok,
    checking: isChecking(),
    checkedAt: h.checkedAt,
    failed: h.checks.filter(c => !c.ok).map(c => ({ name: c.name, detail: c.detail })),
    fallback: [...new Set([
      ...h.checks.filter(c => c.ok && c.fallback).map(c => c.name),
      ...Object.entries(h.fallbacks || {}).filter(([, at]) => new Date(at).getTime() > week).map(([k]) => k),
    ])],
  };
}

app.post('/api/auth/login', wrap(async (req, res) => {
  const username = String(req.body.username || '').trim().slice(0, 100);
  const password = String(req.body.password || '').slice(0, 200);
  const remember = req.body.remember !== false;
  if (!username || !password) return res.status(400).json({ error: 'Nhập tài khoản và mật khẩu' });
  const ip = ipKey(req.ip), ukey = username.toLowerCase();
  if (recent(ipAttempts, ip).length >= MAX_PER_IP || recent(userAttempts, ukey).length >= MAX_PER_USER) {
    return res.status(429).json({ error: 'Thử sai quá nhiều lần, đợi 15 phút rồi thử lại' });
  }
  if (loginsInFlight >= MAX_IN_FLIGHT) return res.status(429).json({ error: 'Máy chủ đang bận, thử lại sau vài giây' });
  const stamp = Date.now();
  ipAttempts.set(ip, [...recent(ipAttempts, ip), stamp]);
  userAttempts.set(ukey, [...recent(userAttempts, ukey), stamp]);
  const forget = () => {
    for (const [m, k] of [[ipAttempts, ip], [userAttempts, ukey]]) {
      const l = (m.get(k) || []).filter(t => t !== stamp);
      if (l.length) m.set(k, l); else m.delete(k);
    }
  };
  if (!isAllowed(username)) return res.status(403).json({ error: 'Tài khoản này chưa được cấp quyền dùng Helpdesk Notes — liên hệ người quản trị app' });
  if (!hasSlot(username)) return res.status(403).json({ error: `Helpdesk Notes đã đủ ${MAX_USERS} người dùng — liên hệ người quản trị app` });

  let cookies;
  loginsInFlight++;
  try {
    cookies = await verifyLogin(username, password);
  } catch (e) {
    if (e instanceof InvalidCredentials) return res.status(401).json({ error: e.message }); // giữ lượt thử sai
    forget();
    console.error('[login] easyhrm:', e.message);
    return res.status(502).json({ error: 'Không kết nối được hotro.easyhrm.vn, thử lại sau' });
  } finally {
    loginsInFlight--;
  }
  forget();
  const user = db.upsertUser(username, remember ? encrypt(password) : null);
  saveCookies(user.id, cookies);
  const token = newToken();
  db.createSession(hashToken(token), user.id, SESSION_DAYS);
  setSessionCookie(req, res, token, SESSION_DAYS * 86400);
  refreshProjects(user.id);
  pullHelpdesk(user.id);
  if (!user.pm_pulled_at) pmPull(user.id);
  res.json({ username: user.username, remember: Boolean(user.password_enc), manager: team.isManager(user) });
}));

app.post('/api/auth/logout', (req, res) => {
  const token = readCookie(req, COOKIE);
  if (token) {
    const user = db.sessionUser(hashToken(token));
    db.deleteSession(hashToken(token));
    // Không ghi nhớ mật khẩu → xoá luôn phiên easyhrm của người này
    if (user && !user.password_enc) clearSession(user.id);
    // Đăng xuất trên máy chạy server → máy này thôi nhận thông báo Windows của người đó
    if (user && isLocalRequest(req)) db.clearLocal(user.id);
  }
  setSessionCookie(req, res, '', 0);
  res.json({ ok: true });
});

// ---------- Phím tắt Copy → Ctrl+Shift+H (scripts/zalo-hotkey.ps1 trên máy này) ----------
// Script gửi nội dung clipboard kèm khoá trong data/local.key (chỉ người dùng máy này đọc được),
// nhận mã nháp dùng 1 lần rồi mở app tại /#compose=<mã>. Trang web lạ không gửi được vì không có khoá.
const LOCAL_KEY = (() => {
  const f = join(db.dataDir, 'local.key');
  try { const k = readFileSync(f, 'utf8').trim(); if (k.length >= 32) return k; } catch { /* tạo mới */ }
  const k = randomBytes(24).toString('hex');
  writeFileSync(f, k, { mode: 0o600 });
  return k;
})();
const drafts = new Map(); // mã → { text, exp }
app.post('/local/compose', (req, res) => {
  const key = Buffer.from(String(req.headers['x-local-key'] || ''));
  const ok = isLocalRequest(req) && key.length === LOCAL_KEY.length && timingSafeEqual(key, Buffer.from(LOCAL_KEY));
  if (!ok) return res.status(403).json({ error: 'Không được phép' });
  const text = String(req.body?.text ?? '').slice(0, 20000).trim();
  if (!text) return res.status(400).json({ error: 'Clipboard trống' });
  const now = Date.now();
  for (const [k, v] of drafts) if (v.exp < now) drafts.delete(k);
  if (drafts.size >= 50) drafts.delete(drafts.keys().next().value);
  const id = randomBytes(12).toString('hex');
  const me = db.desktopUser()?.id;
  drafts.set(id, { text, exp: now + 10 * 60_000, userId: me || null }); // chỉ người dùng tại máy này đọc được
  // App/tab đang mở trên chính máy này → đẩy thẳng vào đó, không mở tab mới
  const target = [...liveClients].reverse().find(c => c.local && (!me || c.userId === me));
  if (target) target.res.write(`event: compose\ndata: ${JSON.stringify({ id })}\n\n`);
  res.json({ id, url: `http://localhost:${PORT}/#compose=${id}`, delivered: Boolean(target) });
});

// Kênh đẩy sự kiện tới các cửa sổ app đang mở (Server-Sent Events)
const liveClients = new Set(); // { res, userId, local }

/** Request mở trực tiếp trên máy chạy server (không qua tunnel/proxy). */
function isLocalRequest(req) {
  const ip = req.socket.remoteAddress || '';
  const direct = ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(ip);
  const h = req.headers;
  // cloudflared (cf-connecting-ip) và tailscale serve/funnel (x-forwarded-*, tailscale-*) đều nối tới từ 127.0.0.1
  return direct && !h['x-forwarded-for'] && !h['x-forwarded-proto'] && !h['cf-connecting-ip']
    && !h['tailscale-user-login'] && !h['tailscale-funnel-request'];
}


// Mọi /api phía dưới cần đăng nhập
const localSeen = new Map(); // userId → lần ghi gần nhất (giảm ghi DB)
app.use('/api', (req, res, next) => {
  const token = readCookie(req, COOKIE);
  const user = token && db.sessionUser(hashToken(token));
  if (!user || !isAllowed(user.username)) return res.status(401).json({ error: 'Chưa đăng nhập' });
  req.user = user;
  team.touchSeen(user.id);
  // Ghi nhận tài khoản đang dùng app trên chính máy này → chỉ người đó nhận thông báo Windows
  if (isLocalRequest(req) && Date.now() - (localSeen.get(user.id) || 0) > 60_000) {
    localSeen.set(user.id, Date.now());
    db.touchLocal(user.id);
  }
  next();
});

app.get('/api/auth/me', (req, res) => res.json({
  username: req.user.username, remember: Boolean(req.user.password_enc),
  desktop: db.desktopUser()?.id === req.user.id, // máy này đang nhận thông báo Windows cho tài khoản này
  manager: team.isManager(req.user),
}));

// ---------- Đội nhóm (chỉ tài khoản trong MANAGERS) ----------
const managerOnly = (req, res, next) => (team.isManager(req.user) ? next() : res.status(403).json({ error: 'Chỉ quản lý mới xem được bảng đội nhóm' }));
app.get('/api/team', managerOnly, wrap((req, res) => {
  let range = null;
  if (req.query.from || req.query.to) {
    try { range = parseRange(req.query.from, req.query.to); } catch (e) { return res.status(400).json({ error: e.message }); }
  }
  res.json(team.overview(activeUsers(), range));
}));
app.get('/api/team/export.xlsx', managerOnly, wrap(async (req, res) => {
  let range;
  try { range = parseRange(req.query.from, req.query.to); } catch (e) { return res.status(400).json({ error: e.message }); }
  const buf = await buildReport(activeUsers(), range, req.user.display_name || req.user.username);
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', `attachment; filename="bao-cao-doi-nhom_${range.from}_${range.to}.xlsx"`);
  res.send(Buffer.from(buf));
}));
app.post('/api/team/:id/remind', managerOnly, wrap(async (req, res) => {
  const target = activeUsers().find(u => u.id === idOf(req));
  if (!target) return res.status(404).json({ error: 'Không tìm thấy người dùng' });
  res.json(await team.nudge(req.user, target, req.body?.note));
}));

app.get('/api/events', (req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
  res.write('retry: 5000\n\n');
  const c = { res, userId: req.user.id, local: isLocalRequest(req) };
  // Mỗi người tối đa 5 kết nối; mở thêm thì đóng kết nối cũ nhất
  const mine = [...liveClients].filter(x => x.userId === c.userId);
  if (mine.length >= 5) { mine[0].res.end(); liveClients.delete(mine[0]); }
  liveClients.add(c);
  const ping = setInterval(() => res.write(': ping\n\n'), 25_000);
  req.on('close', () => { clearInterval(ping); liveClients.delete(c); });
});

// Lấy nội dung nháp từ phím tắt (dùng 1 lần)
app.get('/api/compose/:id', (req, res) => {
  const d = drafts.get(String(req.params.id));
  if (!d || d.exp < Date.now() || (d.userId && d.userId !== req.user.id)) return res.status(404).json({ error: 'Nội dung đã hết hạn — bấm phím tắt lại' });
  drafts.delete(String(req.params.id));
  res.json({ text: d.text });
});

// ---------- Tasks ----------
const uid = req => req.user.id;
const idOf = req => Number(req.params.id);

app.get('/api/tasks', wrap((req, res) => res.json(db.listTasks(uid(req), req.query))));
app.get('/api/tasks/:id', wrap((req, res) => {
  const t = db.getTask(uid(req), idOf(req));
  if (!t) return res.status(404).json({ error: 'Không tìm thấy' });
  res.json({ ...t, files: files.listFiles(uid(req), t.id) });
}));
app.post('/api/tasks', wrap(async (req, res) => {
  const prepared = await files.prepareFiles(req.body.files); // kiểm tra + nén ảnh trước khi tạo việc
  const t = db.createTask(uid(req), req.body);
  try {
    files.storeFiles(uid(req), t.id, prepared); // ảnh dán vào lúc tạo → đi kèm form tạo thẻ trên easyhrm
  } catch (e) {
    db.deleteTask(uid(req), t.id);
    throw e;
  }
  enqueue();
  res.status(201).json({ ...t, files: files.listFiles(uid(req), t.id) });
}));

// ---------- Ảnh đính kèm ----------
app.post('/api/tasks/:id/files', wrap(async (req, res) => {
  const t = db.getTask(uid(req), idOf(req));
  if (!t) return res.status(404).json({ error: 'Không tìm thấy' });
  await files.saveFiles(uid(req), t.id, req.body.files);
  db.setSync(t.id, { sync_status: 'pending', sync_error: null }); // đẩy ảnh mới lên thẻ
  enqueue();
  res.status(201).json(files.listFiles(uid(req), t.id));
}));
app.get('/api/tasks/:id/files/:fid', (req, res) => {
  const f = files.getFile(uid(req), idOf(req), Number(req.params.fid));
  if (!f) return res.status(404).end();
  res.setHeader('Content-Type', f.mime);
  res.setHeader('Cache-Control', 'private, max-age=86400');
  res.setHeader('Content-Disposition', `inline; filename*=UTF-8''${encodeURIComponent(f.name)}`);
  res.sendFile(f.path);
});
app.delete('/api/tasks/:id/files/:fid', (req, res) => {
  const r = files.deleteFile(uid(req), idOf(req), Number(req.params.fid));
  if (r === 'synced') return res.status(409).json({ error: 'Ảnh đã đưa lên easyhrm — xoá trực tiếp trên easyhrm' });
  res.status(r === 'ok' ? 204 : 404).end();
});
app.put('/api/tasks/:id', wrap((req, res) => {
  const t = db.updateTask(uid(req), idOf(req), req.body);
  if (!t) return res.status(404).json({ error: 'Không tìm thấy' });
  enqueue(); res.json(t);
}));
app.delete('/api/tasks/:id', wrap((req, res) => {
  if (db.getTask(uid(req), idOf(req))) files.deleteTaskFiles(uid(req), idOf(req));
  res.status(db.deleteTask(uid(req), idOf(req)) ? 204 : 404).end();
}));
app.post('/api/tasks/:id/notes', wrap((req, res) => {
  const t = db.addNote(uid(req), idOf(req), req.body.content);
  if (!t) return res.status(404).json({ error: 'Không tìm thấy' });
  enqueue(); res.status(201).json(t);
}));

app.post('/api/sync', (req, res) => { enqueue(); res.json({ ok: true }); });
// ---------- Thông báo đẩy (Web Push): máy nào cũng nhận, không cần cài gì ----------
app.get('/api/push/key', (req, res) => res.json({ key: push.publicKey, devices: push.deviceCount(uid(req)) }));
app.post('/api/push/subscribe', wrap((req, res) => {
  push.subscribe(uid(req), req.body?.sub, req.headers['user-agent']);
  res.json({ ok: true, devices: push.deviceCount(uid(req)) });
}));
app.post('/api/push/unsubscribe', wrap((req, res) => res.json({ ok: push.unsubscribe(uid(req), req.body?.endpoint) > 0 })));
app.post('/api/push/test', wrap(async (req, res) => {
  const n = await push.sendToUser(uid(req), { title: 'Helpdesk Notes đã bật thông báo', body: 'Bạn sẽ nhận nhắc việc ở góc màn hình kể cả khi đã tắt app.', tag: 'test' });
  res.json({ sent: n });
}));
app.post('/api/pull', (req, res) => { pullHelpdesk(uid(req)); res.json({ ok: true }); });
// Kiểm tra lại giao diện easyhrm ngay (nút "Kiểm tra lại" trên app); tối đa 1 lần / 2 phút
// AI (SDS-AI nội bộ): đọc tin nhắn / ảnh chụp đoạn chat → gợi ý tiêu đề, khách hàng, cấp độ, mô tả cho form
// Giới hạn lượt gọi (chung cả app / từng người / khi SDS-AI báo hết lượt) và bộ nhớ đệm nằm trong src/ai.js
const IMG_DATA_URL = /^data:image\/(png|jpeg|webp|gif);base64,[A-Za-z0-9+/=]+$/;
app.post('/api/ai/ticket', wrap(async (req, res) => {
  if (!aiEnabled()) return res.status(404).json({ error: 'Chưa bật AI (SDS_AI_KEY)' });
  const text = typeof req.body?.text === 'string' ? req.body.text.trim().slice(0, 20000) : '';
  const images = Array.isArray(req.body?.images) ? req.body.images : [];
  if (images.length > 3 || images.some(u => typeof u !== 'string' || u.length > 8_000_000 || !IMG_DATA_URL.test(u))) {
    return res.status(400).json({ error: 'Ảnh không hợp lệ (tối đa 3 ảnh PNG/JPEG/WebP/GIF)' });
  }
  if (!text && !images.length) return res.status(400).json({ error: 'Chưa có nội dung để đọc' });
  res.json(await extractTicket({ text, images, userId: uid(req) }));
}));

app.post('/api/easyhrm/check', (req, res) => {
  checkEasyhrm(activeUsers(), { minGap: 2 * 60_000 }).catch(() => {});
  res.json({ ok: true });
});
app.get('/api/alerts', wrap((req, res) => res.json(buildAlerts(uid(req)))));
app.get('/api/projects', (req, res) => res.json(db.userProjects(uid(req))));
app.post('/api/projects/refresh', (req, res) => { refreshProjects(uid(req)); res.json({ ok: true }); });
app.get('/api/status', (req, res) => res.json({
  running: syncState.running,
  lastRun: syncState.lastRun,
  lastError: syncState.errors[uid(req)] || null,
  reminderCron: process.env.REMINDER_CRON || DEFAULT_REMINDER_CRON,
  ...publicLink(),
  ui: uiStatus(),
  ai: aiEnabled(),
  pull: {
    at: req.user.hd_pulled_at || null,
    error: db.getUser(uid(req))?.hd_error || null,
    last: syncState.lastPull[uid(req)] || null,
    cron: HD_PULL_CRON,
  },
}));

// Link truy cập từ thiết bị khác: ưu tiên Tailscale (cố định, scripts/tailscale.ps1),
// sau đó Cloudflare quick tunnel (đổi mỗi lần mở, scripts/public-tunnel.ps1)
function readData(name) {
  try { return readFileSync(join(db.dataDir, name), 'utf8').replace(/^﻿/, '').trim(); } catch { return ''; }
}
function publicLink() {
  try {
    const t = JSON.parse(readData('tailscale-url.json') || 'null');
    if (t && /^https:\/\/[a-z0-9-]+\.[a-z0-9-]+\.ts\.net$/.test(t.url) && ['serve', 'funnel'].includes(t.mode)) {
      return { publicUrl: t.url, publicKind: t.mode };
    }
  } catch { /* file hỏng → bỏ qua */ }
  const u = readData('public-url.txt');
  return /^https:\/\/[a-z0-9-]+\.trycloudflare\.com$/.test(u) ? { publicUrl: u, publicKind: 'cloudflare' } : { publicUrl: null, publicKind: null };
}
app.get('/api/stats', wrap((req, res) => res.json(db.stats(uid(req)))));
// Dashboard cá nhân: hỗ trợ + task dự án của chính mình + lịch họp hôm nay
app.get('/api/dashboard', wrap((req, res) => {
  const u = db.getUser(uid(req));
  res.json({
    me: { username: u.username, name: u.display_name || u.username },
    helpdesk: db.stats(uid(req)),
    pm: pm.myTaskStats(uid(req)),
    meetings: { ...mt.meetingSummary(uid(req)), list: mt.todayMeetings(uid(req)).map(m => ({ id: m.id, title: m.title, start_at: m.start_at, status: m.status })) },
  });
}));
// Thử nhắc: trên máy chạy server → thông báo Windows; thiết bị khác → giao diện tự hiện thông báo trình duyệt
app.post('/api/remind-now', wrap(async (req, res) => {
  if (isLocalRequest(req)) db.touchLocal(uid(req));
  if (push.hasPush(uid(req))) { // đã bật thông báo đẩy → gửi tới mọi thiết bị của người này
    const r = buildReminder(uid(req));
    const n = await push.sendToUser(uid(req), { title: r.title, body: r.message, tag: 'digest', url: r.url });
    return res.json({ sent: n > 0, push: true });
  }
  const sent = notify(PORT, uid(req)) > 0;
  res.json({ sent, desktop: sent });
}));

// ---------- Lý do tồn đọng ----------
app.get('/api/tasks/:id/late', wrap((req, res) => {
  const t = db.getTask(uid(req), idOf(req));
  if (!t) return res.status(404).json({ error: 'Không tìm thấy' });
  const late = db.lateTasks(uid(req)).find(x => x.id === t.id) || null;
  res.json({ late, reasons: db.lateReasons(uid(req), t.id) });
}));
app.post('/api/tasks/:id/late', wrap((req, res) => {
  const t = db.addLateReason(uid(req), idOf(req), req.body.reason);
  if (!t) return res.status(404).json({ error: 'Không tìm thấy' });
  res.status(201).json({ ok: true });
}));

// ---------- Quản trị dự án ----------
const PM_CRON = process.env.PM_PULL_CRON || '*/30 7-19 * * 1-6';
app.get('/api/pm/summary', wrap((req, res) => res.json({
  ...pm.summary(uid(req)), running: pmState.running, progress: pmState.progress, cron: PM_CRON,
})));
app.get('/api/pm/projects', wrap((req, res) => res.json(pm.listProjects(uid(req)))));
app.get('/api/pm/projects/:cid', wrap((req, res) => {
  const p = pm.getProject(uid(req), Number(req.params.cid));
  p ? res.json(p) : res.status(404).json({ error: 'Không tìm thấy dự án' });
}));
app.get('/api/pm/my-tasks', wrap((req, res) => res.json(pm.myTasks(uid(req)))));
app.put('/api/pm/tasks/:id', wrap((req, res) => {
  const t = pm.requestStatus(uid(req), idOf(req), req.body.status);
  if (!t) return res.status(404).json({ error: 'Không tìm thấy task' });
  pmPush(); res.json(t);
}));
app.delete('/api/pm/tasks/:id', wrap((req, res) => res.status(pm.cancelCreate(uid(req), idOf(req)) ? 204 : 409).end()));
app.post('/api/pm/projects/:cid/tasks', wrap((req, res) => {
  const t = pm.requestCreate(uid(req), Number(req.params.cid), req.body);
  pmPush(); res.status(201).json(t);
}));
app.post('/api/pm/refresh', (req, res) => { pm.retryErrors(uid(req)); pmPush(); pmPull(uid(req)); res.json({ ok: true }); });

// ---------- Lịch họp ----------
app.get('/api/meetings', wrap((req, res) => res.json(mt.listMeetings(uid(req), req.query))));
app.get('/api/meetings/summary', wrap((req, res) => res.json(mt.meetingSummary(uid(req)))));
app.get('/api/meetings/:id', wrap((req, res) => {
  const m = mt.getMeeting(uid(req), idOf(req));
  m ? res.json(m) : res.status(404).json({ error: 'Không tìm thấy cuộc họp' });
}));
app.post('/api/meetings', wrap((req, res) => res.status(201).json(mt.createMeeting(uid(req), req.body))));
app.put('/api/meetings/:id', wrap((req, res) => {
  const m = mt.updateMeeting(uid(req), idOf(req), req.body);
  m ? res.json(m) : res.status(404).json({ error: 'Không tìm thấy cuộc họp' });
}));
app.delete('/api/meetings/:id', wrap((req, res) => res.status(mt.deleteMeeting(uid(req), idOf(req)) ? 204 : 404).end()));

// Lỗi đọc body (quá lớn / JSON hỏng) → trả JSON tiếng Việt
app.use((err, req, res, next) => {
  if (err?.type === 'entity.too.large') return res.status(413).json({ error: 'Dữ liệu quá lớn (ảnh tối đa 10MB/ảnh)' });
  if (err?.type === 'entity.parse.failed' || err?.type === 'charset.unsupported' || err?.type === 'encoding.unsupported' || err?.status === 400 || err?.status === 415) {
    return res.status(400).json({ error: 'Dữ liệu gửi lên không hợp lệ' });
  }
  // Không trả stack trace / đường dẫn máy chủ ra ngoài
  console.error('[error]', req.method, req.path, err?.message);
  if (res.headersSent) return res.end();
  res.status(err?.status === 404 ? 404 : 500).json({ error: 'Lỗi máy chủ' });
});

app.listen(PORT, HOST, () => {
  console.log(`Helpdesk Notes: http://${HOST === '0.0.0.0' ? 'localhost' : HOST}:${PORT}`);
  startReminder(PORT);
  setTimeout(() => notify(PORT, undefined, { alertsOnly: true }), 5000); // khởi động: chỉ nhắc nếu có việc gấp
  enqueue();
  // Dự án: đọc lại định kỳ; khi khởi động thì đọc nếu dữ liệu cũ hơn 30 phút
  const pullAll = () => activeUsers().forEach(u => pmPull(u.id));
  if (cron.validate(PM_CRON)) cron.schedule(PM_CRON, pullAll);
  const stale = u => !u.pm_pulled_at || Date.now() - new Date(u.pm_pulled_at.replace(' ', 'T')).getTime() > 30 * 60_000;
  activeUsers().filter(stale).forEach(u => pmPull(u.id));
  pmPush();
  console.log(`[pm] Lịch đọc dự án: ${PM_CRON}`);
  cron.schedule('* * * * *', () => { try { mt.remindUpcoming(PORT); } catch (e) { console.error('[meetings]', e.message); } });
  // Thông báo đẩy: cảnh báo tồn đọng mỗi phút (trong giờ làm) + bản tóm tắt theo lịch nhắc, cho mọi người đã bật
  cron.schedule('* * * * *', () => push.pushAlerts(activeUsers()).catch(e => console.error('[push]', e.message)));
  const digestCron = process.env.REMINDER_CRON || DEFAULT_REMINDER_CRON;
  if (cron.validate(digestCron)) cron.schedule(digestCron, () => {
    for (const u of activeUsers()) {
      if (!push.hasPush(u.id)) continue;
      const r = buildReminder(u.id);
      push.sendToUser(u.id, { title: r.title, body: r.message, tag: `digest-${r.kind}`, url: r.url }).catch(() => {});
    }
  });
  // Hỗ trợ: đọc ngược kanban định kỳ; khi khởi động thì đọc nếu cũ hơn 15 phút
  if (cron.validate(HD_PULL_CRON)) cron.schedule(HD_PULL_CRON, () => activeUsers().forEach(u => pullHelpdesk(u.id)));
  const hdStale = u => !u.hd_pulled_at || Date.now() - new Date(u.hd_pulled_at.replace(' ', 'T')).getTime() > 15 * 60_000;
  activeUsers().filter(hdStale).forEach(u => pullHelpdesk(u.id));
  console.log(`[sync] Lịch đọc ngược kanban hỗ trợ: ${HD_PULL_CRON}`);
  // Ảnh đính kèm chỉ giữ trên máy FILE_RETENTION_DAYS ngày (mặc định 90): dọn khi khởi động và 12:30 hằng ngày
  const purge = () => { try { const n = files.purgeOldFiles(); if (n) console.log(`[files] đã xoá ${n} ảnh quá ${files.RETENTION_DAYS} ngày`); } catch (e) { console.error('[files]', e.message); } };
  purge();
  cron.schedule('30 12 * * *', purge);
  // Kiểm tra giao diện easyhrm: 1 phút sau khi khởi động và 6:45 sáng (trước giờ làm), thứ 2 – thứ 7
  setTimeout(() => checkEasyhrm(activeUsers(), { force: true }).catch(() => {}), 60_000);
  cron.schedule('45 6 * * 1-6', () => checkEasyhrm(activeUsers(), { force: true }).catch(() => {}));
});
