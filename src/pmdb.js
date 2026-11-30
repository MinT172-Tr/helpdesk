// Dữ liệu Quản trị dự án (bản sao đọc từ easyhrm + thao tác chờ đẩy lên).
import { db, getUser } from './db.js';

export const PM_STATUSES = ['Mới', 'Đang làm', 'Vướng mắc', 'Chờ soát', 'Hoàn thành'];

// Hạn riêng của task (đặt ở "Kế hoạch (Gantt)"); không có thì dùng ngày kết thúc giai đoạn
if (!db.prepare('PRAGMA table_info(pm_tasks)').all().some(c => c.name === 'due_date')) {
  db.exec('ALTER TABLE pm_tasks ADD COLUMN due_date TEXT');
}

/** bars: [{ name, from, to }] đọc từ tab Gantt (ngày dạng YYYY-MM-DD). Tên trùng task → hạn riêng của task. */
export function saveTaskSchedule(userId, customerId, bars) {
  db.prepare('UPDATE pm_tasks SET due_date = NULL WHERE user_id = ? AND customer_id = ?').run(userId, customerId);
  const upd = db.prepare('UPDATE pm_tasks SET due_date = ? WHERE user_id = ? AND customer_id = ? AND title = ?');
  for (const b of bars) if (b.to) upd.run(b.to, userId, customerId, b.name);
}
const INACTIVE_PROJECT = /Hoàn thành|Tạm dừng|Đã hủy/;
const isOverdueBadge = b => /Trễ hạn|Quá hạn/i.test(b) && !/ĐÚNG HẠN/i.test(b);

const parseJson = s => { try { return JSON.parse(s || '[]'); } catch { return []; } };
const withBadges = p => ({ ...p, badges: parseJson(p.badges), overdue: parseJson(p.badges).some(isOverdueBadge) });

// ---------- Ghi khi đọc về ----------
export function saveProjectList(userId, projects) {
  const now = new Date().toLocaleString('sv-SE');
  const ids = projects.map(p => p.customer_id);
  db.exec('BEGIN');
  try {
    const up = db.prepare(`INSERT INTO pm_projects (user_id, customer_id, name, solution, owner, status, status_note, done, total, period, pulled_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(user_id, customer_id) DO UPDATE SET name=excluded.name, solution=excluded.solution, owner=excluded.owner, status=excluded.status,
        status_note=excluded.status_note, done=excluded.done, total=excluded.total, period=excluded.period, pulled_at=excluded.pulled_at`);
    for (const p of projects) up.run(userId, p.customer_id, p.name, p.solution, p.owner, p.status, p.status_note, p.done, p.total, p.period, now);
    if (ids.length) {
      const ph = ids.map(() => '?').join(',');
      for (const t of ['pm_projects', 'pm_phases', 'pm_tasks']) {
        db.prepare(`DELETE FROM ${t} WHERE user_id = ? AND customer_id NOT IN (${ph})`).run(userId, ...ids);
      }
    }
    db.exec('COMMIT');
  } catch (e) { db.exec('ROLLBACK'); throw e; }
}

export function saveBoard(userId, customerId, board) {
  db.exec('BEGIN');
  try {
    db.prepare('UPDATE pm_projects SET paused = ? WHERE user_id = ? AND customer_id = ?').run(board.paused ? 1 : 0, userId, customerId);
    db.prepare('DELETE FROM pm_phases WHERE user_id = ? AND customer_id = ?').run(userId, customerId);
    const insPhase = db.prepare('INSERT INTO pm_phases (user_id, customer_id, pos, name, date_from, date_to, badges, activated, task_count) VALUES (?,?,?,?,?,?,?,?,?)');
    const seen = [];
    const upTask = db.prepare(`INSERT INTO pm_tasks (user_id, customer_id, code, phase, title, assignee, status, priority, note, time_label)
      VALUES (?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(user_id, customer_id, code) DO UPDATE SET phase=excluded.phase, title=excluded.title, assignee=excluded.assignee,
        status=excluded.status, priority=excluded.priority, note=excluded.note, time_label=excluded.time_label`);
    // Task đã bấm "Tạo thẻ" nhưng chưa ghi được mã → khớp theo tên + giai đoạn
    const orphans = db.prepare('SELECT id, phase, title FROM pm_tasks WHERE user_id = ? AND customer_id = ? AND code IS NULL AND remote_created = 1').all(userId, customerId);
    const known = new Set(db.prepare('SELECT code FROM pm_tasks WHERE user_id = ? AND customer_id = ? AND code IS NOT NULL').all(userId, customerId).map(r => r.code));
    for (const o of orphans) {
      const match = board.phases.find(p => p.name === o.phase)?.tasks.filter(t => t.title === o.title && !known.has(t.code)).sort((a, b) => b.code - a.code)[0];
      if (match) { db.prepare('UPDATE pm_tasks SET code = ?, sync_error = NULL WHERE id = ?').run(match.code, o.id); known.add(match.code); }
    }
    board.phases.forEach((p, i) => {
      insPhase.run(userId, customerId, i, p.name, p.date_from, p.date_to, JSON.stringify(p.badges), p.activated ? 1 : 0, p.tasks.length);
      for (const t of p.tasks) {
        upTask.run(userId, customerId, t.code, p.name, t.title, t.assignee, t.status, t.priority, t.note, t.time_label);
        seen.push(t.code);
      }
    });
    // Task đã bị xoá trên easyhrm (giữ lại task đang chờ tạo: code NULL)
    const ph = seen.map(() => '?').join(',');
    db.prepare(`DELETE FROM pm_tasks WHERE user_id = ? AND customer_id = ? AND code IS NOT NULL ${seen.length ? `AND code NOT IN (${ph})` : ''}`)
      .run(userId, customerId, ...seen);
    // Trạng thái chờ đẩy đã khớp với easyhrm → xoá
    db.prepare('UPDATE pm_tasks SET pending_status = NULL WHERE user_id = ? AND customer_id = ? AND pending_status = status').run(userId, customerId);
    db.exec('COMMIT');
  } catch (e) { db.exec('ROLLBACK'); throw e; }
}

export function setPulled(userId, error) {
  db.prepare(`UPDATE users SET pm_error = ?${error ? '' : ", pm_pulled_at = datetime('now','localtime')"} WHERE id = ?`).run(error || null, userId);
}
export const setDisplayName = (userId, name) => db.prepare('UPDATE users SET display_name = ? WHERE id = ?').run(name, userId);

// ---------- Đọc cho giao diện ----------
export function listProjects(userId) {
  const me = getUser(userId)?.display_name;
  const projects = db.prepare('SELECT * FROM pm_projects WHERE user_id = ? ORDER BY customer_id DESC').all(userId);
  const phases = db.prepare('SELECT customer_id, badges FROM pm_phases WHERE user_id = ?').all(userId);
  const tasks = db.prepare('SELECT customer_id, assignee, status, pending_status FROM pm_tasks WHERE user_id = ?').all(userId);
  return projects.map(p => {
    const pt = tasks.filter(t => t.customer_id === p.customer_id);
    return {
      ...p,
      mine: !!me && p.owner === me,
      active: !INACTIVE_PROJECT.test(p.status || ''),
      overdue_phases: phases.filter(x => x.customer_id === p.customer_id && parseJson(x.badges).some(isOverdueBadge)).length,
      blocked: pt.filter(t => (t.pending_status || t.status) === 'Vướng mắc').length,
      my_open: pt.filter(t => me && t.assignee === me && (t.pending_status || t.status) !== 'Hoàn thành').length,
    };
  });
}

export function getProject(userId, customerId) {
  const project = db.prepare('SELECT * FROM pm_projects WHERE user_id = ? AND customer_id = ?').get(userId, customerId);
  if (!project) return null;
  const phases = db.prepare('SELECT * FROM pm_phases WHERE user_id = ? AND customer_id = ? ORDER BY pos').all(userId, customerId).map(withBadges);
  const tasks = db.prepare('SELECT * FROM pm_tasks WHERE user_id = ? AND customer_id = ? ORDER BY code IS NULL, code').all(userId, customerId);
  const assignees = [...new Set(tasks.map(t => t.assignee).filter(Boolean))].sort();
  return { project, phases, tasks, assignees, me: getUser(userId)?.display_name || null };
}

export function myTasks(userId) {
  const me = getUser(userId)?.display_name;
  if (!me) return [];
  return db.prepare(`SELECT t.*, p.name AS project_name, p.status AS project_status, p.paused
    FROM pm_tasks t JOIN pm_projects p ON p.user_id = t.user_id AND p.customer_id = t.customer_id
    WHERE t.user_id = ? AND (t.assignee = ? OR (t.code IS NULL AND t.assign_to = ?)) AND COALESCE(t.pending_status, t.status, '') != 'Hoàn thành'
    ORDER BY CASE COALESCE(t.pending_status, t.status) WHEN 'Vướng mắc' THEN 0 WHEN 'Đang làm' THEN 1 WHEN 'Chờ soát' THEN 2 ELSE 3 END, p.name, t.code`)
    .all(userId, me, me);
}

export function summary(userId) {
  const projects = listProjects(userId);
  const u = getUser(userId);
  const byStatus = {};
  for (const p of projects) {
    const s = (p.status || 'Không rõ').replace(/^[^\p{L}]+/u, '');
    byStatus[s] = (byStatus[s] || 0) + 1;
  }
  return {
    total: projects.length,
    mine: projects.filter(p => p.mine).length,
    active: projects.filter(p => p.active).length,
    overdueProjects: projects.filter(p => /Quá hạn|Nguy cơ/.test(p.status || '')).length,
    overduePhases: projects.reduce((n, p) => n + (p.active ? p.overdue_phases : 0), 0),
    blocked: projects.reduce((n, p) => n + p.blocked, 0),
    myOpen: myTasks(userId).length,
    byStatus,
    pulledAt: u?.pm_pulled_at || null,
    error: u?.pm_error || null,
    me: u?.display_name || null,
  };
}

// ---------- Thao tác từ giao diện ----------
export function getTask(userId, id) {
  return db.prepare('SELECT * FROM pm_tasks WHERE id = ? AND user_id = ?').get(id, userId);
}

export function requestStatus(userId, id, status) {
  if (!PM_STATUSES.includes(status)) throw new Error('Trạng thái không hợp lệ');
  const t = getTask(userId, id);
  if (!t) return null;
  const p = db.prepare('SELECT paused FROM pm_projects WHERE user_id = ? AND customer_id = ?').get(userId, t.customer_id);
  if (p?.paused) throw new Error('Dự án đang tạm dừng — easyhrm không cho sửa');
  db.prepare('UPDATE pm_tasks SET pending_status = ?, sync_error = NULL WHERE id = ?').run(status === t.status ? null : status, id);
  return getTask(userId, id);
}

export function requestCreate(userId, customerId, { phase, title, assign_to, status }) {
  const name = String(title || '').trim().slice(0, 300);
  if (!name) throw new Error('Nhập tên task');
  if (status && !PM_STATUSES.includes(status)) throw new Error('Trạng thái không hợp lệ');
  const ph = db.prepare('SELECT name FROM pm_phases WHERE user_id = ? AND customer_id = ? AND name = ?').get(userId, customerId, phase);
  if (!ph) throw new Error('Giai đoạn không tồn tại — bấm Làm mới rồi thử lại');
  const p = db.prepare('SELECT paused FROM pm_projects WHERE user_id = ? AND customer_id = ?').get(userId, customerId);
  if (p?.paused) throw new Error('Dự án đang tạm dừng — easyhrm không cho sửa');
  // Task mới trên easyhrm luôn bắt đầu ở "Mới"; trạng thái khác được đẩy ngay sau khi tạo
  const r = db.prepare("INSERT INTO pm_tasks (user_id, customer_id, code, phase, title, status, pending_status, assign_to) VALUES (?,?,NULL,?,?,'Mới',?,?)")
    .run(userId, customerId, phase, name, status && status !== 'Mới' ? status : null, assign_to ? String(assign_to).slice(0, 100) : null);
  return getTask(userId, Number(r.lastInsertRowid));
}

export function cancelCreate(userId, id) {
  return db.prepare('DELETE FROM pm_tasks WHERE id = ? AND user_id = ? AND code IS NULL AND remote_created = 0').run(id, userId).changes > 0;
}

export function pendingPushes() {
  return db.prepare('SELECT * FROM pm_tasks WHERE (pending_status IS NOT NULL OR code IS NULL) AND sync_error IS NULL ORDER BY id').all();
}
export function retryErrors(userId) {
  db.prepare('UPDATE pm_tasks SET sync_error = NULL WHERE user_id = ? AND sync_error IS NOT NULL').run(userId);
}
export const setTaskFields = (id, f) => {
  const cols = Object.keys(f);
  db.prepare(`UPDATE pm_tasks SET ${cols.map(c => `${c} = ?`).join(', ')} WHERE id = ?`).run(...cols.map(c => f[c]), id);
};
