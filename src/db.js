import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
export const dataDir = join(root, 'data');
mkdirSync(join(dataDir, 'sessions'), { recursive: true });

export const db = new DatabaseSync(join(dataDir, 'tasks.db'));
db.exec(`
PRAGMA foreign_keys = ON;
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  username TEXT NOT NULL UNIQUE COLLATE NOCASE,   -- tài khoản hotro.easyhrm.vn
  password_enc TEXT,                              -- chỉ lưu khi chọn "Ghi nhớ"
  created_at TEXT NOT NULL DEFAULT (datetime('now','localtime')),
  last_login TEXT
);
CREATE TABLE IF NOT EXISTS app_sessions (
  token_hash TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS tasks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  customer TEXT,
  description TEXT,
  priority TEXT NOT NULL DEFAULT 'normal',      -- low | normal | high | urgent
  status TEXT NOT NULL DEFAULT 'todo',          -- todo | doing | waiting | done
  due_date TEXT,                                -- YYYY-MM-DD
  created_at TEXT NOT NULL DEFAULT (datetime('now','localtime')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now','localtime')),
  done_at TEXT,
  sync_status TEXT NOT NULL DEFAULT 'pending',  -- pending | syncing | synced | error
  sync_error TEXT,
  remote_ref TEXT,
  synced_at TEXT
);
CREATE TABLE IF NOT EXISTS task_notes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  content TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now','localtime')),
  synced INTEGER NOT NULL DEFAULT 0
);
`);
// Nâng cấp DB phiên bản cũ
function addColumn(table, name, def) {
  if (!db.prepare(`PRAGMA table_info(${table})`).all().some(c => c.name === name)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${def}`);
}
addColumn('tasks', 'user_id', 'INTEGER REFERENCES users(id) ON DELETE CASCADE');
addColumn('tasks', 'project', 'TEXT');                          // dự án trên easyhrm (khi tạo thẻ mới)
addColumn('tasks', 'remote_title', 'TEXT');                     // tiêu đề thẻ trên easyhrm (để tìm lại)
addColumn('tasks', 'remote_created', 'INTEGER NOT NULL DEFAULT 0'); // đã bấm Lưu tạo thẻ (chống tạo trùng)
addColumn('users', 'projects_json', 'TEXT');                    // danh sách dự án lấy từ easyhrm
addColumn('users', 'display_name', 'TEXT');                     // tên hiển thị trên easyhrm (vd. Nguyễn Ngọc Minh)
addColumn('users', 'pm_pulled_at', 'TEXT');
addColumn('users', 'pm_error', 'TEXT');
addColumn('users', 'hd_pulled_at', 'TEXT');                     // lần cuối đọc ngược kanban hỗ trợ
addColumn('users', 'hd_error', 'TEXT');
addColumn('tasks', 'origin', "TEXT NOT NULL DEFAULT 'app'");    // app | easyhrm (thêm tự động từ kanban)
addColumn('users', 'local_seen_at', 'TEXT');
addColumn('tasks', 'status_changed_at', 'TEXT');                // lần đổi trạng thái gần nhất (NULL = chưa đổi từ lúc tạo)                    // lần cuối dùng app trực tiếp trên máy chạy server
db.exec(`CREATE TABLE IF NOT EXISTS late_reasons (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  task_id INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  day TEXT NOT NULL,                 -- ngày việc bị tồn (YYYY-MM-DD)
  reason TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now','localtime')),
  UNIQUE (task_id, day)
)`); // lý do tồn đọng: việc hỗ trợ phải xong trong ngày, qua ngày phải ghi lý do
addColumn('late_reasons', 'synced', 'INTEGER NOT NULL DEFAULT 0'); // 1 = đã gửi vào tab "Thảo luận" của thẻ easyhrm
db.exec("UPDATE late_reasons SET synced = 1 WHERE synced = 0 AND day < date('now','localtime','-7 days')"); // lý do cũ trước khi có tính năng: không gửi bù
db.exec(`CREATE TABLE IF NOT EXISTS ignored_refs (
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  ref TEXT NOT NULL,
  PRIMARY KEY (user_id, ref)
)`); // thẻ người dùng đã xoá khỏi app → không tự thêm lại
db.exec('CREATE INDEX IF NOT EXISTS ix_tasks_user ON tasks(user_id, status)');

// ---------- Quản trị dự án (đọc từ /customer-kanban và /customer/{id}/kanban) ----------
db.exec(`
CREATE TABLE IF NOT EXISTS pm_projects (
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  customer_id INTEGER NOT NULL,
  name TEXT NOT NULL, solution TEXT, owner TEXT, status TEXT, status_note TEXT,
  done INTEGER, total INTEGER, period TEXT, paused INTEGER NOT NULL DEFAULT 0,
  pulled_at TEXT,
  PRIMARY KEY (user_id, customer_id)
);
CREATE TABLE IF NOT EXISTS pm_phases (
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  customer_id INTEGER NOT NULL,
  pos INTEGER NOT NULL,
  name TEXT NOT NULL, date_from TEXT, date_to TEXT, badges TEXT, activated INTEGER NOT NULL DEFAULT 1, task_count INTEGER,
  PRIMARY KEY (user_id, customer_id, pos)
);
CREATE TABLE IF NOT EXISTS pm_tasks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  customer_id INTEGER NOT NULL,
  code INTEGER,                         -- #1423; NULL = đang chờ tạo trên easyhrm
  phase TEXT NOT NULL,
  title TEXT NOT NULL,
  assignee TEXT, status TEXT, priority TEXT, note TEXT, time_label TEXT,
  pending_status TEXT,                  -- trạng thái chờ đẩy lên easyhrm
  assign_to TEXT,                       -- người được giao khi tạo mới
  remote_created INTEGER NOT NULL DEFAULT 0,
  sync_error TEXT,
  UNIQUE (user_id, customer_id, code)
);
`);

export const STATUSES = ['todo', 'doing', 'waiting', 'done'];
export const PRIORITIES = ['low', 'normal', 'high', 'urgent'];

// ---------- Users & sessions ----------
export function upsertUser(username, passwordEnc) {
  db.prepare(`INSERT INTO users (username, password_enc, last_login) VALUES (?, ?, datetime('now','localtime'))
    ON CONFLICT(username) DO UPDATE SET password_enc = excluded.password_enc, last_login = excluded.last_login`).run(username, passwordEnc);
  return db.prepare('SELECT * FROM users WHERE username = ?').get(username);
}
export const getUser = id => db.prepare('SELECT * FROM users WHERE id = ?').get(id);
export const listUsers = () => db.prepare('SELECT * FROM users').all();
export function setUserProjects(userId, projects) {
  db.prepare('UPDATE users SET projects_json = ? WHERE id = ?').run(JSON.stringify(projects), userId);
}
export function userProjects(userId) {
  const u = getUser(userId);
  const projects = u?.projects_json ? JSON.parse(u.projects_json) : [];
  const last = db.prepare("SELECT project FROM tasks WHERE user_id = ? AND project IS NOT NULL ORDER BY id DESC LIMIT 1").get(userId)?.project;
  return { projects, defaultProject: last && projects.includes(last) ? last : projects[0] || null };
}

export function createSession(tokenHash, userId, days) {
  db.prepare("DELETE FROM app_sessions WHERE expires_at < datetime('now','localtime')").run();
  db.prepare(`INSERT INTO app_sessions (token_hash, user_id, expires_at) VALUES (?, ?, datetime('now','localtime','+${Number(days)} days'))`).run(tokenHash, userId);
}
export function sessionUser(tokenHash) {
  return db.prepare(`SELECT u.* FROM app_sessions s JOIN users u ON u.id = s.user_id
    WHERE s.token_hash = ? AND s.expires_at > datetime('now','localtime')`).get(tokenHash);
}
export const deleteSession = tokenHash => db.prepare('DELETE FROM app_sessions WHERE token_hash = ?').run(tokenHash);

// ---------- Tasks (luôn lọc theo user) ----------
export function listTasks(userId, { status, q } = {}) {
  let sql = `SELECT tasks.*, (SELECT COUNT(*) FROM task_files f WHERE f.task_id = tasks.id) AS file_count,
    (status != 'done' AND COALESCE(due_date, substr(created_at, 1, 10)) < date('now','localtime')) AS is_late,
    EXISTS (SELECT 1 FROM late_reasons r WHERE r.task_id = tasks.id AND r.day = date('now','localtime')) AS late_reason_today,
    CAST((julianday('now','localtime') - julianday(COALESCE(status_changed_at, created_at))) * 1440 AS INTEGER) AS status_minutes
    FROM tasks WHERE user_id = ?`;
  const args = [userId];
  if (status && STATUSES.includes(status)) { sql += ' AND status = ?'; args.push(status); }
  if (q) { sql += ' AND (title LIKE ? OR customer LIKE ? OR description LIKE ?)'; args.push(`%${q}%`, `%${q}%`, `%${q}%`); }
  sql += " ORDER BY CASE status WHEN 'done' THEN 1 ELSE 0 END, CASE priority WHEN 'urgent' THEN 0 WHEN 'high' THEN 1 WHEN 'normal' THEN 2 ELSE 3 END, COALESCE(due_date,'9999'), id DESC";
  return db.prepare(sql).all(...args);
}

export function getTask(userId, id) {
  const task = db.prepare('SELECT * FROM tasks WHERE id = ? AND user_id = ?').get(id, userId);
  if (task) task.notes = db.prepare('SELECT * FROM task_notes WHERE task_id = ? ORDER BY id').all(id);
  return task;
}

function clean(input) {
  const t = {};
  if (input.title !== undefined) t.title = String(input.title).trim().slice(0, 300);
  if (input.customer !== undefined) t.customer = String(input.customer ?? '').trim().slice(0, 200) || null;
  if (input.description !== undefined) t.description = String(input.description ?? '').slice(0, 10000) || null;
  if (input.priority !== undefined && PRIORITIES.includes(input.priority)) t.priority = input.priority;
  if (input.status !== undefined && STATUSES.includes(input.status)) t.status = input.status;
  if (input.due_date !== undefined) t.due_date = /^\d{4}-\d{2}-\d{2}$/.test(input.due_date) ? input.due_date : null;
  if (input.project !== undefined) t.project = String(input.project ?? '').trim().slice(0, 200) || null;
  if (input.remote_ref !== undefined) {
    const ref = String(input.remote_ref ?? '').trim().toUpperCase();
    if (ref && !/^[A-Z][A-Z0-9]*-\d+$/.test(ref)) throw new Error('Mã thẻ không hợp lệ (vd. DACT-1645)');
    t.remote_ref = ref || null;
  }
  return t;
}

export function createTask(userId, input) {
  const t = clean(input);
  if (!t.title && t.remote_ref) t.title = t.remote_ref; // sẽ lấy tiêu đề thật từ easyhrm khi đồng bộ
  if (!t.title) throw new Error('Nhập công việc xử lý');
  // Thẻ mới: tiêu đề trên easyhrm = "Khách hàng - Công việc", nên bắt buộc có khách hàng
  if (!t.remote_ref && !t.customer) throw new Error('Nhập tên khách hàng');
  t.user_id = userId;
  const cols = Object.keys(t);
  const r = db.prepare(`INSERT INTO tasks (${cols.join(',')}) VALUES (${cols.map(() => '?').join(',')})`).run(...cols.map(c => t[c]));
  const id = Number(r.lastInsertRowid);
  if (t.status === 'done') db.prepare("UPDATE tasks SET done_at = datetime('now','localtime') WHERE id = ?").run(id);
  return getTask(userId, id);
}

export function updateTask(userId, id, input) {
  const before = getTask(userId, id);
  if (!before) return null;
  const t = clean(input);
  if (t.title === '') throw new Error('Thiếu tiêu đề công việc');
  // Đã gắn/tạo thẻ rồi thì không đổi được dự án; đổi mã thẻ = gắn sang thẻ khác
  if (before.remote_ref || before.remote_created) delete t.project;
  if (t.remote_ref !== undefined && t.remote_ref === before.remote_ref) delete t.remote_ref;
  if (t.remote_ref !== undefined) { t.remote_title = null; t.synced_at = null; }
  const cols = Object.keys(t);
  if (cols.length) {
    db.prepare(`UPDATE tasks SET ${cols.map(c => `${c} = ?`).join(', ')}, updated_at = datetime('now','localtime'), sync_status = 'pending' WHERE id = ?`)
      .run(...cols.map(c => t[c]), id);
  }
  if (t.status && t.status !== before.status) {
    db.prepare(`UPDATE tasks SET done_at = ${t.status === 'done' ? "datetime('now','localtime')" : 'NULL'}, status_changed_at = datetime('now','localtime') WHERE id = ?`).run(id);
  }
  return getTask(userId, id);
}

export function deleteTask(userId, id) {
  const t = getTask(userId, id);
  if (!t) return false;
  if (t.remote_ref) db.prepare('INSERT OR IGNORE INTO ignored_refs (user_id, ref) VALUES (?, ?)').run(userId, t.remote_ref);
  db.prepare('DELETE FROM task_notes WHERE task_id = ?').run(id);
  return db.prepare('DELETE FROM tasks WHERE id = ?').run(id).changes > 0;
}

export function addNote(userId, id, content) {
  const text = String(content ?? '').trim().slice(0, 5000);
  if (!text) throw new Error('Ghi chú trống');
  if (!getTask(userId, id)) return null;
  db.prepare('INSERT INTO task_notes (task_id, content) VALUES (?, ?)').run(id, text);
  db.prepare("UPDATE tasks SET updated_at = datetime('now','localtime'), sync_status = 'pending' WHERE id = ?").run(id);
  return getTask(userId, id);
}

// ---------- Việc phải xong trong ngày → qua ngày phải ghi lý do ----------
const isoToday = () => new Date().toLocaleDateString('en-CA');

/** Hạn của việc hỗ trợ: hạn xử lý nếu có, không thì chính ngày tạo việc. */
export const taskDeadline = t => t.due_date || String(t.created_at).slice(0, 10);

/** Việc đang tồn (quá hạn, chưa xong) và đã/chưa có lý do cho hôm nay. */
export function lateTasks(userId) {
  const today = isoToday();
  const reasons = new Set(db.prepare('SELECT task_id FROM late_reasons WHERE user_id = ? AND day = ?').all(userId, today).map(r => r.task_id));
  return db.prepare("SELECT * FROM tasks WHERE user_id = ? AND status != 'done'").all(userId)
    .filter(t => taskDeadline(t) < today)
    .map(t => ({ ...t, deadline: taskDeadline(t), daysLate: Math.round((new Date(today) - new Date(taskDeadline(t))) / 86400000), hasReason: reasons.has(t.id) }));
}

export function addLateReason(userId, taskId, reason) {
  const text = String(reason ?? '').trim().slice(0, 2000);
  if (text.length < 5) throw new Error('Ghi rõ lý do (ít nhất vài chữ)');
  const t = getTask(userId, taskId);
  if (!t) return null;
  const today = isoToday();
  db.prepare(`INSERT INTO late_reasons (user_id, task_id, day, reason) VALUES (?,?,?,?)
    ON CONFLICT(task_id, day) DO UPDATE SET reason = excluded.reason, synced = 0, created_at = datetime('now','localtime')`).run(userId, taskId, today, text);
  // Ghi vào nhật ký xử lý để dễ theo dõi
  db.prepare('INSERT INTO task_notes (task_id, content) VALUES (?, ?)').run(taskId, `Lý do tồn đọng ngày ${today.split('-').reverse().join('/')}: ${text}`);
  // Đẩy lý do lên tab "Thảo luận" của thẻ trên easyhrm ở lượt đồng bộ tới
  db.prepare("UPDATE tasks SET sync_status = 'pending' WHERE id = ?").run(taskId); // đang đồng bộ thì sync.js giữ 'pending' để chạy lại
  return getTask(userId, taskId);
}

/** Lý do chưa gửi lên easyhrm, kèm câu sẽ đăng vào tab Thảo luận. */
export const unsyncedReasons = taskId =>
  db.prepare('SELECT id, day, reason FROM late_reasons WHERE task_id = ? AND synced = 0 ORDER BY day').all(taskId)
    .map(r => ({ id: r.id, text: `Lý do chưa hoàn thành ngày ${r.day.split('-').reverse().join('/')}: ${r.reason}` }));
export const markReasonsSynced = ids => { for (const id of ids) db.prepare('UPDATE late_reasons SET synced = 1 WHERE id = ?').run(id); };

export const lateReasons = (userId, taskId) =>
  db.prepare('SELECT day, reason, created_at FROM late_reasons WHERE user_id = ? AND task_id = ? ORDER BY day DESC').all(userId, taskId);

// ---------- Tài khoản đang dùng app trên máy chạy server (nhận thông báo Windows) ----------
export const touchLocal = userId => db.prepare("UPDATE users SET local_seen_at = datetime('now','localtime') WHERE id = ?").run(userId);
export const clearLocal = userId => db.prepare('UPDATE users SET local_seen_at = NULL WHERE id = ?').run(userId);
/** Người dùng gần nhất dùng app trực tiếp trên máy này và còn phiên đăng nhập. */
export function desktopUser() {
  return db.prepare(`SELECT u.* FROM users u WHERE u.local_seen_at IS NOT NULL
    AND EXISTS (SELECT 1 FROM app_sessions s WHERE s.user_id = u.id AND s.expires_at > datetime('now','localtime'))
    ORDER BY u.local_seen_at DESC LIMIT 1`).get() || null;
}

// ---------- Đồng bộ ngược từ kanban hỗ trợ ----------
const STATUS_FROM_REMOTE = { 'Yêu cầu mới': 'todo', 'Đã tiếp nhận': 'doing', 'Hoàn thành': 'done', 'Đã đóng': 'done' };
const PRIORITY_FROM_REMOTE = { 'Thấp': 'low', 'Trung bình': 'normal', 'Cao': 'high', 'Khẩn cấp': 'urgent' };

/** "KHÁCH HÀNG - Công việc" → { customer, title } (theo quy ước tiêu đề của app). */
export function splitRemoteTitle(s) {
  const t = String(s || '').replace(/\s+/g, ' ').trim();
  const m = t.match(/^(.{2,120}?) - (.+)$/);
  return m ? { customer: m[1].trim(), title: m[2].trim() } : { customer: null, title: t };
}

/**
 * cards: [{ code, title, column, assignee, priority, description, project }]
 * - Việc đã gắn thẻ (và không có thay đổi chờ đẩy lên) → cập nhật trạng thái / cấp độ / tiêu đề theo easyhrm.
 * - Thẻ đang mở giao cho `me` mà app chưa có → thêm vào app.
 */
export function applyRemoteCards(userId, cards, me) {
  const now = new Date().toLocaleString('sv-SE');
  const linked = new Map(db.prepare('SELECT * FROM tasks WHERE user_id = ? AND remote_ref IS NOT NULL').all(userId).map(t => [t.remote_ref, t]));
  const ignored = new Set(db.prepare('SELECT ref FROM ignored_refs WHERE user_id = ?').all(userId).map(r => r.ref));
  const updated = [];
  const imported = [];
  db.exec('BEGIN');
  try {
    for (const c of cards) {
      const t = linked.get(c.code);
      if (t) {
        if (t.sync_status !== 'synced') continue; // app đang có thay đổi chưa đẩy → ưu tiên bản trong app
        const f = {};
        let status = STATUS_FROM_REMOTE[c.column];
        if (status === 'doing' && t.status === 'waiting') status = 'waiting'; // "Chờ phản hồi" cũng là "Đã tiếp nhận" trên easyhrm
        if (status && status !== t.status) { f.status = status; f.done_at = status === 'done' ? now : null; f.status_changed_at = now; }
        const prio = PRIORITY_FROM_REMOTE[c.priority];
        if (prio && prio !== t.priority) f.priority = prio;
        if (c.title && c.title !== String(t.remote_title || '').replace(/\s+/g, ' ').trim()) {
          f.remote_title = c.title;
          const parts = splitRemoteTitle(c.title);
          f.title = parts.title;
          if (parts.customer) f.customer = parts.customer;
        }
        if (Object.keys(f).length) {
          f.updated_at = now;
          const cols = Object.keys(f);
          db.prepare(`UPDATE tasks SET ${cols.map(k => `${k} = ?`).join(', ')} WHERE id = ?`).run(...cols.map(k => f[k]), t.id);
          updated.push(c.code);
        }
        continue;
      }
      const open = c.column === 'Yêu cầu mới' || c.column === 'Đã tiếp nhận';
      if (!me || c.assignee !== me || !open || ignored.has(c.code)) continue;
      const parts = splitRemoteTitle(c.title);
      db.prepare(`INSERT INTO tasks (user_id, title, customer, description, priority, status, remote_ref, remote_title, project,
          sync_status, synced_at, origin) VALUES (?,?,?,?,?,?,?,?,?, 'synced', ?, 'easyhrm')`)
        .run(userId, parts.title || c.code, parts.customer, c.description || null, PRIORITY_FROM_REMOTE[c.priority] || 'normal',
          STATUS_FROM_REMOTE[c.column], c.code, c.title, c.project || null, now);
      imported.push({ code: c.code, title: c.title });
    }
    db.prepare("UPDATE users SET hd_pulled_at = datetime('now','localtime'), hd_error = NULL WHERE id = ?").run(userId);
    db.exec('COMMIT');
  } catch (e) { db.exec('ROLLBACK'); throw e; }
  return { updated, imported };
}
/** Việc đang mở đã gắn thẻ easyhrm và không có thay đổi chờ đẩy (để đối chiếu với kanban). */
export const openLinkedTasks = userId => db.prepare(`SELECT id, remote_ref, remote_title, title, project, created_at FROM tasks
  WHERE user_id = ? AND status != 'done' AND remote_ref IS NOT NULL AND sync_status = 'synced'`).all(userId);
export const setPullError = (userId, msg) => db.prepare('UPDATE users SET hd_error = ? WHERE id = ?').run(msg, userId);

// ---------- Sync (nội bộ, không qua API) ----------
export function setSync(id, fields) {
  const cols = Object.keys(fields);
  db.prepare(`UPDATE tasks SET ${cols.map(c => `${c} = ?`).join(', ')} WHERE id = ?`).run(...cols.map(c => fields[c]), id);
}
export const markNotesSynced = id => db.prepare('UPDATE task_notes SET synced = 1 WHERE task_id = ?').run(id);
export function pendingSyncByUser() {
  const rows = db.prepare("SELECT id, user_id FROM tasks WHERE sync_status IN ('pending','error') AND user_id IS NOT NULL ORDER BY id").all();
  const map = new Map();
  for (const r of rows) map.set(r.user_id, [...(map.get(r.user_id) || []), r.id]);
  return map;
}

export const openTasks = userId => db.prepare("SELECT * FROM tasks WHERE user_id = ? AND status != 'done' ORDER BY COALESCE(due_date,'9999'), id").all(userId);

export function stats(userId) {
  const today = new Date().toLocaleDateString('en-CA');
  const one = (sql, ...a) => db.prepare(sql).get(userId, ...a).n;
  const byStatus = Object.fromEntries(STATUSES.map(s => [s, one('SELECT COUNT(*) n FROM tasks WHERE user_id = ? AND status = ?', s)]));
  const byPriority = Object.fromEntries(PRIORITIES.map(p => [p, one("SELECT COUNT(*) n FROM tasks WHERE user_id = ? AND status != 'done' AND priority = ?", p)]));
  const overdue = one("SELECT COUNT(*) n FROM tasks WHERE user_id = ? AND status != 'done' AND due_date < ?", today);
  const dueToday = one("SELECT COUNT(*) n FROM tasks WHERE user_id = ? AND status != 'done' AND due_date = ?", today);
  const syncErrors = one("SELECT COUNT(*) n FROM tasks WHERE user_id = ? AND sync_status = 'error'");
  const syncPending = one("SELECT COUNT(*) n FROM tasks WHERE user_id = ? AND sync_status IN ('pending','syncing')");
  const days = [];
  for (let i = 13; i >= 0; i--) {
    const d = new Date(); d.setDate(d.getDate() - i);
    const key = d.toLocaleDateString('en-CA');
    days.push({
      date: key,
      created: one('SELECT COUNT(*) n FROM tasks WHERE user_id = ? AND substr(created_at,1,10) = ?', key),
      done: one('SELECT COUNT(*) n FROM tasks WHERE user_id = ? AND substr(done_at,1,10) = ?', key),
    });
  }
  const topCustomers = db.prepare("SELECT customer, COUNT(*) n FROM tasks WHERE user_id = ? AND status != 'done' AND customer IS NOT NULL GROUP BY customer ORDER BY n DESC LIMIT 5").all(userId);
  // Theo tuần (thứ 2 → chủ nhật) cho dashboard cá nhân
  const monday = new Date(); monday.setHours(0, 0, 0, 0); monday.setDate(monday.getDate() - ((monday.getDay() + 6) % 7));
  const prevMonday = new Date(monday); prevMonday.setDate(prevMonday.getDate() - 7);
  const ymd = d => d.toLocaleDateString('en-CA');
  const doneThisWeek = one("SELECT COUNT(*) n FROM tasks WHERE user_id = ? AND status = 'done' AND done_at >= ?", ymd(monday));
  const doneLastWeek = one("SELECT COUNT(*) n FROM tasks WHERE user_id = ? AND status = 'done' AND done_at >= ? AND done_at < ?", ymd(prevMonday), ymd(monday));
  const createdThisWeek = one('SELECT COUNT(*) n FROM tasks WHERE user_id = ? AND created_at >= ?', ymd(monday));
  // Thời gian xử lý trung bình (giờ) của việc xong trong 30 ngày
  const avgResolveHours = db.prepare(`SELECT AVG((julianday(done_at) - julianday(created_at)) * 24) h FROM tasks
    WHERE user_id = ? AND status = 'done' AND done_at >= date('now','localtime','-30 days') AND done_at >= created_at`).get(userId).h;
  // Ticket đứng yên ở Yêu cầu mới / Đang xử lý quá ngưỡng nhắc (cùng ngưỡng với chuông cảnh báo)
  const stale = one(`SELECT COUNT(*) n FROM tasks WHERE user_id = ? AND status IN ('todo','doing')
    AND (julianday('now','localtime') - julianday(COALESCE(status_changed_at, created_at))) * 1440 >= ?`, Number(process.env.STALE_WARN_MIN) || 60);
  return {
    byStatus, byPriority, overdue, dueToday, syncErrors, syncPending, days, topCustomers,
    open: byStatus.todo + byStatus.doing + byStatus.waiting,
    week: { start: ymd(monday), doneThisWeek, doneLastWeek, createdThisWeek },
    avgResolveHours: avgResolveHours == null ? null : Math.round(avgResolveHours * 10) / 10,
    stale,
  };
}
