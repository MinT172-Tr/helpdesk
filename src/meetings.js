// Lịch họp: lưu trong app (không đồng bộ easyhrm), nhắc trước giờ họp bằng thông báo Windows.
// Thời gian lưu dạng giờ địa phương 'YYYY-MM-DDTHH:MM' (cùng múi giờ với máy chạy app).
import notifier from 'node-notifier';
import { db, getUser, desktopUser } from './db.js';
import { hasPush, sendToUser } from './push.js';

db.exec(`
CREATE TABLE IF NOT EXISTS meetings (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  customer TEXT,
  start_at TEXT NOT NULL,
  end_at TEXT,
  location TEXT,              -- phòng họp hoặc link Zoom/Meet/Teams
  participants TEXT,
  agenda TEXT,                -- nội dung chuẩn bị
  minutes TEXT,               -- biên bản / kết luận
  status TEXT NOT NULL DEFAULT 'scheduled',   -- scheduled | done | cancelled
  remind_before INTEGER NOT NULL DEFAULT 15,  -- phút; 0 = không nhắc
  reminded INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now','localtime')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);
CREATE INDEX IF NOT EXISTS ix_meetings_user_start ON meetings(user_id, start_at);
`);

const STATUSES = ['scheduled', 'done', 'cancelled'];
const DT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/;
const localNow = (offsetMin = 0) => {
  const d = new Date(Date.now() + offsetMin * 60_000);
  return `${d.toLocaleDateString('en-CA')}T${d.toTimeString().slice(0, 5)}`;
};
const str = (v, max) => { const s = String(v ?? '').trim().slice(0, max); return s || null; };

function clean(input, partial) {
  const m = {};
  if (input.title !== undefined) m.title = str(input.title, 300);
  if (input.customer !== undefined) m.customer = str(input.customer, 200);
  if (input.location !== undefined) m.location = str(input.location, 500);
  if (input.participants !== undefined) m.participants = str(input.participants, 1000);
  if (input.agenda !== undefined) m.agenda = str(input.agenda, 10000);
  if (input.minutes !== undefined) m.minutes = str(input.minutes, 20000);
  if (input.start_at !== undefined) {
    if (!DT.test(input.start_at || '')) throw new Error('Chọn ngày và giờ bắt đầu');
    m.start_at = input.start_at;
  }
  if (input.end_at !== undefined) m.end_at = DT.test(input.end_at || '') ? input.end_at : null;
  if (input.status !== undefined) {
    if (!STATUSES.includes(input.status)) throw new Error('Trạng thái không hợp lệ');
    m.status = input.status;
  }
  if (input.remind_before !== undefined) m.remind_before = Math.max(0, Math.min(1440, Number(input.remind_before) || 0));
  if (!partial && !m.title) throw new Error('Nhập tiêu đề cuộc họp');
  if (partial && m.title === null) throw new Error('Nhập tiêu đề cuộc họp');
  return m;
}

function checkRange(m, before) {
  const start = m.start_at ?? before?.start_at;
  const end = m.end_at !== undefined ? m.end_at : before?.end_at;
  if (end && start && end <= start) throw new Error('Giờ kết thúc phải sau giờ bắt đầu');
}

export function listMeetings(userId, { from, to } = {}) {
  let sql = 'SELECT * FROM meetings WHERE user_id = ?';
  const args = [userId];
  if (/^\d{4}-\d{2}-\d{2}$/.test(from || '')) { sql += ' AND start_at >= ?'; args.push(from + 'T00:00'); }
  if (/^\d{4}-\d{2}-\d{2}$/.test(to || '')) { sql += ' AND start_at <= ?'; args.push(to + 'T23:59'); }
  return db.prepare(sql + ' ORDER BY start_at, id').all(...args);
}

export const getMeeting = (userId, id) => db.prepare('SELECT * FROM meetings WHERE id = ? AND user_id = ?').get(id, userId);

export function createMeeting(userId, input) {
  const m = clean(input, false);
  if (!m.start_at) throw new Error('Chọn ngày và giờ bắt đầu');
  checkRange(m);
  m.user_id = userId;
  const cols = Object.keys(m);
  const r = db.prepare(`INSERT INTO meetings (${cols.join(',')}) VALUES (${cols.map(() => '?').join(',')})`).run(...cols.map(c => m[c]));
  return getMeeting(userId, Number(r.lastInsertRowid));
}

export function updateMeeting(userId, id, input) {
  const before = getMeeting(userId, id);
  if (!before) return null;
  const m = clean(input, true);
  checkRange(m, before);
  // Đổi giờ hoặc thời gian nhắc → nhắc lại
  if ((m.start_at && m.start_at !== before.start_at) || (m.remind_before !== undefined && m.remind_before !== before.remind_before)) m.reminded = 0;
  const cols = Object.keys(m);
  if (cols.length) {
    db.prepare(`UPDATE meetings SET ${cols.map(c => `${c} = ?`).join(', ')}, updated_at = datetime('now','localtime') WHERE id = ?`)
      .run(...cols.map(c => m[c]), id);
  }
  return getMeeting(userId, id);
}

export const deleteMeeting = (userId, id) => db.prepare('DELETE FROM meetings WHERE id = ? AND user_id = ?').run(id, userId).changes > 0;

/** Cuộc họp hôm nay chưa huỷ (cho lời chào + nhắc hằng ngày). */
export function todayMeetings(userId) {
  const d = new Date().toLocaleDateString('en-CA');
  return db.prepare("SELECT * FROM meetings WHERE user_id = ? AND status != 'cancelled' AND start_at BETWEEN ? AND ? ORDER BY start_at")
    .all(userId, d + 'T00:00', d + 'T23:59');
}

export function meetingSummary(userId) {
  const now = localNow();
  const today = todayMeetings(userId);
  const next = db.prepare("SELECT id, title, start_at, location FROM meetings WHERE user_id = ? AND status = 'scheduled' AND start_at >= ? ORDER BY start_at LIMIT 1").get(userId, now);
  const needMinutes = db.prepare("SELECT COUNT(*) n FROM meetings WHERE user_id = ? AND status = 'scheduled' AND COALESCE(end_at, start_at) < ? AND minutes IS NULL").get(userId, now).n;
  return { today: today.length, todayLeft: today.filter(m => m.start_at >= now && m.status === 'scheduled').length, next: next || null, needMinutes };
}

/** Chạy mỗi phút: nhắc cuộc họp sắp bắt đầu (trong khoảng remind_before phút). */
export function remindUpcoming(port) {
  // Ai đã bật thông báo đẩy → gửi tới mọi thiết bị của người đó (máy nào cũng nhận, không cần cài gì).
  // Chưa bật: chỉ tài khoản đang dùng app trên máy chạy server nhận thông báo Windows; người khác do trình duyệt đang mở nhắc.
  const owner = desktopUser();
  const now = localNow();
  const rows = db.prepare(`SELECT * FROM meetings WHERE status = 'scheduled' AND reminded = 0 AND remind_before > 0
    AND start_at >= ? AND start_at <= ?`).all(now, localNow(1440));
  for (const m of rows) {
    const minsLeft = Math.round((new Date(m.start_at) - Date.now()) / 60_000);
    if (minsLeft > m.remind_before) continue;
    const title = `Họp lúc ${m.start_at.slice(11)}${minsLeft > 0 ? ` (còn ${minsLeft} phút)` : ''}: ${m.title}`;
    if (hasPush(m.user_id)) {
      sendToUser(m.user_id, { title, body: [m.customer, m.location].filter(Boolean).join(' · ') || 'Mở Helpdesk Notes để xem',
        tag: `meet-${m.id}`, url: `/#open=${encodeURIComponent(`meetings:${m.id}`)}`, urgent: true, ttl: 1800 }).catch(() => {});
      db.prepare('UPDATE meetings SET reminded = 1 WHERE id = ?').run(m.id);
      continue;
    }
    if (!owner || m.user_id !== owner.id) continue;
    const user = getUser(m.user_id);
    notifier.notify({
      title: `Họp lúc ${m.start_at.slice(11)}${minsLeft > 0 ? ` (còn ${minsLeft} phút)` : ''}: ${m.title}`,
      message: [m.customer, m.location].filter(Boolean).join(' · ') || `Lịch của ${user?.username || ''}`,
      appID: 'Helpdesk Notes',
      open: /^https?:\/\//.test(m.location || '') ? m.location : `http://localhost:${port}`,
      sound: true,
      wait: false,
    });
    db.prepare('UPDATE meetings SET reminded = 1 WHERE id = ?').run(m.id);
  }
}
