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
  aiOnPastedImages(imgs);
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

// ---------- Dashboard: bảng cá nhân ----------
// Màu biểu đồ lấy từ token CSS (--viz-*, --pm-*) đã kiểm tra mù màu; tên/số luôn đi kèm (chú thích, tooltip, bảng).
const PM_ORDER = [ // thứ tự cố định — đổi vị trí sẽ đặt 2 màu khó phân biệt cạnh nhau
  { key: 'Đang làm', cls: 'p-doing', v: '--pm-doing' },
  { key: 'Chờ soát', cls: 'p-review', v: '--pm-review' },
  { key: 'Mới', cls: 'p-new', v: '--pm-new' },
  { key: 'Vướng mắc', cls: 'p-blocked', v: '--pm-blocked' },
];
const cssVar = v => `var(${v})`;
const reduceMotion = () => matchMedia('(prefers-reduced-motion: reduce)').matches;
const ICON = {
  alert: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 1.5 15 14H1L8 1.5Z" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"/><path d="M8 6v3.5M8 11.6v.1" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>',
  clock: '<svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="6.3" fill="none" stroke="currentColor" stroke-width="1.6"/><path d="M8 4.5V8l2.4 1.6" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>',
  block: '<svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="6.3" fill="none" stroke="currentColor" stroke-width="1.6"/><path d="M3.6 12.4l8.8-8.8" stroke="currentColor" stroke-width="1.6"/></svg>',
  cal: '<svg viewBox="0 0 16 16" aria-hidden="true"><rect x="2" y="3" width="12" height="11" rx="2" fill="none" stroke="currentColor" stroke-width="1.6"/><path d="M2 6.5h12M5.5 1.5v3M10.5 1.5v3" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>',
  sync: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M13.5 8a5.5 5.5 0 0 1-9.6 3.7M2.5 8a5.5 5.5 0 0 1 9.6-3.7M12 1.8v2.7H9.3M4 14.2v-2.7h2.7" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  ok: '<svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="6.3" fill="none" stroke="currentColor" stroke-width="1.6"/><path d="m5.2 8.2 1.9 1.9 3.8-4" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>',
};

/** Số đếm chạy lên (bỏ qua nếu người dùng tắt hiệu ứng). */
function countUp(el, to) {
  if (reduceMotion() || !to) { el.textContent = to; return; }
  const t0 = performance.now(), dur = 700;
  const step = t => {
    const k = Math.min(1, (t - t0) / dur);
    el.textContent = Math.round(to * (1 - (1 - k) ** 3));
    if (k < 1) requestAnimationFrame(step);
  };
  requestAnimationFrame(step);
}

// Tooltip dùng chung: giá trị đậm, tên phụ; nội dung chèn bằng textContent
function showTip(e, title, rows) {
  const tip = $('#vizTip');
  tip.replaceChildren();
  const t = document.createElement('div'); t.className = 't'; t.textContent = title; tip.append(t);
  for (const r of rows) {
    const row = document.createElement('div'); row.className = 'r';
    const key = document.createElement('i'); key.style.background = cssVar(r.color);
    const name = document.createElement('span'); name.textContent = r.label;
    const val = document.createElement('b'); val.textContent = r.value;
    row.append(key, name, val); tip.append(row);
  }
  tip.classList.remove('hidden');
  const rect = e.currentTarget?.getBoundingClientRect?.() || e.target.getBoundingClientRect();
  const x = e.clientX || rect.left + rect.width / 2, y = e.clientY || rect.top;
  const w = tip.offsetWidth, h = tip.offsetHeight;
  tip.style.left = `${Math.min(innerWidth - w - 8, Math.max(8, x + 14))}px`;
  tip.style.top = `${Math.max(8, y - h - 12)}px`;
}
const hideTip = () => $('#vizTip').classList.add('hidden');

/** Thanh chia phần mỏng (không in chữ — tên + số nằm ở chú thích). */
function segBar(el, parts, label) {
  const total = parts.reduce((n, p) => n + p.n, 0);
  el.replaceChildren(...parts.filter(p => p.n > 0).map((p, i) => {
    const s = document.createElement('span');
    s.style.flex = String(p.n);
    s.style.background = cssVar(p.v);
    s.style.animationDelay = `${i * 80}ms`;
    return s;
  }));
  el.setAttribute('aria-label', `${label}: ${parts.map(p => `${p.label} ${p.n}`).join(', ')} (tổng ${total})`);
}

/** Biểu đồ cột 14 ngày: 2 cột mỗi ngày (≤ 10px, đầu bo 4px, khe 2px), tooltip theo ngày, nhãn hôm nay. */
function drawTrend(days) {
  const wrap = $('#trend');
  const max = Math.max(...days.map(d => Math.max(d.created, d.done)));
  $('#trendTable').innerHTML = `<table><thead><tr><th>Ngày</th><th>Tạo mới</th><th>Hoàn thành</th></tr></thead><tbody>${
    days.map(d => `<tr><td>${fmtDate(d.date)}</td><td>${d.created}</td><td>${d.done}</td></tr>`).join('')}</tbody></table>`;
  if (!max) {
    wrap.innerHTML = '<div class="cols-empty">Chưa có yêu cầu hỗ trợ nào trong 14 ngày qua.<br>Copy tin nhắn Zalo rồi bấm Ctrl+Shift+H để tạo nhanh.</div>';
    return;
  }
  // vẽ đúng bề rộng thật (không kéo giãn SVG → chữ không méo)
  const W = Math.max(280, Math.round(wrap.clientWidth || 560)), H = 200, top = 18, bottom = 24, left = 4, h = H - top - bottom;
  const band = (W - left) / days.length, bw = Math.min(10, (band - 8) / 2);
  const niceMax = max <= 4 ? max : Math.ceil(max / 2) * 2;
  const y = v => top + h - (v / niceMax) * h;
  const bar = (x, v, cls, i) => {
    if (!v) return '';
    const yy = y(v), hh = top + h - yy, r = Math.min(4, hh, bw / 2);
    return `<path class="bar ${cls}" style="animation-delay:${i * 30}ms" d="M${x},${top + h} V${yy + r} Q${x},${yy} ${x + r},${yy} H${x + bw - r} Q${x + bw},${yy} ${x + bw},${yy + r} V${top + h} Z"/>`;
  };
  const todayKey = today();
  const peak = days.reduce((b, d, i) => (d.done > days[b].done ? i : b), 0);
  const svg = `<svg class="cols" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" role="img" aria-label="Số yêu cầu tạo mới và hoàn thành mỗi ngày trong 14 ngày qua">
    <line class="grid" x1="0" x2="${W}" y1="${y(niceMax)}" y2="${y(niceMax)}"/>
    <text class="tick" x="${W}" y="${y(niceMax) - 5}" text-anchor="end">${niceMax}</text>
    <line class="grid" x1="0" x2="${W}" y1="${top + h}" y2="${top + h}"/>
    ${days.map((d, i) => {
      const x0 = left + i * band, cx = x0 + band / 2;
      const isToday = d.date === todayKey;
      const lbl = isToday ? 'Hôm nay' : (i % 2 === (days.length - 1) % 2 ? d.date.slice(8) : '');
      return `<g class="day" tabindex="0" data-i="${i}" aria-label="${fmtDate(d.date)}: tạo mới ${d.created}, hoàn thành ${d.done}">
        <rect class="hit" x="${x0 + 1}" y="${top - 6}" width="${band - 2}" height="${h + 6}" rx="4"/>
        ${bar(cx - bw - 1, d.created, 'c-created', i)}${bar(cx + 1, d.done, 'c-done', i)}
        ${i === peak && d.done && d.done !== niceMax ? `<text class="val" x="${cx + 1 + bw / 2}" y="${y(d.done) - 5}" text-anchor="middle">${d.done}</text>` : ''}
        <text class="tick${isToday ? ' today' : ''}" x="${cx}" y="${H - 6}" text-anchor="middle">${lbl}</text>
      </g>`;
    }).join('')}
  </svg>`;
  wrap.innerHTML = svg;
  drawTrend.last = days;
  const tipFor = (e, g) => {
    const d = days[Number(g.dataset.i)];
    showTip(e, d.date === todayKey ? `Hôm nay, ${fmtDate(d.date)}` : fmtDate(d.date), [
      { label: 'Tạo mới', value: d.created, color: '--viz-created' },
      { label: 'Hoàn thành', value: d.done, color: '--viz-done' },
    ]);
  };
  wrap.querySelectorAll('.day').forEach(g => {
    g.addEventListener('pointermove', e => tipFor(e, g));
    g.addEventListener('pointerleave', hideTip);
    g.addEventListener('focus', e => tipFor(e, g));
    g.addEventListener('blur', hideTip);
  });
}

/** Sparkline 14 điểm (đường mờ, điểm cuối = hôm nay nhấn màu). */
function spark(values) {
  const max = Math.max(1, ...values), W = 120, H = 24;
  const pts = values.map((v, i) => [(i / (values.length - 1)) * W, H - 3 - (v / max) * (H - 6)]);
  const [lx, ly] = pts[pts.length - 1];
  return `<svg class="spark" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" aria-hidden="true"><path d="M${pts.map(p => p.map(n => n.toFixed(1)).join(',')).join(' L')}"/><circle cx="${lx}" cy="${ly}" r="3.5"/></svg>`;
}

function fmtHours(h) {
  if (h == null) return '—';
  if (h < 1) return `${Math.max(1, Math.round(h * 60))}<small>phút</small>`;
  if (h < 48) return `${h.toLocaleString('vi-VN', { maximumFractionDigits: 1 })}<small>giờ</small>`;
  return `${Math.round(h / 24)}<small>ngày</small>`;
}

async function loadDashboard() {
  const [d, st, open] = await Promise.all([api('/api/dashboard'), api('/api/status'), api('/api/tasks')]);
  const s = d.helpdesk, p = d.pm, m = d.meetings;

  // 1. Ai đang xem + tuần này
  const name = p.me || d.me.name;
  $('#dName').textContent = name;
  $('#dAvatar').textContent = name.split(/\s+/).pop().charAt(0).toUpperCase();
  const mon = new Date(s.week.start + 'T00:00'), sun = new Date(mon); sun.setDate(sun.getDate() + 6);
  const dm = x => `${x.getDate()}/${x.getMonth() + 1}`;
  $('#dWeek').textContent = `tuần ${dm(mon)} – ${dm(sun)}`;
  const line = [];
  line.push(s.week.doneThisWeek ? `Tuần này bạn đã xong <b>${s.week.doneThisWeek}</b> yêu cầu hỗ trợ` : 'Tuần này bạn chưa đóng yêu cầu hỗ trợ nào');
  if (p.total) line.push(`hoàn thành <b>${p.done}/${p.total}</b> task dự án được giao`);
  line.push(m.today ? `hôm nay có <b>${m.today}</b> cuộc họp` : 'hôm nay không có lịch họp');
  $('#dLine').innerHTML = line.join(' · ') + '.';

  // 2. Con số dẫn đầu: tổng việc đang chờ = hỗ trợ đang mở + task dự án đang mở
  countUp($('#dHeroN'), s.open + p.open);
  const heroParts = [
    { label: 'Hỗ trợ', n: s.open, v: '--viz-created' },
    { label: 'Task dự án', n: p.open, v: '--viz-done' },
  ];
  segBar($('#dHeroBar'), heroParts, 'Việc đang chờ bạn');
  $('#dHeroKey').innerHTML = heroParts.map(x => `<span><i style="background:${cssVar(x.v)}"></i>${x.label} <b>${x.n}</b></span>`).join('');

  // 3. Cần chú ý (icon + chữ + số; không có gì thì một dòng bình yên)
  const pmBlocked = p.byStatus['Vướng mắc'] || 0;
  const attn = [
    s.overdue && { cls: 'crit', icon: 'alert', text: 'yêu cầu quá hạn', n: s.overdue, go: 'tasks' },
    p.overdue.length && { cls: 'crit', icon: 'alert', text: 'task dự án quá hạn', n: p.overdue.length, go: 'projects' },
    pmBlocked && { cls: 'crit', icon: 'block', text: 'task đang vướng mắc', n: pmBlocked, go: 'projects' },
    s.stale && { cls: 'warn', icon: 'clock', text: 'ticket đứng yên quá 1 giờ', n: s.stale, go: 'tasks' },
    s.dueToday && { cls: 'warn', icon: 'clock', text: 'yêu cầu đến hạn hôm nay', n: s.dueToday, go: 'tasks' },
    p.dueSoon.length && { cls: 'warn', icon: 'clock', text: 'task dự án đến hạn trong 3 ngày', n: p.dueSoon.length, go: 'projects' },
    m.todayLeft && { cls: 'info', icon: 'cal', text: m.next ? `cuộc họp còn lại · tiếp theo ${m.next.start_at.slice(11, 16)}` : 'cuộc họp còn lại hôm nay', n: m.todayLeft, go: 'meetings' },
    s.syncErrors && { cls: 'crit', icon: 'sync', text: 'việc lỗi đồng bộ easyhrm', n: s.syncErrors, go: 'tasks' },
  ].filter(Boolean);
  $('#dAttention').innerHTML = attn.length
    ? attn.map(a => `<button type="button" class="a ${a.cls}" data-goto="${a.go}">${ICON[a.icon]}<b>${a.n}</b> ${esc(a.text)}</button>`).join('')
    : `<span class="calm">${ICON.ok}Không có việc gì quá hạn hay vướng mắc. Tốt lắm!</span>`;

  // 4. Chỉ số: tile = nhãn · số · so sánh/ghi chú (+ sparkline)
  const diff = s.week.doneThisWeek - s.week.doneLastWeek;
  const kpi = (l, n, d = '', extra = '') => `<div class="kpi"><span class="l">${l}</span><span class="n">${n}</span>${d}${extra}</div>`;
  $('#kpis').innerHTML =
    kpi('Hỗ trợ xong tuần này', s.week.doneThisWeek,
      `<span class="d ${diff > 0 ? 'up' : diff < 0 ? 'down' : ''}">${diff === 0 ? 'bằng tuần trước' : `${diff > 0 ? '▲ +' : '▼ '}${diff} so với tuần trước`}</span>`,
      spark(s.days.map(x => x.done))) +
    kpi('Yêu cầu hỗ trợ đang mở', s.open,
      `<span class="d">${s.byStatus.doing} đang làm · ${s.byStatus.waiting} chờ phản hồi</span>`) +
    kpi('Task dự án đang làm', p.byStatus['Đang làm'] || 0,
      `<span class="d">${p.byStatus['Chờ soát'] || 0} chờ soát · ${p.byStatus['Mới'] || 0} mới</span>`) +
    kpi('Thời gian xử lý trung bình', fmtHours(s.avgResolveHours), '<span class="d">yêu cầu đã xong, 30 ngày qua</span>');

  // 5. Task dự án của bạn: thanh chia theo trạng thái + danh sách theo dự án
  const hasPm = p.open > 0;
  $('#dPmBody').classList.toggle('hidden', !hasPm);
  $('#dPmEmpty').classList.toggle('hidden', hasPm);
  $('#dPmEmpty').innerHTML = p.me
    ? '<b>Không còn task dự án nào đang mở</b>Mọi task được giao cho bạn đã hoàn thành.'
    : '<b>Chưa đọc được task dự án</b>Mở tab Dự án để app lấy dữ liệu từ easyhrm.';
  if (hasPm) {
    const parts = PM_ORDER.map(o => ({ label: o.key, n: p.byStatus[o.key] || 0, v: o.v, cls: o.cls }));
    segBar($('#dPmBar'), parts, 'Task dự án đang mở theo trạng thái');
    $('#dPmLegend').innerHTML = parts.filter(x => x.n).map(x => `<li><i class="sw ${x.cls}"></i>${x.label}<b>${x.n}</b></li>`).join('');
    const shown = p.projects.slice(0, 6);
    $('#dPmProjNote').textContent = `· đã xong / được giao`;
    $('#dPmProjects').innerHTML = shown.map((x, i) => `<li tabindex="0" data-cid="${x.customer_id}" title="${esc(x.name)}: còn ${x.open} task đang mở">
        <span class="nm">${esc(x.name)}${x.blocked ? `<em>${x.blocked} vướng mắc</em>` : ''}</span>
        <span class="meter" role="img" aria-label="Đã xong ${x.done} trên ${x.total}"><i style="width:${(x.done / x.total) * 100}%;animation-delay:${i * 60}ms"></i></span>
        <span class="fig"><b>${x.done}</b>/${x.total}</span>
      </li>`).join('')
      + (p.projects.length > shown.length ? `<li class="more">và ${p.projects.length - shown.length} dự án khác còn task mở</li>` : '');
  }

  // 6. Hỗ trợ 14 ngày qua
  drawTrend(s.days);

  // 7. Cần xử lý sớm: hỗ trợ quá hạn / hôm nay + task dự án quá hạn / sắp đến hạn
  const due = open.filter(t => t.status !== 'done' && t.due_date && t.due_date <= today())
    .map(t => ({ id: t.id, title: t.title, due: t.due_date, src: 'Hỗ trợ' }));
  const pmDue = [...p.overdue, ...p.dueSoon].map(t => ({ cid: t.customer_id, title: t.title, due: t.due_date, src: t.project }));
  const all = [...due, ...pmDue].sort((a, b) => a.due.localeCompare(b.due)).slice(0, 8);
  $('#dueList').innerHTML = all.length
    ? all.map(t => `<div class="it" ${t.id ? `data-id="${t.id}"` : `data-cid="${t.cid}"`}><span><span class="src">${esc(t.src)}</span>${esc(t.title)}</span>
        <span class="d ${t.due < today() ? '' : 'soon'}">${t.due < today() ? 'Quá hạn ' : t.due === today() ? 'Hôm nay ' : 'Hạn '}${fmtDate(t.due)}</span></div>`).join('')
    : '<div class="empty small-empty">Không có việc nào quá hạn hay sắp đến hạn. Tốt lắm!</div>';

  // 8. Khách hàng nhiều việc mở nhất (một tông, lớn nhất trước)
  const top = s.topCustomers;
  const topMax = Math.max(1, ...top.map(c => c.n));
  $('#topCustomers').innerHTML = top.length
    ? top.map((c, i) => `<div class="row" title="${esc(c.customer)}: ${c.n} việc đang mở"><span class="nm">${esc(c.customer)}</span>
        <span class="bar-line"><i style="width:calc((100% - 28px) * ${c.n / topMax});animation-delay:${i * 60}ms"></i><b>${c.n}</b></span></div>`).join('')
    : '<div class="empty small-empty">Chưa có yêu cầu hỗ trợ nào đang mở.</div>';

  $('#cronInfo').textContent = `Lịch nhắc: ${describeCron(st.reminderCron)}`
    + (st.ui?.checkedAt ? ` · Kiểm tra giao diện easyhrm: ${st.ui.ok ? 'ổn' : 'có lỗi'} lúc ${new Date(st.ui.checkedAt).toLocaleString('vi-VN', { hour: '2-digit', minute: '2-digit', day: '2-digit', month: '2-digit' })}` : '')
    + (st.ui?.fallback?.length ? ` (đang dùng cách đọc dự phòng: ${st.ui.fallback.join(', ')})` : '');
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
// Đổi cỡ cửa sổ → vẽ lại biểu đồ theo bề rộng mới
let trendResize;
addEventListener("resize", () => { clearTimeout(trendResize); trendResize = setTimeout(() => { if (view === "dashboard" && drawTrend.last) drawTrend(drawTrend.last); }, 150); });
const gotoView = v => document.querySelector(`.tab[data-view="${v}"]`)?.click();
$('#view-dashboard').addEventListener('click', e => {
  const go = e.target.closest('[data-goto]');
  if (go) return gotoView(go.dataset.goto);
  const it = e.target.closest('#dueList .it');
  if (it?.dataset.id) return openDetail(Number(it.dataset.id));
  const proj = e.target.closest('[data-cid]');
  if (proj) { gotoView('projects'); window.openPmFromDashboard?.(Number(proj.dataset.cid)); }
});
$('#dPmProjects').addEventListener('keydown', e => {
  if ((e.key === 'Enter' || e.key === ' ') && e.target.dataset.cid) { e.preventDefault(); e.target.click(); }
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
  document.body.dataset.view = view;
  document.querySelectorAll('.tab').forEach(x => x.classList.toggle('active', x === t));
  document.querySelectorAll('.view').forEach(v => v.classList.toggle('hidden', v.id !== 'view-' + view));
  refresh();
}));

function refresh() {
  updateGreeting();
  window.loadAlerts?.();
  if (view === 'projects') return window.loadPm?.();
  if (view === 'meetings') return window.loadMeetings?.();
  if (view === 'team') return window.loadTeam?.();
  return view === 'tasks' ? loadTasks() : loadDashboard();
}

async function pollStatus() {
  try {
    const st = await api('/api/status');
    const b = $('#syncBadge');
    const paused = st.ui && !st.ui.ok;
    b.querySelector('span').textContent = st.running ? 'Đang đồng bộ…'
      : paused ? 'Tạm dừng đồng bộ'
      : st.lastError ? 'Lỗi đồng bộ'
      : st.lastRun ? `Đã đồng bộ ${new Date(st.lastRun).toLocaleTimeString('vi-VN', { hour: '2-digit', minute: '2-digit' })}` : 'Sẵn sàng';
    b.className = 'sync' + (st.running ? ' busy' : paused || st.lastError ? ' err' : '');
    b.title = st.lastError || 'Trạng thái đồng bộ lên hotro.easyhrm.vn';
    if (st.running !== pollStatus.wasRunning && !dlg.open) refresh();
    pollStatus.wasRunning = st.running;
    renderPull(st);
    renderUiHealth(st.ui);
    setAiAvailable(st.ai);
  } catch { /* server tắt hoặc chưa đăng nhập */ }
}

// easyhrm đổi giao diện → app tạm dừng đồng bộ (không ghi sai), việc vẫn lưu trong app, tự chạy lại khi kiểm tra đạt
let uiCheckClicked = false;
function renderUiHealth(ui) {
  const el = $('#uiBanner');
  if (!ui || ui.ok) { el.classList.add('hidden'); uiCheckClicked = false; return; }
  const steps = ui.failed.map(f => f.name).join(', ');
  const at = ui.checkedAt ? new Date(ui.checkedAt).toLocaleTimeString('vi-VN', { hour: '2-digit', minute: '2-digit' }) : '';
  el.innerHTML = `<b>easyhrm vừa đổi giao diện — đồng bộ đang tạm dừng.</b>
    <span class="why">Bước chưa chạy được: ${esc(steps)}${at ? ` (kiểm tra lúc ${at})` : ''}. Việc bạn tạo/sửa vẫn được lưu trong app và sẽ tự đẩy lên khi easyhrm ổn.</span>
    <button class="btn small" id="uiRecheck" ${ui.checking || uiCheckClicked ? 'disabled' : ''}>${ui.checking ? 'Đang kiểm tra…' : 'Kiểm tra lại'}</button>`;
  el.title = ui.failed.map(f => `${f.name}: ${f.detail || ''}`).join('\n');
  el.classList.remove('hidden');
  $('#uiRecheck').addEventListener('click', async () => {
    uiCheckClicked = true;
    $('#uiRecheck').disabled = true;
    $('#uiRecheck').textContent = 'Đang kiểm tra…';
    await api('/api/easyhrm/check', { method: 'POST' }).catch(() => {});
    setTimeout(() => { uiCheckClicked = false; }, 2 * 60_000);
  });
}

// ---------- Đăng nhập ----------
let pollTimer;
let liveSource = null; // kênh nhận nội dung từ phím tắt (startLive)
function showLogin() {
  clearInterval(pollTimer);
  liveSource?.close();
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
  return `${times}${{ '1-5': ', thứ 2 – thứ 6', '1-6': ', thứ 2 – thứ 7', '*': ' mỗi ngày' }[dow] || ''}`;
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

// Bấm thông báo đẩy → mở đúng chỗ: /#open=<view>:<id>[:r]
function openFromHash(hash) {
  const m = /^#open=(.+)$/.exec(hash || '');
  if (!m) return;
  history.replaceState(null, '', location.pathname + location.search);
  const [v, id, r] = decodeURIComponent(m[1]).split(':');
  if (!['tasks', 'projects', 'meetings', 'dashboard'].includes(v)) return;
  if (v === 'meetings' || v === 'dashboard') return document.querySelector(`.tab[data-view="${v}"]`)?.click();
  if (/^\d+$/.test(id || '')) window.goToAlert?.(v, id, r === 'r');
}
addEventListener('hashchange', () => openFromHash(location.hash));
navigator.serviceWorker?.addEventListener('message', e => { if (e.data?.type === 'open') { window.focus(); openFromHash(e.data.hash); } });

function showApp(me) {
  $('#whoami').textContent = me.username;
  $('#tabTeam').classList.toggle('hidden', !me.manager);
  updateGreeting();
  $('#loginScreen').classList.add('hidden');
  $('#app').classList.remove('hidden');
  showAlert('');
  refresh();
  loadProjects();
  setDest(dest);
  window.startAlerts?.();
  loadCustomerList();
  applyCompose();
  startLive();
  openFromHash(location.hash);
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
  await window.pushLogout?.(); // thiết bị này thôi nhận thông báo của tài khoản vừa đăng xuất
  await api('/api/auth/logout', { method: 'POST' }).catch(() => {});
  showLogin();
});

// ---------- Tạo yêu cầu từ nội dung vừa copy (Zalo…) — phím tắt Ctrl+Shift+H, xem scripts/zalo-hotkey.ps1 ----------
// Mã nháp đến từ: /#compose=<mã> (mở bằng trình duyệt) hoặc /?compose=web+helpdesk:<mã> (mở bằng app đã cài)
const usedCompose = new Set(); // mã đã dùng (cùng 1 lần mở có thể đến từ cả URL lẫn launchQueue)
function takeComposeId(href = location.href) {
  const u = new URL(href);
  const raw = u.hash.startsWith('#compose=') ? u.hash.slice(9) : u.searchParams.get('compose') || '';
  const m = /([a-f0-9]{24})$/.exec(raw);
  if (!m || usedCompose.has(m[1])) return false;
  try { sessionStorage.setItem('hn.compose', m[1]); } catch { /* bỏ qua */ }
  if (href === location.href) history.replaceState(null, '', location.pathname);
  return true;
}
takeComposeId(); // giữ lại qua bước đăng nhập nếu chưa đăng nhập
const appVisible = () => !$('#app').classList.contains('hidden');
window.addEventListener('hashchange', () => { if (takeComposeId() && appVisible()) applyCompose(); });
// App đã cài đang mở sẵn → Chrome đưa cửa sổ lên trước và chuyển link vào đây (launch_handler: focus-existing)
if ('launchQueue' in window) {
  window.launchQueue.setConsumer(p => { if (p.targetURL && takeComposeId(p.targetURL) && appVisible()) applyCompose(); });
}

// ---------- Đoán tên khách hàng từ nội dung (1. MST  2. tên đã biết  3. cụm "Công ty / Bệnh viện …") ----------
// So khớp không phân biệt hoa thường, có dấu hay không dấu
const fold = s => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[đĐ]/g, 'd')
  .toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
// Tiền tố chung, bỏ đi để lấy phần tên riêng: "BỆNH VIỆN ĐA KHOA BÌNH CHÁNH" → "binh chanh"
const GENERIC = /^(benh vien|bv|bvdk|bvđk|da khoa|dk|khu vuc|kv|thanh pho|tp|quoc te|cong ty|cty|ct|tnhh|co phan|cp|tap doan|chi nhanh|trung tam y te|ttyt|trung tam|phong kham|pk|nha thuoc|truong)\s+/;
function coreName(name) {
  let s = fold(name);
  for (let i = 0; i < 8; i++) { const t = s.replace(GENERIC, ''); if (t === s) break; s = t; }
  return s;
}
// MST: chỉ lấy khi có chữ "MST / mã số thuế" đứng trước, hoặc dạng 10 số-3 số (tránh nhầm số điện thoại)
const MST_RE = /(?:mst|m[ãa] s[ốo] thu[ếe]|tax code)\s*(?:là|:|\.|-)?\s*(\d{10}(?:-\d{3})?)(?!\d)|(?<!\d)(\d{10}-\d{3})(?!\d)/giu;
const findMsts = text => [...String(text || '').matchAll(MST_RE)].map(m => m[1] || m[2]);

let customerNames = [];           // để gợi ý khi gõ
let customerKeys = [];            // [{ name, key }] — key là tên đầy đủ hoặc phần tên riêng (đã bỏ dấu)
let mstCustomer = new Map();      // MST → khách hàng (học từ các ticket đã tạo)
async function loadCustomerList() {
  const [tasks, projects] = await Promise.all([api('/api/tasks').catch(() => []), api('/api/pm/projects').catch(() => [])]);
  const names = new Map(); // tên đã bỏ dấu → tên hiển thị (ưu tiên cách bạn đã từng gõ)
  mstCustomer = new Map();
  for (const t of [...tasks].reverse()) { // ticket mới nhất ghi đè
    if (!t.customer) continue;
    if (!names.has(fold(t.customer))) names.set(fold(t.customer), t.customer);
    for (const m of findMsts(`${t.title} ${t.description || ''}`)) mstCustomer.set(m, t.customer);
  }
  for (const p of projects) {
    const n = String(p.name || '').split(' - ')[0].trim(); // "BV ĐK TP QUẢNG NINH - Làm hồ sơ thầu" → bỏ phần sau
    if (n && !names.has(fold(n))) names.set(fold(n), n);
  }
  customerNames = [...names.values()];
  customerKeys = customerNames.flatMap(name => {
    const full = fold(name), core = coreName(name);
    // phần tên riêng phải đủ dài để không khớp nhầm (vd. "city")
    return [{ name, key: full }, ...(core !== full && core.length >= 5 ? [{ name, key: core }] : [])];
  }).filter(k => k.key.length >= 3);
  $('#customerList').innerHTML = customerNames.map(c => `<option value="${esc(c)}"></option>`).join('');
  return customerNames;
}

// 3. Cụm tên tổ chức ngay trong tin: "bên Cty TNHH Minh Phát không xuất được…" → "Cty TNHH Minh Phát"
const ORG_PREFIX = /(?<![\p{L}\d])(công ty|cty|bệnh viện|bvđk|bv|trung tâm y tế|ttyt|phòng khám|nhà thuốc)\s+/iu;
const STOP_WORDS = new Set('không ko k bị cần đang muốn báo gửi có đã chưa em anh chị nhờ hỏi xin lỗi vẫn mới thì là ạ nhé với và nhưng vì do của bên đó này ở tại cho được'.split(' '));
function orgFromText(text) {
  const m = ORG_PREFIX.exec(text);
  if (!m) return '';
  const words = [];
  for (const w of text.slice(m.index + m[0].length).split(/\s+/)) {
    const clean = w.replace(/[,.;:!?()"“”]+$/, '');
    if (!clean || STOP_WORDS.has(clean.toLowerCase())) break;
    words.push(clean);
    if (clean !== w || words.length >= 8) break; // gặp dấu câu thì dừng
  }
  return words.length ? `${m[1].charAt(0).toUpperCase()}${m[1].slice(1)} ${words.join(' ')}` : '';
}

// Tiêu đề easyhrm = "Khách hàng - Công việc" → bỏ tên khách khỏi câu công việc cho khỏi lặp
// "BV Nhà Bè báo lỗi in phiếu thu" + khách "BỆNH VIỆN ĐA KHOA NHÀ BÈ" → "Báo lỗi in phiếu thu"
const LEAD_WORDS = new Set('ben o tai cua bv bvdk benh vien da khoa dk cty cong ty tnhh cp co phan pk phong kham ttyt'.split(' '));
function stripCustomer(title, name) {
  const keys = new Set([fold(name), coreName(name)].filter(k => k.length >= 3));
  const words = title.split(/\s+/);
  const fw = words.map(fold);
  for (let i = 0; i < words.length; i++) {
    for (let j = i + 1; j <= Math.min(words.length, i + 12); j++) {
      if (!keys.has(fw.slice(i, j).filter(Boolean).join(' '))) continue;
      let start = i;
      while (start > 0 && LEAD_WORDS.has(fw[start - 1])) start--;
      const rest = [...words.slice(0, start), ...words.slice(j)].join(' ').replace(/^[\s,.;:–-]+/, '').trim();
      return rest.length >= 4 ? rest.charAt(0).toUpperCase() + rest.slice(1) : title;
    }
  }
  return title;
}

/** Trả về { name, why } — why để báo cho người dùng biết vì sao đoán như vậy. */
function guessCustomer(text) {
  for (const m of findMsts(text)) if (mstCustomer.has(m)) return { name: mstCustomer.get(m), why: `theo MST ${m}` };
  const t = ` ${fold(text)} `;
  const hit = customerKeys.filter(k => t.includes(` ${k.key} `)).sort((a, b) => b.key.length - a.key.length)[0];
  if (hit) return { name: hit.name, why: 'theo tên khách hàng đã có' };
  const org = orgFromText(text);
  if (org) return { name: org, why: 'lấy từ nội dung tin' };
  return { name: '', why: '' };
}

// Bỏ dòng giờ/ngày, lời chào ("Dạ", "Chào em", "Anh Minh ơi"…), lấy câu đầu làm tên công việc
const TIME_LINE = /^(\d{1,2}:\d{2}(\s*(SA|CH|AM|PM))?|hôm nay|hôm qua|\d{1,2}\/\d{1,2}(\/\d{2,4})?)$/i;
const GREET = /^(dạ|vâng|xin chào|chào|hi|hello|alo|ạ)(\s+(anh|chị|em|bạn|ad|admin|a|c|e))?(?=[\s,.!:]|$)[\s,.!:]*/iu;
const CALL = /^(anh|chị|em|bạn|ad|admin|a|c|e)(\s+\p{L}+)?\s+ơi(?=[\s,.!:]|$)[\s,.!:]*/iu;
function guessTitle(text) {
  const lines = text.split(/\r?\n/).map(x => x.trim()).filter(x => x && !TIME_LINE.test(x));
  for (const line of lines) {
    let s = line;
    for (let i = 0; i < 5; i++) {
      const t = s.replace(GREET, '').replace(CALL, '');
      if (t === s) break;
      s = t;
    }
    if (s.length < 4) continue;
    const sentence = s.split(/(?<=[.?!])\s/)[0];
    if (sentence.length >= 15) s = sentence;
    s = s.replace(/[.?!…\s]+$/, '');
    if (s.length > 90) s = s.slice(0, 90).replace(/\s+\S*$/, '');
    return s.charAt(0).toUpperCase() + s.slice(1);
  }
  return '';
}

async function applyCompose() {
  let id = null;
  try { id = sessionStorage.getItem('hn.compose'); sessionStorage.removeItem('hn.compose'); } catch { /* bỏ qua */ }
  if (!id || usedCompose.has(id)) return;
  usedCompose.add(id);
  document.querySelector('.tab[data-view="tasks"]')?.click();
  setDest('helpdesk');
  let text;
  try { ({ text } = await api('/api/compose/' + id)); } catch (e) { quickInfo(e.message, true); return; }
  await fillCompose(text);
  // Cửa sổ đang nằm dưới (tab ẩn) → nhắc bằng thông báo, bấm vào là nhảy tới form
  if (document.hidden && 'Notification' in window && Notification.permission === 'granted') {
    const n = new Notification('Helpdesk Notes — đã điền form yêu cầu', { body: text.slice(0, 120), icon: '/icons/icon-192.png', tag: 'compose' });
    n.onclick = () => { window.focus(); n.close(); };
  }
}

/** Điền form "Yêu cầu hỗ trợ" từ nội dung đã copy: tiêu đề = câu đầu, mô tả = toàn bộ, đoán khách hàng. */
async function fillCompose(text) {
  text = String(text || '').trim();
  if (!text) return;
  document.querySelector('.tab[data-view="tasks"]')?.click();
  setDest('helpdesk');
  await loadCustomerList();
  const f = $('#quickForm');
  f.title.value = guessTitle(text);
  f.description.value = text;
  const g = guessCustomer(text);
  f.customer.value = g.name; // nội dung mới → khách hàng theo nội dung mới (để trống nếu không đoán được)
  if (g.name) f.title.value = stripCustomer(f.title.value, g.name);
  updateTitlePreview();
  quickInfo(g.name
    ? `Đã điền từ nội dung vừa copy — khách hàng đoán ${g.why}, kiểm tra lại rồi bấm Lưu.`
    : 'Đã điền từ nội dung vừa copy — chưa đoán được khách hàng, nhập Khách hàng rồi bấm Lưu.');
  window.focus();
  f.scrollIntoView({ block: 'start', behavior: 'smooth' });
  (f.customer.value.trim() ? f.title : f.customer).focus();
  aiFill({ text }); // có AI → đọc lại kỹ hơn, điền đè các ô bạn chưa sửa
}

// ---------- AI (SDS-AI nội bộ của công ty): đọc tin nhắn / ảnh chụp đoạn chat → điền form ----------
let aiOn = false; // bật khi server có SDS_AI_KEY (cập nhật từ /api/status)
let aiSeq = 0;
let aiPending = Promise.resolve(); // lượt gọi AI đang chạy
function setAiAvailable(on) {
  aiOn = !!on;
  $('#aiFillBtn').classList.toggle('hidden', !aiOn);
}

/** Ảnh → data URL gửi cho AI: thu nhỏ cạnh dài về ≤ 1600px; ảnh nhỏ giữ PNG cho chữ nét. */
async function imageToDataUrl(file) {
  const bmp = await createImageBitmap(file);
  const scale = Math.min(1, 1600 / Math.max(bmp.width, bmp.height));
  if (scale === 1 && file.size < 1_500_000 && /png|jpeg|webp/.test(file.type)) {
    return new Promise((ok, fail) => { const r = new FileReader(); r.onload = () => ok(r.result); r.onerror = fail; r.readAsDataURL(file); });
  }
  const c = document.createElement('canvas');
  c.width = Math.round(bmp.width * scale); c.height = Math.round(bmp.height * scale);
  c.getContext('2d').drawImage(bmp, 0, 0, c.width, c.height);
  return c.toDataURL('image/jpeg', 0.88);
}

/** Tên khách AI đọc được → khớp danh sách đã có (theo MST, tên đầy đủ, phần tên riêng). */
function matchCustomer(r) {
  if (r.mst && mstCustomer.has(r.mst)) return { name: mstCustomer.get(r.mst), why: `theo MST ${r.mst}`, known: true };
  if (!r.customer) return { name: '', why: '', known: false };
  const full = fold(r.customer), core = coreName(r.customer);
  const hit = customerKeys.find(k => k.key === full) || (core.length >= 5 && customerKeys.find(k => k.key === core));
  if (hit) return { name: hit.name, why: 'khớp khách hàng đã có', known: true };
  const g = guessCustomer(r.customer);
  if (g.name && g.why === 'theo tên khách hàng đã có') return { name: g.name, why: 'khớp khách hàng đã có', known: true };
  return { name: r.customer, why: 'AI đọc từ nội dung', known: false };
}

/**
 * Gửi tin nhắn và/hoặc ảnh cho AI rồi điền form. Chỉ điền đè những ô bạn chưa sửa trong lúc AI đang đọc.
 * Tin nhắn chữ: mô tả giữ nguyên tin gốc. Chỉ có ảnh: mô tả = nội dung AI đọc được từ ảnh.
 */
async function aiFill({ text = '', files = [] } = {}) {
  if (!aiOn) return;
  const f = $('#quickForm');
  const btn = $('#aiFillBtn');
  const seq = ++aiSeq;
  const before = { title: f.title.value, customer: f.customer.value, description: f.description.value, priority: f.priority.value };
  btn.disabled = true;
  btn.textContent = 'AI đang đọc…';
  quickInfo(files.length ? 'AI đang đọc ảnh…' : 'AI đang đọc tin nhắn…');
  try {
    const images = await Promise.all(files.slice(0, 3).map(imageToDataUrl));
    // Server chỉ cho mỗi người 1 lượt AI cùng lúc → chờ lượt trước xong (kết quả cũ sẽ bị bỏ qua)
    await aiPending.catch(() => {});
    if (seq !== aiSeq) return;
    const req = api('/api/ai/ticket', { method: 'POST', body: { text, images } });
    aiPending = req;
    const [r] = await Promise.all([req, customerKeys.length ? null : loadCustomerList()]);
    if (seq !== aiSeq) return; // đã có lượt đọc mới hơn
    const same = k => f[k].value === before[k];
    const c = matchCustomer(r);
    // Khách đã đoán chắc chắn (MST / tên đã có) thì giữ, trừ khi AI cũng khớp được khách đã có
    if (same('customer') && c.name && (c.known || !customerNames.includes(f.customer.value))) f.customer.value = c.name;
    if (same('title') && r.title) f.title.value = stripCustomer(r.title, f.customer.value);
    if (same('priority')) f.priority.value = r.priority;
    if (same('description') && files.length && !text) {
      const fromImg = ['[AI đọc từ ảnh — có thể sai vài chữ, đối chiếu ảnh đính kèm]', r.transcript || r.summary, r.mst && !(r.transcript || '').includes(r.mst) ? `MST: ${r.mst}` : '', r.contact ? `Liên hệ: ${r.contact}` : '']
        .filter(Boolean).join('\n');
      f.description.value = f.description.value.trim() ? `${f.description.value.trim()}\n\n${fromImg}` : fromImg;
    }
    updateTitlePreview();
    quickInfo(`AI đã điền form (${r.cached ? 'dùng lại kết quả vừa đọc' : `${(r.ms / 1000).toFixed(1)} giây`})${f.customer.value ? (c.why ? ` — khách hàng ${c.why}` : '') : ' — chưa rõ khách hàng, nhập Khách hàng'}. Kiểm tra lại rồi bấm Lưu.`);
  } catch (e) {
    if (seq === aiSeq) quickInfo(`AI chưa đọc được: ${e.message}. Form vẫn điền theo cách thường.`, true);
  } finally {
    if (seq === aiSeq) { btn.disabled = false; btn.textContent = 'Đọc bằng AI'; }
  }
}
$('#aiFillBtn').addEventListener('click', () => {
  const f = $('#quickForm');
  const text = f.description.value.trim();
  const files = pendingImgs.map(p => p.file);
  if (!text && !files.length) return quickInfo('Dán tin nhắn vào Mô tả hoặc dán ảnh chụp đoạn chat trước, rồi bấm Đọc bằng AI.', true);
  aiFill({ text, files });
});
/** Dán ảnh khi form đang trống → coi là ảnh chụp đoạn chat, cho AI đọc luôn. */
function aiOnPastedImages(imgs) {
  const f = $('#quickForm');
  if (aiOn && !f.title.value.trim() && !f.description.value.trim()) aiFill({ files: imgs });
}

// Trên mọi máy (không cần cài gì): đang ở app/tab Helpdesk Notes → Ctrl+Shift+H lấy nội dung clipboard
document.addEventListener('keydown', async e => {
  if (!(e.ctrlKey && e.shiftKey && !e.altKey && e.code === 'KeyH') || !appVisible()) return;
  e.preventDefault();
  try {
    const text = await navigator.clipboard.readText();
    if (text.trim()) fillCompose(text);
    else quickInfo('Clipboard đang trống — copy tin nhắn trước rồi bấm lại.', true);
  } catch {
    quickInfo('Trình duyệt chưa cho đọc clipboard — bấm Ctrl+V để dán nội dung.', true);
  }
});
// …hoặc Ctrl+V ở bất kỳ đâu ngoài ô nhập: chữ → điền form, ảnh → đính kèm
document.addEventListener('paste', e => {
  if (e.defaultPrevented || !appVisible() || e.target.closest?.('input, textarea, select, [contenteditable]')) return;
  if ($('dialog[open]')) return; // đang mở hộp thoại chi tiết
  const imgs = imagesFromClipboard(e);
  const text = e.clipboardData?.getData('text/plain') || '';
  if (!imgs.length && !text.trim()) return;
  e.preventDefault();
  if (text.trim()) fillCompose(text);
  if (imgs.length) {
    document.querySelector('.tab[data-view="tasks"]')?.click();
    setDest('helpdesk');
    addPending(imgs);
    if (!text.trim()) aiOnPastedImages(imgs);
  }
});

// Nhận nội dung từ phím tắt trên máy chạy server (scripts/zalo-hotkey.ps1) ngay trong cửa sổ đang mở
// (liveSource khai báo cạnh pollTimer)
function startLive() {
  liveSource?.close();
  if (!('EventSource' in window)) return;
  liveSource = new EventSource('/api/events');
  liveSource.addEventListener('compose', ev => {
    try {
      const { id } = JSON.parse(ev.data);
      if (!/^[a-f0-9]{24}$/.test(id) || usedCompose.has(id)) return;
      sessionStorage.setItem('hn.compose', id);
    } catch { return; }
    applyCompose();
  });
}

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
