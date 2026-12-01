// Nhắc việc tồn đọng bằng thông báo Windows (trên máy chạy app): mặc định 8:15 và 17:15 hằng ngày.
// Nội dung lấy từ alerts.js (cùng nguồn với chuông trên giao diện).
import cron from 'node-cron';
import notifier from 'node-notifier';
import { desktopUser } from './db.js';
import { buildAlerts } from './alerts.js';
import { hasPush } from './push.js';

export const DEFAULT_REMINDER_CRON = '15 8,17 * * *';

export function buildReminder(userId) {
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
export function notify(port, userId) {
  const u = desktopUser();
  if (!u || (userId !== undefined && u.id !== userId)) return 0;
  if (hasPush(u.id)) return 0; // đã bật thông báo đẩy → server gửi qua đó (tránh báo trùng)
  const r = buildReminder(u.id);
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
