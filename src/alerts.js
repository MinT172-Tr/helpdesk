// Tổng hợp cảnh báo cho 1 người dùng: dùng chung cho chuông trên giao diện, số trên taskbar và lời nhắc 8:15 / 17:15.
// Mức: critical (quá hạn hoặc còn ≤ 3 ngày) · warning (còn ≤ 5 ngày, việc chưa xử lý) · info (lịch trong ngày)
import { db, getUser, lateTasks } from './db.js';

export const WARN_DAYS = 5;      // nhắc nhở
export const CRITICAL_DAYS = 3;  // cảnh báo quan trọng
// Ticket hỗ trợ đứng yên 1 trạng thái quá lâu (Yêu cầu mới / Đang xử lý; "Chờ phản hồi" đang chờ khách nên không tính)
export const STALE_WARN_MIN = Number(process.env.STALE_WARN_MIN) || 60;   // 1 giờ → nhắc nhở
export const STALE_CRIT_MIN = Number(process.env.STALE_CRIT_MIN) || 120;  // 2 giờ → quan trọng
const STATUS_LABEL = { todo: 'Yêu cầu mới', doing: 'Đang xử lý' };
const fmtDur = m => (m >= 60 ? `${Math.floor(m / 60)} giờ${m % 60 ? ` ${m % 60} phút` : ''}` : `${m} phút`);

const todayIso = () => new Date().toLocaleDateString('en-CA');
const daysUntil = iso => Math.round((new Date(iso + 'T00:00') - new Date(todayIso() + 'T00:00')) / 86400000);
const fmt = iso => iso.split('-').reverse().slice(0, 2).join('/');

function deadlineLevel(days) {
  if (days < 0) return { level: 'critical', label: `Quá hạn ${-days} ngày` };
  if (days === 0) return { level: 'critical', label: 'Hết hạn hôm nay' };
  if (days <= CRITICAL_DAYS) return { level: 'critical', label: `Còn ${days} ngày` };
  if (days <= WARN_DAYS) return { level: 'warning', label: `Còn ${days} ngày` };
  return null;
}

export function buildAlerts(userId) {
  const me = getUser(userId)?.display_name || null;
  const items = [];

  // 1) Việc hỗ trợ — phải xong trong ngày (hạn = hạn xử lý nếu có, không thì ngày tạo)
  const today = todayIso();
  const late = new Map(lateTasks(userId).map(t => [t.id, t]));
  const tasks = db.prepare("SELECT * FROM tasks WHERE user_id = ? AND status != 'done'").all(userId);
  for (const t of tasks) {
    const name = t.customer ? `${t.customer} – ${t.title}` : t.title;
    const ref = t.remote_ref ? ` · ${t.remote_ref}` : '';
    const target = { view: 'tasks', id: t.id };
    const l = late.get(t.id);
    // Chưa chuyển trạng thái sau 1–2 giờ (mỗi mốc thông báo 1 lần; đổi trạng thái thì đếm lại từ đầu)
    const since = t.status_changed_at || t.created_at;
    const mins = Math.floor((Date.now() - new Date(String(since).replace(' ', 'T'))) / 60000);
    const stale = !l && STATUS_LABEL[t.status] && mins >= STALE_WARN_MIN;
    if (stale) {
      const crit = mins >= STALE_CRIT_MIN;
      items.push({ key: `hd-stale-${t.id}-${since}-${crit ? 'crit' : 'warn'}`, level: crit ? 'critical' : 'warning', kind: 'helpdesk', title: name, stale: true,
        detail: `${fmtDur(mins)} chưa chuyển trạng thái (đang "${STATUS_LABEL[t.status]}")${ref}`, target, sort: -mins / 1000 });
    }
    if (l && !l.hasReason) {
      // Qua ngày mà chưa xong → phải bổ sung lý do (mỗi ngày tồn đọng 1 lần)
      items.push({ key: `hd-late-${t.id}-${today}`, level: 'critical', kind: 'helpdesk', title: name, needReason: true,
        detail: `Quá hạn ${l.daysLate} ngày — cần bổ sung lý do (hạn ${fmt(l.deadline)})${ref}`, target: { ...target, reason: true }, sort: -100 - l.daysLate });
    } else if (l) {
      items.push({ key: `hd-late-ok-${t.id}-${today}`, level: 'warning', kind: 'helpdesk', title: name,
        detail: `Tồn đọng ${l.daysLate} ngày · đã ghi lý do hôm nay${ref}`, target, sort: -l.daysLate });
    } else if (t.due_date && t.due_date > today) {
      const dl = deadlineLevel(daysUntil(t.due_date));
      if (dl) items.push({ key: `hd-due-${t.id}-${t.due_date}`, level: dl.level, kind: 'helpdesk', title: name,
        detail: `${dl.label} (hạn ${fmt(t.due_date)})${ref}`, target, sort: daysUntil(t.due_date) });
    } else if (stale) {
      // đã có cảnh báo "chưa chuyển trạng thái" ở trên, không nhắc trùng
    } else if (t.status === 'todo') {
      items.push({ key: `hd-todo-${t.id}-${today}`, level: 'warning', kind: 'helpdesk', title: name,
        detail: `Chưa xử lý — cần xong trong hôm nay${ref}`, target, sort: 50 });
    } else {
      items.push({ key: `hd-today-${t.id}-${today}`, level: 'info', kind: 'helpdesk', title: name,
        detail: `Cần xong trong hôm nay${ref}`, target, sort: 60 });
    }
  }

  // 2) Task dự án sắp hết hạn: hạn riêng (Gantt) hoặc ngày kết thúc giai đoạn.
  //    Phạm vi: task giao cho tôi, hoặc task trong dự án tôi phụ trách. Bỏ dự án đã xong / tạm dừng / huỷ.
  const pmRows = db.prepare(`
    SELECT t.id, t.code, t.title, t.assignee, COALESCE(t.pending_status, t.status) AS st, t.phase, t.customer_id,
           COALESCE(t.due_date, ph.date_to) AS deadline, t.due_date IS NOT NULL AS own_due,
           p.name AS project, p.owner, p.status AS pstatus, p.paused
    FROM pm_tasks t
    JOIN pm_projects p ON p.user_id = t.user_id AND p.customer_id = t.customer_id
    LEFT JOIN pm_phases ph ON ph.user_id = t.user_id AND ph.customer_id = t.customer_id AND ph.name = t.phase
    WHERE t.user_id = ? AND COALESCE(t.pending_status, t.status, '') != 'Hoàn thành'`).all(userId);
  for (const r of pmRows) {
    if (r.paused || /Hoàn thành|Tạm dừng|Đã hủy/.test(r.pstatus || '')) continue;
    if (!me || (r.assignee !== me && r.owner !== me)) continue;
    if (!r.deadline) continue;
    const days = daysUntil(r.deadline);
    const dl = deadlineLevel(days);
    if (!dl) continue;
    items.push({
      key: `pm-${r.id}-${r.deadline}`, level: dl.level, kind: 'project',
      title: `${r.code ? `#${r.code} ` : ''}${r.title}`,
      detail: `${dl.label} (${r.own_due ? 'hạn task' : 'hạn giai đoạn'} ${fmt(r.deadline)}) · ${r.project} › ${r.phase}${r.st === 'Vướng mắc' ? ' · đang vướng mắc' : ''}${r.assignee === me ? '' : ' · ' + (r.assignee || 'chưa gán')}`,
      target: { view: 'projects', id: r.customer_id }, sort: days,
    });
  }

  // 3) Cuộc họp còn lại trong hôm nay
  const now = new Date();
  const nowT = `${todayIso()}T${now.toTimeString().slice(0, 5)}`;
  const meetings = db.prepare("SELECT * FROM meetings WHERE user_id = ? AND status = 'scheduled' AND start_at >= ? AND start_at <= ? ORDER BY start_at")
    .all(userId, nowT, todayIso() + 'T23:59');
  for (const m of meetings) {
    const minsLeft = Math.round((new Date(m.start_at) - now) / 60000);
    const soon = m.remind_before > 0 && minsLeft <= m.remind_before; // sắp họp → "cần nhắc" để trình duyệt của người đó tự thông báo
    items.push({ key: `mt-${m.id}-${m.start_at}${soon ? '-soon' : ''}`, level: soon ? 'warning' : 'info', kind: 'meeting',
      title: `${m.start_at.slice(11)} · ${m.title}`,
      detail: `${soon ? `Sắp họp (còn ${Math.max(0, minsLeft)} phút)` : 'Cuộc họp hôm nay'}${[m.customer, m.location].filter(Boolean).map(s => ' · ' + s).join('')}`,
      target: { view: 'meetings', id: m.id }, sort: soon ? -50 : 0 });
  }

  const rank = { critical: 0, warning: 1, info: 2 };
  items.sort((a, b) => rank[a.level] - rank[b.level] || a.sort - b.sort);
  const count = lv => items.filter(i => i.level === lv).length;
  return { items, critical: count('critical'), warning: count('warning'), info: count('info'), generatedAt: new Date().toISOString() };
}
