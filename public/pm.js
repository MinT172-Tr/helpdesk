// Tab "Dự án" — dùng chung $, api, esc, showAlert từ app.js
const PM_STATUSES = ['Mới', 'Đang làm', 'Vướng mắc', 'Chờ soát', 'Hoàn thành'];
const PM_STATUS_CLS = { 'Mới': 's-new', 'Đang làm': 's-doing', 'Vướng mắc': 's-blocked', 'Chờ soát': 's-review', 'Hoàn thành': 's-done' };
const EASYHRM = 'https://hotro.easyhrm.vn';
let pmFilter = 'active';
let pmQuery = '';
let pmProjects = [];
let pmOpenId = null;
let pmPollTimer = null;

const stripIcon = s => (s || '').replace(/^[^\p{L}\p{N}]+/u, '').trim();
const projectTone = s => /Quá hạn|Nguy cơ/.test(s) ? 'bad' : /Tạm dừng|Đã hủy/.test(s) ? 'muted' : /Hoàn thành/.test(s) ? 'ok' : /Đang triển khai/.test(s) ? 'info' : 'muted';
const fmtD = d => (d ? d.split('-').reverse().join('/') : '');

function statusSelect(t, disabled) {
  const cur = t.pending_status || t.status;
  return `<select class="pm-status ${PM_STATUS_CLS[cur] || ''}" data-task="${t.id}" ${disabled || t.code == null ? 'disabled' : ''}>
    ${PM_STATUSES.map(s => `<option ${s === cur ? 'selected' : ''}>${s}</option>`).join('')}
  </select>`;
}

function syncMark(t) {
  if (t.sync_error) return `<span class="sdot error" title="${esc(t.sync_error)}"></span>`;
  if (t.code == null) return `<span class="pill warn" title="Đang tạo trên easyhrm">đang tạo…</span>`;
  if (t.pending_status) return `<span class="sdot pending" title="Đang cập nhật lên easyhrm"></span>`;
  return '';
}

async function loadPm() {
  const [s, projects, mine] = await Promise.all([api('/api/pm/summary'), api('/api/pm/projects'), api('/api/pm/my-tasks')]);
  pmProjects = projects;
  renderPmHead(s);
  renderPmMine(mine, s);
  renderPmList();
  if (pmOpenId && $('#pmDetail').open) openPmProject(pmOpenId, true);
  schedulePmPoll(s.running || mine.some(t => t.pending_status || t.code == null));
}
window.loadPm = loadPm;
window.openPmFromDashboard = cid => openPmProject(cid); // dashboard mở chi tiết dự án

function schedulePmPoll(active) {
  clearTimeout(pmPollTimer);
  if (active && view === 'projects') pmPollTimer = setTimeout(() => view === 'projects' && loadPm(), 4000);
}

function renderPmHead(s) {
  $('#pmPulled').innerHTML = s.running
    ? `Đang đọc dữ liệu từ easyhrm${s.progress ? ` (${s.progress} dự án)` : ''}…`
    : s.pulledAt ? `Cập nhật lúc ${esc(s.pulledAt.slice(11, 16))} ${esc(fmtD(s.pulledAt.slice(0, 10)))} · tự đọc lại mỗi 30 phút (7h–19h)${s.me ? ` · bạn là <b>${esc(s.me)}</b>` : ''}`
    : 'Chưa đọc dữ liệu — bấm Làm mới';
  if (s.error) $('#pmPulled').innerHTML += ` · <span class="err-text">Lỗi: ${esc(s.error)}</span>`;
  $('#pmRefresh').disabled = s.running;
  // Mỗi ô một tông theo ý nghĩa; ô cảnh báo bằng 0 chuyển sang tông "ổn" để đỏ/cam chỉ hiện khi thật sự cần chú ý
  const tile = ({ n, label, tone, note, extra = '' }) => `<div class="tile t-${tone}">
      <div class="tl"><i aria-hidden="true"></i>${label}</div>
      <div class="tn">${n}</div>
      <div class="tnote">${note}</div>${extra}
    </div>`;
  const warnTile = (n, label, tone, notes) => tile({ n, label, tone: n ? tone : 'ok', note: n ? notes[0] : notes[1] });
  $('#pmKpis').innerHTML =
    tile({ n: `${s.active}<small>/${s.total}</small>`, label: 'Dự án đang chạy', tone: 'accent', note: `${s.total - s.active} dự án đã xong / tạm dừng`,
      extra: `<span class="tbar" role="img" aria-label="${s.active} trên ${s.total} dự án đang chạy"><i style="width:${s.total ? (s.active / s.total) * 100 : 0}%"></i></span>` }) +
    warnTile(s.overdueProjects, 'Dự án quá hạn', 'danger', ['cần xem ngay', 'Không có — tốt']) +
    warnTile(s.overduePhases, 'Giai đoạn trễ hạn', 'warn', ['nên đôn đốc', 'Không có — tốt']) +
    warnTile(s.blocked, 'Task vướng mắc', 'danger', ['cần gỡ vướng', 'Không có — tốt']) +
    tile({ n: s.myOpen, label: 'Task của tôi chưa xong', tone: 'info', note: s.myOpen ? 'giao cho bạn, xem bên dưới' : 'Đã xong hết' });
}

function renderPmMine(tasks, s) {
  const box = $('#pmMine');
  if (!s.me) { box.innerHTML = '<div class="empty small-empty">Chưa xác định được tên của bạn trên easyhrm — bấm Làm mới.</div>'; return; }
  if (!tasks.length) { box.innerHTML = '<div class="empty small-empty">Không có task nào đang chờ bạn.</div>'; return; }
  box.innerHTML = `<table class="pm-table"><thead><tr><th>Dự án</th><th>Giai đoạn</th><th>Task</th><th>Trạng thái</th></tr></thead><tbody>
    ${tasks.map(t => `<tr>
      <td><a href="#" data-open="${t.customer_id}">${esc(t.project_name)}</a>${t.paused ? ' <span class="pill muted">tạm dừng</span>' : ''}</td>
      <td class="muted">${esc(t.phase)}</td>
      <td>${t.code ? `<span class="ref">#${t.code}</span>` : ''}${esc(t.title)}</td>
      <td class="nowrap">${statusSelect(t, t.paused)} ${syncMark(t)}</td>
    </tr>`).join('')}</tbody></table>`;
}

function renderPmList() {
  const q = pmQuery.toLowerCase();
  const list = pmProjects.filter(p => {
    if (q && !p.name.toLowerCase().includes(q) && !String(p.customer_id).includes(q)) return false;
    if (pmFilter === 'active') return p.active;
    if (pmFilter === 'mine') return p.mine;
    if (pmFilter === 'late') return p.overdue_phases > 0 || p.blocked > 0 || /Quá hạn|Nguy cơ/.test(p.status || '');
    return true;
  });
  $('#pmList').innerHTML = list.length ? list.map(p => {
    const pct = p.total ? Math.round((p.done / p.total) * 100) : 0;
    return `<div class="pm-row" data-open="${p.customer_id}">
      <div class="pm-main">
        <div class="t">${esc(p.name)} <span class="muted small">#${p.customer_id}</span></div>
        <div class="meta"><span>${esc(p.solution || '')}</span><span>Phụ trách: ${esc(p.owner || '—')}</span>${p.period ? `<span>${esc(p.period)}</span>` : ''}</div>
        ${p.status_note ? `<div class="meta note">“${esc(p.status_note)}”</div>` : ''}
      </div>
      <div class="pm-side">
        <span class="pill ${projectTone(p.status)}">${esc(stripIcon(p.status) || '—')}</span>
        <div class="progress" title="${p.done ?? 0}/${p.total ?? 0} task"><i style="width:${pct}%"></i></div>
        <div class="small muted">${p.done ?? 0}/${p.total ?? 0} task
          ${p.overdue_phases && p.active ? ` · <span class="err-text">${p.overdue_phases} gđ trễ</span>` : ''}
          ${p.blocked ? ` · <span class="err-text">${p.blocked} vướng</span>` : ''}
          ${p.my_open ? ` · <b>${p.my_open} của tôi</b>` : ''}</div>
      </div>
    </div>`;
  }).join('') : '<div class="empty">Không có dự án nào.</div>';
}

// ---------- Chi tiết dự án ----------
async function openPmProject(cid, silent) {
  pmOpenId = cid;
  const d = await api(`/api/pm/projects/${cid}`);
  const p = d.project;
  $('#pmdTitle').textContent = p.name;
  $('#pmdSub').textContent = `#${p.customer_id} · ${p.solution || ''} · Phụ trách: ${p.owner || '—'} · ${stripIcon(p.status)} · ${p.done ?? 0}/${p.total ?? 0} task`;
  $('#pmdLink').href = `${EASYHRM}/customer/${p.customer_id}/kanban`;
  const banner = $('#pmdBanner');
  banner.classList.toggle('hidden', !p.paused && d.phases.length > 0);
  banner.textContent = !d.phases.length ? 'Dự án chưa khởi tạo bảng quy trình trên easyhrm.'
    : p.paused ? `Dự án đang tạm dừng — chỉ xem được.${p.status_note ? ' Lý do: ' + p.status_note : ''}` : '';

  const people = [...new Set([d.me, ...d.assignees].filter(Boolean))];
  $('#pmdPhases').innerHTML = d.phases.map(ph => {
    const tasks = d.tasks.filter(t => t.phase === ph.name);
    const badges = ph.badges.map(b => `<span class="pill ${/Trễ|Quá/.test(b) && !/ĐÚNG/.test(b) ? 'bad' : /Hoàn thành/.test(b) ? 'ok' : 'muted'}">${esc(b)}</span>`).join(' ');
    return `<section class="phase ${ph.overdue ? 'late' : ''} ${ph.activated ? '' : 'inactive'}">
      <header>
        <div class="ph-name">${esc(ph.name)} <span class="muted small">(${tasks.length})</span></div>
        <div class="small muted">${ph.date_from ? `${fmtD(ph.date_from)} → ${fmtD(ph.date_to)}` : ph.activated ? '' : 'Chưa kích hoạt'} ${badges}</div>
      </header>
      <ul class="ph-tasks">
        ${tasks.map(t => `<li>
          <div class="tt">${t.code ? `<span class="ref">#${t.code}</span>` : ''}${esc(t.title)}
            ${t.note ? `<div class="muted small">${esc(t.note)}</div>` : ''}</div>
          <div class="tm">
            <span class="small ${t.assignee === d.me && d.me ? 'me' : 'muted'}">${esc(t.assignee || t.assign_to || 'Chưa gán')}</span>
            ${t.priority ? `<span class="pill ${t.priority === 'Khẩn cấp' || t.priority === 'Cao' ? 'bad' : 'muted'}">${esc(t.priority)}</span>` : ''}
            ${statusSelect(t, p.paused)} ${syncMark(t)}
            ${t.code == null && !t.remote_created ? `<button class="btn ghost small" data-cancel="${t.id}" title="Huỷ tạo" aria-label="Huỷ tạo">Huỷ</button>` : ''}
          </div>
        </li>`).join('') || '<li class="none">Chưa có task</li>'}
      </ul>
      ${p.paused ? '' : `<form class="ph-add" data-phase="${esc(ph.name)}">
        <input name="title" placeholder="+ Thêm task vào giai đoạn này…" maxlength="300" required>
        <select name="assign_to">
          <option value="${esc(d.me || '')}">${d.me ? 'Giao cho tôi' : 'Chưa gán'}</option>
          <option value="">Việc cá nhân / chưa gán</option>
          ${people.filter(n => n !== d.me).map(n => `<option>${esc(n)}</option>`).join('')}
        </select>
        <button class="btn primary small">Thêm</button>
      </form>`}
    </section>`;
  }).join('');
  if (!silent && !$('#pmDetail').open) $('#pmDetail').showModal();
}

// ---------- Sự kiện ----------
document.addEventListener('click', e => {
  const open = e.target.closest('[data-open]');
  if (open && (open.closest('#view-projects'))) { e.preventDefault(); openPmProject(Number(open.dataset.open)); }
});
document.addEventListener('change', async e => {
  const sel = e.target.closest('select.pm-status');
  if (!sel) return;
  try {
    await api(`/api/pm/tasks/${sel.dataset.task}`, { method: 'PUT', body: { status: sel.value } });
    showAlert('');
  } catch (err) { showAlert(err.message); }
  loadPm();
});
$('#pmdPhases').addEventListener('submit', async e => {
  const f = e.target.closest('form.ph-add');
  if (!f) return;
  e.preventDefault();
  try {
    await api(`/api/pm/projects/${pmOpenId}/tasks`, { method: 'POST', body: { phase: f.dataset.phase, title: f.title.value, assign_to: f.assign_to.value } });
    loadPm();
  } catch (err) { alert(err.message); }
});
$('#pmdPhases').addEventListener('click', async e => {
  const b = e.target.closest('[data-cancel]');
  if (!b) return;
  await api(`/api/pm/tasks/${b.dataset.cancel}`, { method: 'DELETE' }).catch(err => alert('Không huỷ được: task đã được gửi lên easyhrm'));
  loadPm();
});
$('#pmdClose').addEventListener('click', () => { pmOpenId = null; $('#pmDetail').close(); });
$('#pmFilters').addEventListener('click', e => {
  const b = e.target.closest('.chip');
  if (!b) return;
  document.querySelectorAll('#pmFilters .chip').forEach(c => c.classList.toggle('active', c === b));
  pmFilter = b.dataset.f;
  renderPmList();
});
$('#pmSearch').addEventListener('input', e => { pmQuery = e.target.value.trim(); renderPmList(); });
$('#pmRefresh').addEventListener('click', async () => { await api('/api/pm/refresh', { method: 'POST' }); setTimeout(loadPm, 500); });
