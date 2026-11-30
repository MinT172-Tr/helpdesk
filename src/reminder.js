// Nhắc hẹn hằng ngày bằng thông báo Windows (trên máy chạy app) khi còn việc chưa xong.
import cron from 'node-cron';
import notifier from 'node-notifier';
import { openTasks, listUsers } from './db.js';
import { myTasks, listProjects } from './pmdb.js';
import { todayMeetings } from './meetings.js';

export function buildReminder(userId) {
  const tasks = openTasks(userId);
  // Task dự án của tôi chưa xong (bỏ dự án tạm dừng / đã xong)
  const pmTasks = myTasks(userId).filter(t => !t.paused && !/Hoàn thành|Tạm dừng|Đã hủy/.test(t.project_status || ''));
  const overduePhases = listProjects(userId).filter(p => p.mine && p.active).reduce((n, p) => n + p.overdue_phases, 0);
  const nowT = new Date().toTimeString().slice(0, 5);
  const meetings = todayMeetings(userId).filter(m => m.status === 'scheduled' && m.start_at.slice(11) >= nowT);
  if (!tasks.length && !pmTasks.length && !overduePhases && !meetings.length) return null;

  const today = new Date().toLocaleDateString('en-CA');
  const parts = [];
  if (meetings.length) parts.push(`${meetings.length} cuộc họp còn lại hôm nay`);
  if (tasks.length) {
    const overdue = tasks.filter(t => t.due_date && t.due_date < today).length;
    const dueToday = tasks.filter(t => t.due_date === today).length;
    parts.push(`${tasks.length} việc hỗ trợ${overdue ? ` (${overdue} quá hạn)` : ''}${dueToday ? ` (${dueToday} hạn hôm nay)` : ''}`);
  }
  if (pmTasks.length) {
    const blocked = pmTasks.filter(t => (t.pending_status || t.status) === 'Vướng mắc').length;
    parts.push(`${pmTasks.length} task dự án${blocked ? ` (${blocked} vướng mắc)` : ''}`);
  }
  if (overduePhases) parts.push(`${overduePhases} giai đoạn trễ hạn`);
  const lines = [
    ...meetings.slice(0, 2).map(m => `• ${m.start_at.slice(11)} họp: ${m.title}`),
    ...tasks.slice(0, 2).map(t => `• ${t.title}`),
    ...pmTasks.slice(0, 2).map(t => `• [${t.project_name}] ${t.title}`),
  ];
  return { title: parts.join(' · '), message: lines.join('\n') };
}

/** Gửi nhắc cho 1 người (userId) hoặc tất cả người dùng còn việc. Trả về số thông báo đã gửi. */
export function notify(port, userId) {
  const users = listUsers().filter(u => userId === undefined || u.id === userId);
  const multi = listUsers().length > 1;
  let sent = 0;
  for (const u of users) {
    const r = buildReminder(u.id);
    if (!r) continue;
    notifier.notify({
      title: multi ? `[${u.username}] ${r.title}` : r.title,
      message: r.message || 'Mở Helpdesk Notes để xem',
      appID: 'Helpdesk Notes',
      open: `http://localhost:${port}`,
      sound: true,
      wait: false,
    });
    sent++;
  }
  return sent;
}

export function startReminder(port) {
  const expr = process.env.REMINDER_CRON || '30 8,16 * * 1-5';
  if (!cron.validate(expr)) {
    console.warn(`[reminder] REMINDER_CRON không hợp lệ: ${expr}`);
    return;
  }
  cron.schedule(expr, () => notify(port));
  console.log(`[reminder] Lịch nhắc: ${expr}`);
}
