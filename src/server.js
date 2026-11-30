import 'dotenv/config';
import express from 'express';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readFileSync } from 'node:fs';
import * as db from './db.js';
import { enqueue, syncState, refreshProjects } from './sync.js';
import { startReminder, notify } from './reminder.js';
import { verifyLogin, saveCookies, clearSession, InvalidCredentials } from './easyhrm.js';
import { encrypt, newToken, hashToken } from './secret.js';
import cron from 'node-cron';
import * as pm from './pmdb.js';
import { pmPull, pmPush, pmState } from './pm.js';
import * as mt from './meetings.js';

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
    "img-src 'self' data:",
    "connect-src 'self'",
    "frame-ancestors 'none'",
    "base-uri 'self'",
    "form-action 'self'",
  ].join('; '));
  if (req.secure) res.setHeader('Strict-Transport-Security', 'max-age=15552000');
  next();
});
app.use(express.json({ limit: '200kb' }));
app.use(express.static(join(dirname(fileURLToPath(import.meta.url)), '..', 'public'), {
  setHeaders: (res, path) => { if (/sw\.js$|\.html$/.test(path)) res.setHeader('Cache-Control', 'no-cache'); },
}));

const wrap = fn => async (req, res) => {
  try { await fn(req, res); } catch (e) { res.status(400).json({ error: e.message }); }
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
const attempts = new Map(); // ip → [timestamps] — chống dò mật khẩu
function tooManyAttempts(ip) {
  const now = Date.now();
  const list = (attempts.get(ip) || []).filter(t => now - t < 5 * 60_000);
  attempts.set(ip, list);
  return list.length >= 10;
}

app.post('/api/auth/login', wrap(async (req, res) => {
  const username = String(req.body.username || '').trim();
  const password = String(req.body.password || '');
  const remember = req.body.remember !== false;
  if (!username || !password) return res.status(400).json({ error: 'Nhập tài khoản và mật khẩu' });
  if (tooManyAttempts(req.ip)) return res.status(429).json({ error: 'Thử sai quá nhiều lần, đợi 5 phút' });

  let cookies;
  try {
    cookies = await verifyLogin(username, password);
  } catch (e) {
    if (e instanceof InvalidCredentials) {
      attempts.get(req.ip).push(Date.now());
      return res.status(401).json({ error: e.message });
    }
    return res.status(502).json({ error: 'Không kết nối được hotro.easyhrm.vn: ' + e.message });
  }
  const user = db.upsertUser(username, remember ? encrypt(password) : null);
  saveCookies(user.id, cookies);
  const token = newToken();
  db.createSession(hashToken(token), user.id, SESSION_DAYS);
  setSessionCookie(req, res, token, SESSION_DAYS * 86400);
  refreshProjects(user.id);
  if (!user.pm_pulled_at) pmPull(user.id);
  res.json({ username: user.username, remember: Boolean(user.password_enc) });
}));

app.post('/api/auth/logout', (req, res) => {
  const token = readCookie(req, COOKIE);
  if (token) {
    const user = db.sessionUser(hashToken(token));
    db.deleteSession(hashToken(token));
    // Không ghi nhớ mật khẩu → xoá luôn phiên easyhrm của người này
    if (user && !user.password_enc) clearSession(user.id);
  }
  setSessionCookie(req, res, '', 0);
  res.json({ ok: true });
});

// Mọi /api phía dưới cần đăng nhập
app.use('/api', (req, res, next) => {
  const token = readCookie(req, COOKIE);
  const user = token && db.sessionUser(hashToken(token));
  if (!user) return res.status(401).json({ error: 'Chưa đăng nhập' });
  req.user = user;
  next();
});

app.get('/api/auth/me', (req, res) => res.json({ username: req.user.username, remember: Boolean(req.user.password_enc) }));

// ---------- Tasks ----------
const uid = req => req.user.id;
const idOf = req => Number(req.params.id);

app.get('/api/tasks', wrap((req, res) => res.json(db.listTasks(uid(req), req.query))));
app.get('/api/tasks/:id', wrap((req, res) => {
  const t = db.getTask(uid(req), idOf(req));
  t ? res.json(t) : res.status(404).json({ error: 'Không tìm thấy' });
}));
app.post('/api/tasks', wrap((req, res) => { const t = db.createTask(uid(req), req.body); enqueue(); res.status(201).json(t); }));
app.put('/api/tasks/:id', wrap((req, res) => {
  const t = db.updateTask(uid(req), idOf(req), req.body);
  if (!t) return res.status(404).json({ error: 'Không tìm thấy' });
  enqueue(); res.json(t);
}));
app.delete('/api/tasks/:id', wrap((req, res) => res.status(db.deleteTask(uid(req), idOf(req)) ? 204 : 404).end()));
app.post('/api/tasks/:id/notes', wrap((req, res) => {
  const t = db.addNote(uid(req), idOf(req), req.body.content);
  if (!t) return res.status(404).json({ error: 'Không tìm thấy' });
  enqueue(); res.status(201).json(t);
}));

app.post('/api/sync', (req, res) => { enqueue(); res.json({ ok: true }); });
app.get('/api/projects', (req, res) => res.json(db.userProjects(uid(req))));
app.post('/api/projects/refresh', (req, res) => { refreshProjects(uid(req)); res.json({ ok: true }); });
app.get('/api/status', (req, res) => res.json({
  running: syncState.running,
  lastRun: syncState.lastRun,
  lastError: syncState.errors[uid(req)] || null,
  reminderCron: process.env.REMINDER_CRON || '30 8,16 * * 1-5',
  publicUrl: publicUrl(),
}));

// Link public hiện tại do scripts/public-tunnel.ps1 ghi ra (đổi mỗi lần mở tunnel)
function publicUrl() {
  try {
    const u = readFileSync(join(db.dataDir, 'public-url.txt'), 'utf8').replace(/^﻿/, '').trim();
    return /^https:\/\/[a-z0-9-]+\.trycloudflare\.com$/.test(u) ? u : null;
  } catch { return null; }
}
app.get('/api/stats', wrap((req, res) => res.json(db.stats(uid(req)))));
app.post('/api/remind-now', (req, res) => res.json({ sent: notify(PORT, uid(req)) > 0 }));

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

app.listen(PORT, HOST, () => {
  console.log(`Helpdesk Notes: http://${HOST === '0.0.0.0' ? 'localhost' : HOST}:${PORT}`);
  startReminder(PORT);
  setTimeout(() => notify(PORT), 5000); // nhắc ngay khi khởi động nếu còn việc
  enqueue();
  // Dự án: đọc lại định kỳ; khi khởi động thì đọc nếu dữ liệu cũ hơn 30 phút
  const pullAll = () => db.listUsers().forEach(u => pmPull(u.id));
  if (cron.validate(PM_CRON)) cron.schedule(PM_CRON, pullAll);
  const stale = u => !u.pm_pulled_at || Date.now() - new Date(u.pm_pulled_at.replace(' ', 'T')).getTime() > 30 * 60_000;
  db.listUsers().filter(stale).forEach(u => pmPull(u.id));
  pmPush();
  console.log(`[pm] Lịch đọc dự án: ${PM_CRON}`);
  cron.schedule('* * * * *', () => { try { mt.remindUpcoming(PORT); } catch (e) { console.error('[meetings]', e.message); } });
});
