// Nhắc việc theo lịch (mặc định 8:15 và 17:15, thứ 2 – thứ 7) — LUÔN gửi, kể cả khi không có gì gấp:
//  - Đầu ngày (trước 12h): việc hỗ trợ đang mở, task dự án đang làm, lịch họp hôm nay.
//  - Cuối ngày: hôm nay đã xong bao nhiêu, còn lại bao nhiêu, ngày mai cần làm tiếp việc gì.
// Gửi qua thông báo đẩy (máy nào cũng nhận) hoặc thông báo Windows trên máy chạy server.
import cron from 'node-cron';
import notifier from 'node-notifier';
import { db, desktopUser, stats, openTasks } from './db.js';
import { buildAlerts } from './alerts.js';
import { hasPush } from './push.js';
import { myTaskStats } from './pmdb.js';

export const DEFAULT_REMINDER_CRON = '15 8,17 * * 1-6';

const PRIO_RANK = { urgent: 0, high: 1, normal: 2, low: 3 };
const short = (s, n = 42) => { s = String(s || '').replace(/\s+/g, ' ').trim(); return s.length > n ? s.slice(0, n - 1) + '…' : s; };
const ymd = d => d.toLocaleDateString('en-CA');
const meetingsOn = (userId, day) => db.prepare(`SELECT title, start_at FROM meetings WHERE user_id = ? AND status != 'cancelled'
  AND start_at BETWEEN ? AND ? ORDER BY start_at`).all(userId, `${day}T00:00`, `${day}T23:59`);
const countParts = parts => parts.filter(([n]) => n).map(([n, l]) => `${n} ${l}`).join(', ');

/** kind: 'morning' | 'evening' (mặc định theo giờ hiện tại). Luôn trả về nội dung. */
export function buildReminder(userId, kind = new Date().getHours() < 12 ? 'morning' : 'evening') {
  const s = stats(userId);
  const p = myTaskStats(userId);
  const today = ymd(new Date());
  const tmr = new Date(); tmr.setDate(tmr.getDate() + 1);
  const tomorrow = ymd(tmr);
  const pmDoing = p.byStatus['Đang làm'] || 0;
  const lines = [];

  if (kind === 'morning') {
    const meets = meetingsOn(userId, today);
    const urgent = countParts([[s.overdue, 'yêu cầu quá hạn'], [s.dueToday, 'yêu cầu đến hạn hôm nay'], [p.overdue.length, 'task dự án quá hạn'], [p.byStatus['Vướng mắc'] || 0, 'task vướng mắc']]);
    if (urgent) lines.push(`‼ Cần xử lý: ${urgent}`);
    lines.push(s.open
      ? `Hỗ trợ đang mở: ${s.open} (${countParts([[s.byStatus.doing, 'đang làm'], [s.byStatus.waiting, 'chờ phản hồi'], [s.byStatus.todo, 'cần làm']])})`
      : 'Hỗ trợ: không có yêu cầu nào đang mở');
    if (p.me) lines.push(`Task dự án: ${pmDoing} đang làm${countParts([[p.byStatus['Chờ soát'] || 0, 'chờ soát'], [p.byStatus['Mới'] || 0, 'mới']]) ? ' · ' + countParts([[p.byStatus['Chờ soát'] || 0, 'chờ soát'], [p.byStatus['Mới'] || 0, 'mới']]) : ''}`);
    lines.push(meets.length
      ? `Họp hôm nay: ${meets.slice(0, 3).map(m => `${m.start_at.slice(11, 16)} ${short(m.title, 30)}`).join(' · ')}${meets.length > 3 ? ` (+${meets.length - 3})` : ''}`
      : 'Hôm nay không có lịch họp');
    return {
      kind,
      title: `Đầu ngày: ${s.open} việc hỗ trợ · ${pmDoing} task đang làm · ${meets.length} cuộc họp`,
      message: lines.join('\n'),
      url: '/#open=dashboard',
    };
  }

  // Cuối ngày
  const hdDone = s.days[s.days.length - 1]?.done || 0;
  const pmDone = p.doneToday || 0;
  lines.push(`Đã xong hôm nay: ${hdDone} yêu cầu hỗ trợ${p.me ? `, ${pmDone} task dự án` : ''}`);
  lines.push(`Còn lại: ${s.open} hỗ trợ đang mở${p.me ? `, ${p.open} task dự án` : ''}`);
  // Ngày mai làm tiếp: hạn trước, rồi việc đang dở, rồi việc ưu tiên cao
  const hd = openTasks(userId);
  const picks = [];
  const add = (label) => { if (label && !picks.includes(label) && picks.length < 3) picks.push(label); };
  hd.filter(t => t.due_date && t.due_date <= tomorrow).forEach(t => add(short(t.title)));
  [...p.overdue, ...p.dueSoon].filter(t => t.due_date <= tomorrow).forEach(t => add(short(t.title)));
  p.openList.filter(t => t.status === 'Vướng mắc').forEach(t => add(short(t.title)));
  hd.filter(t => t.status === 'doing').sort((a, b) => PRIO_RANK[a.priority] - PRIO_RANK[b.priority]).forEach(t => add(short(t.title)));
  p.openList.filter(t => t.status === 'Đang làm').forEach(t => add(short(t.title)));
  hd.filter(t => t.status === 'todo' && PRIO_RANK[t.priority] <= 1).forEach(t => add(short(t.title)));
  lines.push(picks.length ? `Ngày mai làm tiếp: ${picks.join('; ')}` : 'Ngày mai: chưa có việc nào cần làm tiếp');
  const meetsTmr = meetingsOn(userId, tomorrow);
  if (meetsTmr.length) lines.push(`Ngày mai có ${meetsTmr.length} cuộc họp, sớm nhất ${meetsTmr[0].start_at.slice(11, 16)}`);
  return {
    kind,
    title: `Cuối ngày: xong ${hdDone + pmDone} việc · còn ${s.open + (p.me ? p.open : 0)}`,
    message: lines.join('\n'),
    url: '/#open=dashboard',
  };
}

/** Chỉ cảnh báo tồn đọng (dùng khi khởi động server: có việc gấp thì nhắc ngay). Không có → null. */
export function buildAlertReminder(userId) {
  const a = buildAlerts(userId);
  if (!a.items.length) return null;
  const parts = [];
  if (a.critical) parts.push(`${a.critical} quan trọng`);
  if (a.warning) parts.push(`${a.warning} cần nhắc`);
  if (a.info) parts.push(`${a.info} cuộc họp hôm nay`);
  const icon = l => (l === 'critical' ? '‼' : l === 'warning' ? '•' : '◦');
  return {
    title: `Việc tồn đọng: ${parts.join(' · ')}`,
    message: a.items.slice(0, 4).map(i => `${icon(i.level)} ${i.title} — ${i.detail.split(' · ')[0]}`).join('\n'),
    alerts: a,
  };
}

/**
 * Thông báo Windows chỉ gửi cho tài khoản đang dùng app trên chính máy chạy server (desktopUser).
 * Người dùng ở máy khác (qua link public) nhận thông báo trong trình duyệt của họ (alerts.js phía giao diện).
 * userId: chỉ gửi nếu đúng là tài khoản đó. Trả về số thông báo đã gửi.
 */
export function notify(port, userId, { alertsOnly = false } = {}) {
  const u = desktopUser();
  if (!u || (userId !== undefined && u.id !== userId)) return 0;
  if (hasPush(u.id)) return 0; // đã bật thông báo đẩy → server gửi qua đó (tránh báo trùng)
  // alertsOnly: lúc khởi động server chỉ nhắc khi có việc gấp; theo lịch thì luôn gửi bản đầu/cuối ngày
  const r = alertsOnly ? buildAlertReminder(u.id) : buildReminder(u.id);
  if (!r) return 0;
  notifier.notify({
    title: r.title,
    message: r.message || 'Mở Helpdesk Notes để xem',
    appID: 'Helpdesk Notes',
    open: `http://localhost:${port}`,
    sound: true,
    wait: false,
  });
  return 1;
}

/**
 * Kiểm tra mỗi phút: ticket hỗ trợ vừa chạm mốc 1 giờ / 2 giờ chưa chuyển trạng thái → thông báo Windows ngay
 * (chỉ tài khoản đang dùng app trên máy chạy server; máy khác nhận qua chuông/thông báo trình duyệt).
 */
const staleSent = new Set();
let staleDay = '';
export function notifyStale(port) {
  const u = desktopUser();
  if (!u || hasPush(u.id)) return 0; // đã bật thông báo đẩy → pushAlerts gửi (tránh báo trùng)
  const day = new Date().toLocaleDateString('en-CA');
  if (day !== staleDay) { staleSent.clear(); staleDay = day; }
  const fresh = buildAlerts(u.id).items.filter(i => i.stale && !staleSent.has(`${u.id}:${i.key}`));
  if (!fresh.length) return 0;
  fresh.forEach(i => staleSent.add(`${u.id}:${i.key}`));
  const crit = fresh.some(i => i.level === 'critical');
  notifier.notify({
    title: fresh.length === 1
      ? `${crit ? '‼ ' : ''}Ticket chưa chuyển trạng thái: ${fresh[0].title}`
      : `${fresh.length} ticket chưa chuyển trạng thái`,
    message: fresh.length === 1 ? fresh[0].detail : fresh.slice(0, 4).map(i => `• ${i.title} — ${i.detail.split(' (')[0]}`).join('\n'),
    appID: 'Helpdesk Notes',
    open: `http://localhost:${port}`,
    sound: true,
    wait: false,
  });
  return fresh.length;
}

export function startReminder(port) {
  cron.schedule('* * * * *', () => { try { notifyStale(port); } catch (e) { console.error('[stale]', e.message); } });
  const expr = process.env.REMINDER_CRON || DEFAULT_REMINDER_CRON;
  if (!cron.validate(expr)) {
    console.warn(`[reminder] REMINDER_CRON không hợp lệ: ${expr}`);
    return;
  }
  cron.schedule(expr, () => notify(port));
  console.log(`[reminder] Lịch nhắc: ${expr}`);
}
