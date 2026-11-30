const $ = s => document.querySelector(s);
const STATUS = { todo: 'Cần làm', doing: 'Đang làm', waiting: 'Chờ phản hồi', done: 'Đã xong' };
const PRIO = { urgent: 'Khẩn cấp', high: 'Cao', normal: 'Trung bình', low: 'Thấp' };
const SYNC = { synced: 'Đã đồng bộ', pending: 'Chờ đồng bộ', syncing: 'Đang đồng bộ…', error: 'Lỗi đồng bộ' };
const today = () => new Date().toLocaleDateString('en-CA');
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmtDate = d => d ? d.split('-').reverse().join('/') : '';

let filter = '';
let search = '';
let current = null;

async function api(path, opts = {}) {
  const res = await fetch(path, { headers: { 'Content-Type': 'application/json' }, ...opts, body: opts.body ? JSON.stringify(opts.body) : undefined });
  if (res.status === 204) return null;
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 && !path.startsWith('/api/auth/login')) { showLogin(); throw new Error(data.error || 'Chưa đăng nhập'); }
  if (!res.ok) throw new Error(data.error || res.statusText);
  return data;
}

// Ticket đứng yên 1 trạng thái ≥ 1 giờ (Yêu cầu mới / Đang xử lý) → nhắc chuyển trạng thái
function staleBadge(t) {
  const m = t.status_minutes;
  if (!['todo', 'doing'].includes(t.status) || !(m >= 60)) return '';
  const h = Math.floor(m / 60);
  return `<span class="pill-late ${m >= 120 ? 'need' : 'ok'}" title="Chưa chuyển trạng thái từ ${h} giờ ${m % 60} phút trước">${h} giờ chưa chuyển trạng thái</span>`;
}

function showAlert(msg) {
  const el = $('#alert');
  el.textContent = msg;
  el.classList.toggle('hidden', !msg);
}

// ---------- Danh sách ----------
async function loadTasks() {
  const params = new URLSearchParams();
  if (filter && filter !== 'all') params.set('status', filter);
  if (search) params.set('q', search);
  let tasks = await api('/api/tasks?' + params);
  if (!filter) tasks = tasks.filter(t => t.status !== 'done');
  renderTasks(tasks);
}

function renderTasks(tasks) {
  const box = $('#taskList');
  if (!tasks.length) {
    box.innerHTML = search
      ? `<div class="empty"><b>Không tìm thấy “${esc(search)}”</b>Thử từ khoá khác hoặc chọn “Tất cả”.</div>`
      : filter === '' ? '<div class="empty"><b>Không còn việc nào dang dở</b>Gõ vào ô phía trên để ghi lại việc tiếp theo.</div>'
      : '<div class="empty">Không có công việc nào ở mục này.</div>';
    return;
  }
  box.innerHTML = tasks.map(t => {
    const overdue = t.due_date && t.due_date < today() && t.status !== 'done';
    return `<div class="task ${t.status}" data-id="${t.id}">
      <span class="prio ${t.priority}" title="Ưu tiên: ${PRIO[t.priority]}"></span>
      <div>
        <div class="t">${t.remote_ref ? `<span class="ref">${esc(t.remote_ref)}</span>` : ''}${t.customer && !t.title.toLowerCase().startsWith(t.customer.toLowerCase()) ? `<span class="cust">${esc(t.customer)}</span> – ` : ''}${esc(t.title)}${t.origin === 'easyhrm' ? '<span class="from-ehrm" title="Thẻ được giao cho bạn trên easyhrm, app tự thêm vào">từ easyhrm</span>' : ''}${t.is_late ? (t.late_reason_today ? '<span class="pill-late ok" title="Quá hạn trong ngày — đã ghi lý do hôm nay">Tồn đọng · đã có lý do</span>' : '<span class="pill-late need" title="Việc phải xong trong ngày — mở để ghi lý do">Cần bổ sung lý do</span>') : staleBadge(t)}</div>
        <div class="meta">
          ${t.due_date ? `<span class="${overdue ? 'overdue' : ''}">Hạn ${fmtDate(t.due_date)}${overdue ? ' · quá hạn' : ''}</span>` : ''}
          ${t.file_count ? `<span>${t.file_count} ảnh</span>` : ''}
          <span>Cập nhật ${esc(t.updated_at.slice(8, 10) + '/' + t.updated_at.slice(5, 7) + ' ' + t.updated_at.slice(11, 16))}</span>
        </div>
      </div>
      <div class="right">
        <span class="sdot ${t.sync_status}" title="${esc(SYNC[t.sync_status] + (t.sync_error ? ': ' + t.sync_error : ''))}"></span>
        <select class="status-select ${t.status}" data-id="${t.id}">
          ${Object.entries(STATUS).map(([k, v]) => `<option value="${k}" ${k === t.status ? 'selected' : ''}>${v}</option>`).join('')}
        </select>
      </div>
    </div>`;
  }).join('');
}

$('#taskList').addEventListener('click', e => {
  if (e.target.closest('select')) return;
  const row = e.target.closest('.task');
  if (row) openDetail(Number(row.dataset.id));
});
$('#taskList').addEventListener('change', async e => {
  if (!e.target.matches('.status-select')) return;
  await api(`/api/tasks/${e.target.dataset.id}`, { method: 'PUT', body: { status: e.target.value } });
  loadTasks();
  updateGreeting();
});

// ---------- Ảnh đính kèm (dán / kéo thả / chọn file) ----------
const IMG_TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'];
const MAX_IMG = 10 * 1024 * 1024;
let pendingImgs = []; // [{ file, url }] — ảnh chờ gửi cùng yêu cầu mới

function pickImages(list, onError) {
  const out = [];
  for (const f of list || []) {
    if (!IMG_TYPES.includes(f.type)) { onError?.(`"${f.name}" không phải ảnh PNG/JPG/GIF/WEBP`); continue; }
    if (f.size > MAX_IMG) { onError?.(`"${f.name}" lớn hơn 10MB`); continue; }
    // Ảnh dán từ clipboard thường tên "image.png" → đặt tên có thời gian cho dễ phân biệt
    const name = /^image\.\w+$/i.test(f.name) || !f.name
      ? `anh-dan-${new Date().toTimeString().slice(0, 8).replace(/:/g, '')}-${out.length + 1}.${f.type.split('/')[1].replace('jpeg', 'jpg')}`
      : f.name;
    out.push(new File([f], name, { type: f.type }));
  }
  return out;
}
const imagesFromClipboard = e => [...(e.clipboardData?.files || [])].filter(f => f.type.startsWith('image/'));
const toPayload = f => new Promise((resolve, reject) => {
  const r = new FileReader();
  r.onload = () => resolve({ name: f.name, type: f.type, data: r.result });
  r.onerror = () => reject(new Error(`Không đọc được ảnh "${f.name}"`));
  r.readAsDataURL(f);
});
const fmtSize = n => (n > 1048576 ? `${(n / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);

function addPending(list) {
  const imgs = pickImages(list, msg => quickInfo(msg, true));
  if (pendingImgs.length + imgs.length > 20) { quickInfo('Tối đa 20 ảnh mỗi yêu cầu', true); return; }
  pendingImgs.push(...imgs.map(file => ({ file, url: URL.createObjectURL(file) })));
  renderPending();
}
function renderPending() {
  $('#thumbs').innerHTML = pendingImgs.map((p, i) => `<div class="thumb" title="${esc(p.file.name)} · ${fmtSize(p.file.size)}">
    <img src="${p.url}" alt="${esc(p.file.name)}"><button type="button" class="rm" data-rm="${i}" aria-label="Bỏ ảnh ${esc(p.file.name)}">×</button></div>`).join('');
}
function clearPending() { pendingImgs.forEach(p => URL.revokeObjectURL(p.url)); pendingImgs = []; renderPending(); }

$('#thumbs').addEventListener('click', e => {
  const b = e.target.closest('[data-rm]');
  if (!b) return;
  const [p] = pendingImgs.splice(Number(b.dataset.rm), 1);
  URL.revokeObjectURL(p.url);
  renderPending();
});
$('#attachInput').addEventListener('change', e => { addPending(e.target.files); e.target.value = ''; });
$('#quickForm').addEventListener('paste', e => {
  if (dest !== 'helpdesk') return;
  const imgs = imagesFromClipboard(e);
  if (!imgs.length) return; // dán chữ bình thường
  e.preventDefault();
  addPending(imgs);
});
function dropZone(el, onFiles) {
  el.addEventListener('dragover', e => { if ([...e.dataTransfer.types].includes('Files')) { e.preventDefault(); el.classList.add('drag'); } });
  el.addEventListener('dragleave', e => { if (!el.contains(e.relatedTarget)) el.classList.remove('drag'); });
  el.addEventListener('drop', e => { e.preventDefault(); el.classList.remove('drag'); onFiles(e.dataTransfer.files); });
}
dropZone($('#attachZone'), addPending);

// ---------- Chọn nơi tạo: Hỗ trợ | Quản trị dự án ----------
const store = {
  get: k => { try { return localStorage.getItem('hn.' + k); } catch { return null; } },
  set: (k, v) => { try { localStorage.setItem('hn.' + k, v); } catch { /* bỏ qua */ } },
};
let dest = store.get('dest') === 'pm' ? 'pm' : 'helpdesk';

function quickInfo(msg, isErr) {
  const el = $('#quickInfo');
  el.textContent = msg || '';
  el.className = 'quick-info' + (isErr ? ' err' : '');
}

function setDest(d) {
  dest = d;
  store.set('dest', d);
  document.querySelectorAll('#destSwitch .seg').forEach(b => {
    const on = b.dataset.dest === d;
    b.classList.toggle('active', on);
    b.setAttribute('aria-checked', on);
  });
  const f = $('#quickForm');
  f.classList.toggle('pm-mode', d === 'pm');
  f.title.placeholder = d === 'pm' ? 'Task nào cần thêm vào dự án?' : 'Công việc xử lý, vd. Hỗ trợ cấu hình ký số';
  quickInfo('');
  updateTitlePreview();
  if (d === 'pm') loadQuickProjects();
}
// Tiêu đề thẻ trên easyhrm = "Khách hàng - Công việc" (giống src/easyhrm.js → remoteTitle)
function composeTitle(customer, title) {
  customer = customer.trim(); title = title.trim();
  if (!customer || title.toLowerCase().startsWith(customer.toLowerCase())) return title;
  return title ? `${customer} - ${title}` : customer;
}
function updateTitlePreview() {
  const f = $('#quickForm');
  const el = $('#titlePreview');
  if (f.remote_ref.value.trim()) { el.textContent = 'Gắn vào thẻ có sẵn — tiêu đề lấy từ easyhrm.'; return; }
  const t = composeTitle(f.customer.value, f.title.value);
  el.innerHTML = t && f.customer.value.trim() && f.title.value.trim() ? `Tiêu đề trên easyhrm: <b>${esc(t)}</b>` : '';
}
['title', 'customer', 'remote_ref'].forEach(n => $('#quickForm')[n].addEventListener('input', () => {
  updateTitlePreview();
  if ($('#quickInfo').classList.contains('err')) quickInfo('');
}));

$('#destSwitch').addEventListener('click', e => {
  const b = e.target.closest('.seg');
  if (b) setDest(b.dataset.dest);
});

async function loadQuickProjects() {
  const sel = $('#qProject');
  const projects = (await api('/api/pm/projects'))
    .filter(p => !p.paused && !/Hoàn thành|Đã hủy|Chưa khởi tạo/.test(p.status || ''))
    .sort((a, b) => (b.mine - a.mine) || a.name.localeCompare(b.name, 'vi'));
  if (!projects.length) {
    sel.innerHTML = '<option value="">Chưa có dự án — mở tab Dự án và bấm Làm mới</option>';
    $('#qPhase').innerHTML = ''; $('#qAssign').innerHTML = '';
    return;
  }
  const keep = sel.value || store.get('pmProject');
  sel.innerHTML = projects.map(p => `<option value="${p.customer_id}">${esc(p.name)}${p.mine ? ' · tôi phụ trách' : ''}</option>`).join('');
  if (projects.some(p => String(p.customer_id) === keep)) sel.value = keep;
  loadQuickPhases();
}

async function loadQuickPhases() {
  const cid = $('#qProject').value;
  if (!cid) return;
  store.set('pmProject', cid);
  const d = await api(`/api/pm/projects/${cid}`);
  const open = d.phases.filter(p => p.activated && !p.badges.some(b => /Hoàn thành/.test(b)));
  const def = (open[0] || d.phases.find(p => p.activated) || d.phases[0])?.name;
  $('#qPhase').innerHTML = d.phases.length
    ? d.phases.map(p => `<option ${p.name === def ? 'selected' : ''}>${esc(p.name)}</option>`).join('')
    : '<option value="">(dự án chưa có giai đoạn)</option>';
  const others = d.assignees.filter(n => n !== d.me);
  $('#qAssign').innerHTML =
    (d.me ? `<option value="${esc(d.me)}">Tôi (${esc(d.me)})</option>` : '') +
    '<option value="">Việc cá nhân / chưa gán</option>' +
    others.map(n => `<option>${esc(n)}</option>`).join('');
}
$('#qProject').addEventListener('change', loadQuickPhases);

async function submitPmQuick(f) {
  const title = f.title.value.trim();
  const cid = $('#qProject').value;
  const phase = $('#qPhase').value;
  if (!title) return quickInfo('Nhập tên task', true);
  if (!cid || !phase) return quickInfo('Chọn dự án và giai đoạn', true);
  try {
    await api(`/api/pm/projects/${cid}/tasks`, { method: 'POST', body: { title, phase, assign_to: $('#qAssign').value, status: $('#qStatus').value } });
    const pname = $('#qProject').selectedOptions[0].textContent.replace(/ · tôi phụ trách$/, '');
    f.title.value = '';
    f.title.focus();
    quickInfo(`Đã gửi “${title}” vào ${pname} › ${phase}. Xem tiến trình ở tab Dự án.`);
  } catch (err) { quickInfo(err.message, true); }
}

$('#quickForm').addEventListener('submit', async e => {
  e.preventDefault();
  if (dest === 'pm') return submitPmQuick(e.target);
  const body = Object.fromEntries(new FormData(e.target));
  body.status = 'doing';
  const linking = !!body.remote_ref.trim();
  if (!linking && !body.customer.trim()) { e.target.customer.focus(); return quickInfo('Nhập tên khách hàng — sẽ đứng đầu tiêu đề thẻ trên easyhrm', true); }
  if (!linking && !body.title.trim()) { e.target.title.focus(); return quickInfo('Nhập công việc xử lý', true); }
  if (linking) delete body.project;
  const btn = $('#quickSave');
  btn.disabled = true;
  try {
    const n = pendingImgs.length;
    if (n) { quickInfo(`Đang chuẩn bị ${n} ảnh…`); body.files = await Promise.all(pendingImgs.map(p => toPayload(p.file))); }
    await api('/api/tasks', { method: 'POST', body });
    const project = e.target.project.value;
    e.target.reset();
    e.target.project.value = project;
    clearPending();
    quickInfo(`Đã lưu${n ? ` kèm ${n} ảnh` : ''}. App sẽ tự đẩy lên easyhrm.`);
    updateTitlePreview();
    e.target.title.focus();
    loadTasks();
    updateGreeting();
  } catch (err) { quickInfo(err.message, true); }
  finally { btn.disabled = false; }
});

async function loadProjects() {
  const sel = $('#projectSelect');
  const { projects, defaultProject } = await api('/api/projects');
  if (!projects.length) {
    sel.innerHTML = '<option value="">Đang lấy danh sách dự án từ easyhrm…</option>';
    setTimeout(loadProjects, 5000);
    return;
  }
  const keep = sel.value || defaultProject;
  sel.innerHTML = projects.map(p => `<option>${esc(p)}</option>`).join('');
  sel.value = projects.includes(keep) ? keep : projects[0];
}

$('#filters').addEventListener('click', e => {
  const b = e.target.closest('.chip');
  if (!b) return;
  document.querySelectorAll('#filters .chip').forEach(c => c.classList.toggle('active', c === b));
  filter = b.dataset.status;
  loadTasks();
});
let searchTimer;
$('#search').addEventListener('input', e => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => { search = e.target.value.trim(); loadTasks(); }, 250);
});

// ---------- Chi tiết ----------
const dlg = $('#detail');
const form = $('#detailForm');

async function openDetail(id) {
  current = await api(`/api/tasks/${id}`);
  for (const k of ['title', 'status', 'priority', 'customer', 'due_date', 'description', 'remote_ref']) form[k].value = current[k] ?? '';
  form.project_view.value = current.project || (current.remote_ref ? '(thẻ có sẵn)' : '');
  renderDetailExtras();
  renderDetailFiles();
  loadLate();
  dlg.showModal();
}

// ---------- Lý do tồn đọng (việc phải xong trong ngày) ----------
async function loadLate() {
  const box = $('#lateBox');
  box.classList.add('hidden');
  const { late, reasons } = await api(`/api/tasks/${current.id}/late`).catch(() => ({ late: null, reasons: [] }));
  if (!late && !reasons.length) return;
  box.classList.remove('hidden');
  box.classList.toggle('ok', !late || late.hasReason);
  const dl = late ? late.deadline.split('-').reverse().join('/') : '';
  $('#lateTitle').textContent = !late
    ? 'Lịch sử lý do tồn đọng'
    : late.hasReason
      ? `Việc tồn đọng ${late.daysLate} ngày (hạn ${dl}) — đã ghi lý do hôm nay.`
      : `Việc này phải xong trong ngày ${dl} nhưng đã quá hạn ${late.daysLate} ngày. Hãy bổ sung lý do:`;
  $('#lateHistory').innerHTML = reasons.map(r => `<li><b>${r.day.split('-').reverse().join('/')}:</b> ${esc(r.reason)}</li>`).join('');
  $('#lateReason').value = '';
}
$('#lateSave').addEventListener('click', async () => {
  const reason = $('#lateReason').value.trim();
  if (!reason) { $('#lateReason').focus(); return; }
  try {
    await api(`/api/tasks/${current.id}/late`, { method: 'POST', body: { reason } });
    current = await api(`/api/tasks/${current.id}`);
    renderDetailExtras();
    await loadLate();
    loadTasks();
    window.loadAlerts?.();
  } catch (err) { alert(err.message); }
});

function renderDetailFiles() {
  const files = current.files || [];
  $('#dThumbs').innerHTML = files.map(f => {
    const src = `/api/tasks/${current.id}/files/${f.id}`;
    return `<div class="thumb" title="${esc(f.name)} · ${fmtSize(f.size)}">
      <a href="${src}" target="_blank" rel="noopener"><img src="${src}" alt="${esc(f.name)}" loading="lazy"></a>
      <span class="st ${f.synced ? 'ok' : ''}">${f.synced ? 'Đã lên easyhrm' : 'Chờ đồng bộ'}</span>
      ${f.synced ? '' : `<button type="button" class="rm" data-frm="${f.id}" aria-label="Xoá ảnh ${esc(f.name)}">×</button>`}
    </div>`;
  }).join('');
}

async function uploadDetailImages(list) {
  const imgs = pickImages(list, msg => alert(msg));
  if (!imgs.length) return;
  const s = $('#detailSync');
  s.textContent = `Đang tải ${imgs.length} ảnh…`;
  try {
    current.files = await api(`/api/tasks/${current.id}/files`, { method: 'POST', body: { files: await Promise.all(imgs.map(toPayload)) } });
    current.sync_status = 'pending';
    renderDetailFiles();
    renderDetailExtras();
    loadTasks();
  } catch (err) { s.textContent = err.message; s.className = 'sync-line err'; }
}
$('#dAttachInput').addEventListener('change', e => { uploadDetailImages(e.target.files); e.target.value = ''; });
$('#detail').addEventListener('paste', e => {
  const imgs = imagesFromClipboard(e);
  if (!imgs.length) return;
  e.preventDefault();
  uploadDetailImages(imgs);
});
dropZone($('#dAttach'), uploadDetailImages);
$('#dThumbs').addEventListener('click', async e => {
  const b = e.target.closest('[data-frm]');
  if (!b) return;
  try {
    await api(`/api/tasks/${current.id}/files/${b.dataset.frm}`, { method: 'DELETE' });
    current.files = current.files.filter(f => String(f.id) !== b.dataset.frm);
    renderDetailFiles();
    loadTasks();
  } catch (err) { alert(err.message); }
});

function renderDetailExtras() {
  const s = $('#detailSync');
  s.className = 'sync-line' + (current.sync_status === 'error' ? ' err' : '');
  s.textContent = `${SYNC[current.sync_status]}${current.synced_at ? ' · lần cuối ' + current.synced_at : ''}${current.sync_error ? ' — ' + current.sync_error : ''}`;
  $('#notes').innerHTML = current.notes.length
    ? current.notes.map(n => `<li><small>${esc(n.created_at.slice(5, 16))}</small>${esc(n.content)}</li>`).join('')
    : '<li class="none">Chưa có ghi chú nào.</li>';
}

form.addEventListener('submit', async e => {
  if (e.submitter?.value !== 'save') return;
  e.preventDefault();
  const body = Object.fromEntries(new FormData(form));
  delete body.project_view;
  try {
    await api(`/api/tasks/${current.id}`, { method: 'PUT', body });
    dlg.close();
    refresh();
  } catch (err) { showAlert(err.message); }
});

$('#addNote').addEventListener('click', async () => {
  const content = $('#noteInput').value.trim();
  if (!content) return;
  current = await api(`/api/tasks/${current.id}/notes`, { method: 'POST', body: { content } });
  $('#noteInput').value = '';
  renderDetailExtras();
  loadTasks();
});

$('#deleteTask').addEventListener('click', async () => {
  if (!confirm(`Xoá "${current.title}"? (Chỉ xoá ở máy này, không xoá thẻ trên helpdesk)`)) return;
  await api(`/api/tasks/${current.id}`, { method: 'DELETE' });
  dlg.close();
  refresh();
});

// ---------- Dashboard ----------
function bars(el, rows) {
  const max = Math.max(1, ...rows.map(r => r.n));
  el.innerHTML = rows.length
    ? rows.map(r => `<div class="row"><span>${esc(r.label)}</span><div class="track"><div class="fill" style="width:${(r.n / max) * 100}%;${r.color ? `background:${r.color}` : ''}"></div></div><span class="v">${r.n}</span></div>`).join('')
    : '<div class="empty" style="padding:12px">Chưa có dữ liệu</div>';
}

async function loadDashboard() {
  const [s, st, open] = await Promise.all([api('/api/stats'), api('/api/status'), api('/api/tasks')]);
  const kpi = (n, l, cls = '') => `<div class="stat ${cls}"><div class="n">${n}</div><div class="l">${l}</div></div>`;
  $('#kpis').innerHTML =
    kpi(s.open, 'Việc đang mở') +
    kpi(s.byStatus.doing, 'Đang làm') +
    kpi(s.overdue, 'Quá hạn', s.overdue ? 'bad' : '') +
    kpi(s.dueToday, 'Hạn hôm nay', s.dueToday ? 'warn' : '') +
    kpi(s.syncErrors, 'Lỗi đồng bộ', s.syncErrors ? 'bad' : '');

  const max = Math.max(1, ...s.days.map(d => Math.max(d.created, d.done)));
  $('#trend').parentElement.classList.add('trend-wrap');
  $('#trend').innerHTML = s.days.map(d => `<div class="day" title="${fmtDate(d.date)}: tạo ${d.created}, xong ${d.done}">
      <i class="c" style="height:${(d.created / max) * 100}%"></i><i class="d" style="height:${(d.done / max) * 100}%"></i>
      <span>${d.date.slice(8)}</span></div>`).join('');

  const css = v => getComputedStyle(document.documentElement).getPropertyValue(v);
  bars($('#byStatus'), Object.entries(STATUS).map(([k, v]) => ({ label: v, n: s.byStatus[k], color: css('--' + k) })));
  bars($('#byPriority'), Object.entries(PRIO).map(([k, v]) => ({ label: v, n: s.byPriority[k] })));
  bars($('#topCustomers'), s.topCustomers.map(c => ({ label: c.customer, n: c.n })));

  const due = open.filter(t => t.status !== 'done' && t.due_date && t.due_date <= today());
  $('#dueList').innerHTML = due.length
    ? due.map(t => `<div class="it" data-id="${t.id}"><span>${esc(t.title)}</span><span class="d">${t.due_date < today() ? 'Quá hạn ' : 'Hôm nay '}${fmtDate(t.due_date)}</span></div>`).join('')
    : '<div class="empty small-empty">Không có việc nào quá hạn. Tốt lắm!</div>';
  $('#cronInfo').textContent = `Lịch nhắc: ${describeCron(st.reminderCron)}`;
  $('#accessInfo').innerHTML = st.publicUrl
    ? `<code>${esc(st.publicUrl)}</code><button class="btn small" id="copyUrl">Sao chép</button>
       <span class="muted">${{
         serve: 'Link cố định qua Tailscale — thiết bị khác cần cài Tailscale và đăng nhập cùng tailnet.',
         funnel: 'Link cố định qua Tailscale Funnel — mở được từ mọi nơi, đăng nhập bằng tài khoản easyhrm.',
       }[st.publicKind] || 'Mở link này trên điện thoại hoặc máy khác rồi đăng nhập bằng tài khoản easyhrm. Link đổi mỗi khi khởi động lại tunnel.'} Máy chạy app phải luôn bật.</span>`
    : `<span>Chưa mở link public.</span><span class="muted">Trên máy chạy app, chạy <code>npm run public</code> để có link HTTPS dùng từ thiết bị khác.</span>`;
  $('#copyUrl')?.addEventListener('click', async e => {
    await navigator.clipboard?.writeText(st.publicUrl).catch(() => {});
    e.target.textContent = 'Đã chép';
  });
}
$('#dueList').addEventListener('click', e => {
  const it = e.target.closest('.it');
  if (it) openDetail(Number(it.dataset.id));
});
$('#remindNow').addEventListener('click', async () => {
  const r = await api('/api/remind-now', { method: 'POST' });
  if (r.sent) return; // đã hiện thông báo Windows trên máy chạy app
  // Thiết bị khác (hoặc không có việc tồn đọng): nhắc bằng thông báo trình duyệt của chính tài khoản này
  const a = await api('/api/alerts');
  if (!a.items.length) return alert('Không có việc tồn đọng nên không có gì để nhắc.');
  const body = a.items.slice(0, 4).map(i => `• ${i.title} — ${i.detail.split(' · ')[0]}`).join('\n');
  if ('Notification' in window && Notification.permission === 'granted') {
    new Notification(`Việc tồn đọng: ${a.critical} quan trọng · ${a.warning} cần nhắc`, { body, icon: '/icons/icon-192.png' });
  } else alert(`Việc tồn đọng: ${a.critical} quan trọng · ${a.warning} cần nhắc\n\n${body}\n\n(Bấm chuông → "Bật thông báo trên thiết bị này" để nhận thông báo)`);
});

// ---------- Chung ----------
let view = 'tasks';
document.querySelectorAll('.tab').forEach(t => t.addEventListener('click', () => {
  view = t.dataset.view;
  document.querySelectorAll('.tab').forEach(x => x.classList.toggle('active', x === t));
  document.querySelectorAll('.view').forEach(v => v.classList.toggle('hidden', v.id !== 'view-' + view));
  refresh();
}));

function refresh() {
  updateGreeting();
  window.loadAlerts?.();
  if (view === 'projects') return window.loadPm?.();
  if (view === 'meetings') return window.loadMeetings?.();
  return view === 'tasks' ? loadTasks() : loadDashboard();
}

async function pollStatus() {
  try {
    const st = await api('/api/status');
    const b = $('#syncBadge');
    b.querySelector('span').textContent = st.running ? 'Đang đồng bộ…'
      : st.lastError ? 'Lỗi đồng bộ'
      : st.lastRun ? `Đã đồng bộ ${new Date(st.lastRun).toLocaleTimeString('vi-VN', { hour: '2-digit', minute: '2-digit' })}` : 'Sẵn sàng';
    b.className = 'sync' + (st.running ? ' busy' : st.lastError ? ' err' : '');
    b.title = st.lastError || 'Trạng thái đồng bộ lên hotro.easyhrm.vn';
    if (st.running !== pollStatus.wasRunning && !dlg.open) refresh();
    pollStatus.wasRunning = st.running;
    renderPull(st);
  } catch { /* server tắt hoặc chưa đăng nhập */ }
}

// ---------- Đăng nhập ----------
let pollTimer;
function showLogin() {
  clearInterval(pollTimer);
  if (dlg.open) dlg.close();
  $('#app').classList.add('hidden');
  $('#loginScreen').classList.remove('hidden');
  $('#loginForm').password.value = '';
  $('#loginForm').username.focus();
}

// ---------- Đồng bộ ngược từ kanban ----------
let pullRequested = false;
function renderPull(st) {
  const p = st.pull || {};
  const el = $('#pullInfo');
  const btn = $('#pullBtn');
  if (pullRequested && st.running) { el.textContent = 'Đang đọc kanban hỗ trợ…'; btn.disabled = true; return; }
  btn.disabled = false;
  if (pullRequested && !st.running) pullRequested = false;
  if (p.error) { el.innerHTML = `<span class="err-text">Lỗi đọc kanban: ${esc(p.error)}</span>`; return; }
  const last = p.last;
  const at = p.at ? p.at.slice(11, 16) : null;
  el.textContent = at
    ? `Đã lấy từ kanban lúc ${at}${last ? ` · ${last.updated} cập nhật, ${last.imported} thẻ mới` : ''} · tự lấy mỗi 15 phút`
    : 'Chưa lấy dữ liệu từ kanban';
  // Có dữ liệu mới từ kanban → tải lại danh sách
  if (p.at && renderPull.lastAt && p.at !== renderPull.lastAt && view === 'tasks' && !dlg.open) loadTasks();
  renderPull.lastAt = p.at;
}
$('#pullBtn').addEventListener('click', async () => {
  pullRequested = true;
  $('#pullBtn').disabled = true;
  $('#pullInfo').textContent = 'Đang đọc kanban hỗ trợ…';
  await api('/api/pull', { method: 'POST' }).catch(err => showAlert(err.message));
});

// ---------- Lời chào + tóm tắt trong ngày ----------
function describeCron(expr) {
  const [m, h, , , dow] = String(expr || '').split(' ');
  if (!/^\d+$/.test(m) || !/^[\d,]+$/.test(h || '')) return expr;
  const times = h.split(',').map(x => `${x}:${m.padStart(2, '0')}`).join(' và ');
  return `${times}${dow === '1-5' ? ', thứ 2 – thứ 6' : dow === '*' ? ' mỗi ngày' : ''}`;
}

async function updateGreeting() {
  const hr = new Date().getHours();
  const part = hr < 11 ? 'buổi sáng' : hr < 13 ? 'buổi trưa' : hr < 18 ? 'buổi chiều' : 'buổi tối';
  const [s, pm, mts] = await Promise.all([
    api('/api/stats').catch(() => null), api('/api/pm/summary').catch(() => null), api('/api/meetings/summary').catch(() => null),
  ]);
  const name = (pm?.me || $('#whoami').textContent).trim().split(/\s+/).pop();
  $('#greetTitle').textContent = `Chào ${part}, ${name}`;
  $('#avatar').textContent = name.slice(0, 1).toUpperCase();
  const date = new Date().toLocaleDateString('vi-VN', { weekday: 'long', day: 'numeric', month: 'numeric' });
  const bits = [];
  if (s?.open) bits.push(`<b>${s.open}</b> việc hỗ trợ đang mở`);
  if (pm?.myOpen) bits.push(`<b>${pm.myOpen}</b> task dự án của bạn`);
  if (mts?.todayLeft) {
    const n = mts.next && mts.next.start_at.slice(0, 10) === new Date().toLocaleDateString('en-CA') ? mts.next : null;
    bits.push(`<b>${mts.todayLeft}</b> cuộc họp còn lại hôm nay${n ? ` (tiếp theo ${n.start_at.slice(11)} – ${esc(n.title)})` : ''}`);
  }
  const hot = [];
  if (s?.overdue) hot.push(`${s.overdue} việc quá hạn`);
  if (s?.dueToday) hot.push(`${s.dueToday} việc đến hạn hôm nay`);
  if (pm?.blocked) hot.push(`${pm.blocked} task vướng mắc`);
  if (mts?.needMinutes) hot.push(`${mts.needMinutes} cuộc họp chưa ghi biên bản`);
  // "a", "a và b", "a, b và c"
  const list = bits.length > 1 ? `${bits.slice(0, -1).join(', ')} và ${bits.at(-1)}` : bits[0];
  $('#greetLine').innerHTML = `${date.charAt(0).toUpperCase() + date.slice(1)} · `
    + (list ? `Bạn có ${list}.` : 'Không có việc nào dang dở — một ngày nhẹ nhàng.')
    + (hot.length ? ` <span class="hot">Cần chú ý: ${hot.join(', ')}.</span>` : '');
}

function showApp(me) {
  $('#whoami').textContent = me.username;
  updateGreeting();
  $('#loginScreen').classList.add('hidden');
  $('#app').classList.remove('hidden');
  showAlert('');
  refresh();
  loadProjects();
  setDest(dest);
  window.startAlerts?.();
  pollStatus();
  clearInterval(pollTimer);
  pollTimer = setInterval(pollStatus, 4000);
}

$('#loginForm').addEventListener('submit', async e => {
  e.preventDefault();
  const f = e.target;
  const err = $('#loginError');
  const btn = $('#loginBtn');
  err.classList.add('hidden');
  btn.disabled = true;
  btn.textContent = 'Đang kiểm tra với easyhrm…';
  try {
    const me = await api('/api/auth/login', { method: 'POST', body: { username: f.username.value.trim(), password: f.password.value, remember: f.remember.checked } });
    f.password.value = '';
    showApp(me);
  } catch (ex) {
    err.textContent = ex.message;
    err.classList.remove('hidden');
  } finally {
    btn.disabled = false;
    btn.textContent = 'Đăng nhập';
  }
});

$('#logoutBtn').addEventListener('click', async () => {
  await api('/api/auth/logout', { method: 'POST' }).catch(() => {});
  showLogin();
});

api('/api/auth/me').then(showApp).catch(() => {});

// ---------- Cài app (PWA) ----------
if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => {});
let installPrompt = null;
window.addEventListener('beforeinstallprompt', e => {
  e.preventDefault();
  installPrompt = e;
  $('#installBtn').classList.remove('hidden');
});
window.addEventListener('appinstalled', () => {
  installPrompt = null;
  $('#installBtn').classList.add('hidden');
});
$('#installBtn').addEventListener('click', async () => {
  if (!installPrompt) return;
  installPrompt.prompt();
  await installPrompt.userChoice.catch(() => {});
  installPrompt = null;
  $('#installBtn').classList.add('hidden');
});
