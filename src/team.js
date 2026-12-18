// Bảng đội nhóm cho quản lý (MANAGERS trong .env): số liệu từng người + gửi lời nhắc tới máy của họ.
// Dùng lại đúng các phép tính của bảng cá nhân (stats, lateTasks, myTaskStats, buildAlerts) để số liệu hai bên khớp nhau.
import { db, stats, lateTasks } from './db.js';
import { myTaskStats } from './pmdb.js';
import { buildAlerts } from './alerts.js';
import { deviceCount, sendToUser } from './push.js';

db.exec(`CREATE TABLE IF NOT EXISTS team_nudges (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  from_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  to_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  note TEXT,
  devices INTEGER NOT NULL DEFAULT 0,          -- số thiết bị nhận được
  created_at TEXT NOT NULL DEFAULT (datetime('now','localtime'))
)`);

// Lần cuối người dùng mở app (mọi request /api đã đăng nhập) — khác updated_at của việc, vốn đổi theo đồng bộ nền
if (!db.prepare('PRAGMA table_info(users)').all().some(c => c.name === 'last_seen')) db.exec('ALTER TABLE users ADD COLUMN last_seen TEXT');
const seenAt = new Map();
export function touchSeen(userId) {
  if (Date.now() - (seenAt.get(userId) || 0) < 5 * 60_000) return;
  seenAt.set(userId, Date.now());
  db.prepare("UPDATE users SET last_seen = datetime('now','localtime') WHERE id = ?").run(userId);
}

const MANAGERS = new Set(String(process.env.MANAGERS || '').split(',').map(s => s.trim().toLowerCase()).filter(Boolean));
export const isManager = user => !!user && MANAGERS.has(String(user.username).toLowerCase());
export const hasManagers = () => MANAGERS.size > 0;

const NUDGE_GAP_MIN = 5; // nhắc cùng 1 người tối đa 1 lần / 5 phút (tránh bấm nhầm liên tục)
const lastNudge = toId => db.prepare(`SELECT n.created_at, n.devices, u.display_name, u.username FROM team_nudges n
  JOIN users u ON u.id = n.from_id WHERE n.to_id = ? ORDER BY n.id DESC LIMIT 1`).get(toId) || null;

/** Số liệu trong khoảng ngày [from, to] (theo ngày tạo / ngày hoàn thành). */
function periodOf(u, { from, to }) {
  const one = (sql, ...a) => db.prepare(sql).get(u.id, ...a);
  const created = one('SELECT COUNT(*) n FROM tasks WHERE user_id = ? AND substr(created_at,1,10) BETWEEN ? AND ?', from, to).n;
  const d = one("SELECT COUNT(*) n, AVG((julianday(done_at) - julianday(created_at)) * 24) h FROM tasks WHERE user_id = ? AND status = 'done' AND substr(done_at,1,10) BETWEEN ? AND ? AND done_at >= created_at", from, to);
  const done = one("SELECT COUNT(*) n FROM tasks WHERE user_id = ? AND status = 'done' AND substr(done_at,1,10) BETWEEN ? AND ?", from, to).n;
  const pmDone = u.display_name ? db.prepare("SELECT COUNT(*) n FROM pm_tasks WHERE user_id = ? AND assignee = ? AND COALESCE(pending_status, status) = 'Hoàn thành' AND substr(done_at,1,10) BETWEEN ? AND ?").get(u.id, u.display_name, from, to).n : 0;
  return { created, done, pmDone, avgHours: d.h == null ? null : Math.round(d.h * 10) / 10 };
}

function member(u, range) {
  const s = stats(u.id);
  const late = lateTasks(u.id);
  const p = myTaskStats(u.id);
  const all = buildAlerts(u.id).items.filter(i => i.kind !== 'meeting' && i.level !== 'info');
  const items = all.slice(0, 12)
    .map(i => ({ level: i.level, kind: i.kind, title: i.title, detail: i.detail, needReason: !!i.needReason }));
  const nudge = lastNudge(u.id);
  const hd = {
    open: s.open, todo: s.byStatus.todo, doing: s.byStatus.doing, waiting: s.byStatus.waiting,
    late: late.length, noReason: late.filter(t => !t.hasReason).length,
    stale: all.filter(i => i.stale).length, // không tính việc đã tồn đọng (giống chuông cảnh báo)
    dueToday: s.dueToday, syncErrors: s.syncErrors,
    doneToday: s.days[s.days.length - 1]?.done || 0,
    doneThisWeek: s.week.doneThisWeek, doneLastWeek: s.week.doneLastWeek,
    avgResolveHours: s.avgResolveHours,
  };
  const pm = {
    open: p.open, doing: p.byStatus['Đang làm'] || 0, blocked: p.byStatus['Vướng mắc'] || 0, overdue: p.overdue.length, doneToday: p.doneToday,
    urgent: all.filter(i => i.kind === 'project' && i.level === 'critical').length, // quá hạn hoặc còn ≤ 3 ngày (hạn task / giai đoạn)
  };
  return {
    id: u.id, username: u.username, name: u.display_name || u.username,
    lastSeen: u.last_seen || u.last_login, devices: deviceCount(u.id),
    hd, pm, items,
    // Điểm cần chú ý: dùng để xếp người cần đôn đốc lên đầu
    attention: hd.noReason * 3 + hd.late * 2 + pm.blocked * 2 + hd.stale + pm.urgent,
    nudge: nudge && { at: nudge.created_at, by: nudge.display_name || nudge.username, devices: nudge.devices },
    period: range ? periodOf(u, range) : null,
  };
}

export function overview(users, range = null) {
  const members = users.map(u => member(u, range)).sort((a, b) => b.attention - a.attention || a.name.localeCompare(b.name, 'vi'));
  const sum = f => members.reduce((n, m) => n + f(m), 0);
  return {
    generatedAt: new Date().toISOString(),
    range,
    totals: {
      periodCreated: range ? sum(m => m.period.created) : 0,
      periodDone: range ? sum(m => m.period.done) : 0,
      periodPmDone: range ? sum(m => m.period.pmDone) : 0,
      people: members.length,
      open: sum(m => m.hd.open + m.pm.open),
      late: sum(m => m.hd.late),
      noReason: sum(m => m.hd.noReason),
      stale: sum(m => m.hd.stale),
      pmUrgent: sum(m => m.pm.urgent),
      pmBlocked: sum(m => m.pm.blocked),
      doneToday: sum(m => m.hd.doneToday + m.pm.doneToday),
      doneThisWeek: sum(m => m.hd.doneThisWeek),
      noDevice: members.filter(m => !m.devices).length,
    },
    members,
  };
}

/** Nội dung lời nhắc tự soạn từ tình trạng hiện tại của người nhận. */
function autoBody(m) {
  const parts = [
    [m.hd.noReason, 'việc tồn đọng chưa ghi lý do'],
    [m.hd.late - m.hd.noReason, 'việc tồn đọng khác'],
    [m.hd.stale, 'ticket đứng yên quá 1 giờ'],
    [m.pm.urgent, 'task dự án quá hạn / sắp đến hạn'],
    [m.pm.blocked, 'task đang vướng mắc'],
  ].filter(([n]) => n > 0).map(([n, t]) => `${n} ${t}`);
  const head = parts.length ? `Bạn đang có ${parts.join(', ')}.` : `Bạn đang có ${m.hd.open + m.pm.open} việc chưa xong.`;
  const top = m.items.slice(0, 3).map(i => `• ${i.title}`).join('\n');
  return `${head} Vui lòng cập nhật trạng thái hoặc hoàn thành trong hôm nay.${top ? '\n' + top : ''}`;
}

/**
 * Quản lý gửi lời nhắc tới mọi thiết bị đã bật thông báo của 1 người.
 * Trả về { devices } (0 = người đó chưa bật thông báo trên máy nào).
 */
export async function nudge(manager, target, note) {
  const text = String(note ?? '').trim().slice(0, 500);
  const last = db.prepare('SELECT created_at FROM team_nudges WHERE to_id = ? ORDER BY id DESC LIMIT 1').get(target.id);
  if (last && (Date.now() - new Date(last.created_at.replace(' ', 'T'))) / 60000 < NUDGE_GAP_MIN) {
    throw new Error(`Vừa nhắc ${target.display_name || target.username} lúc ${last.created_at.slice(11, 16)} — đợi ${NUDGE_GAP_MIN} phút rồi nhắc lại`);
  }
  const m = member(target);
  const from = manager.display_name || manager.username;
  const devices = await sendToUser(target.id, {
    title: `Nhắc việc từ ${from}`,
    body: text || autoBody(m),
    tag: `nudge-${Date.now()}`,
    url: '/',
    urgent: true,
    ttl: 12 * 3600,
  });
  db.prepare('INSERT INTO team_nudges (from_id, to_id, note, devices) VALUES (?,?,?,?)').run(manager.id, target.id, text || null, devices);
  return { devices };
}
