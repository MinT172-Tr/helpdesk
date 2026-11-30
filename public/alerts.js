// Chuông cảnh báo + số trên taskbar + thông báo trình duyệt — dùng chung $, api, esc, view, openDetail từ app.js
const LEVEL_LABEL = { critical: 'Quan trọng', warning: 'Cần nhắc', info: 'Hôm nay' };
const canNotify = 'Notification' in window && window.isSecureContext;
let alertTimer = null;
let lastAlerts = null;

const store2 = {
  get(k) { try { return JSON.parse(localStorage.getItem('hn.' + k) || 'null'); } catch { return null; } },
  set(k, v) { try { localStorage.setItem('hn.' + k, JSON.stringify(v)); } catch { /* bỏ qua */ } },
};

async function loadAlerts() {
  let a;
  try { a = await api('/api/alerts'); } catch { return; }
  lastAlerts = a;
  const n = a.critical + a.warning;
  const btn = $('#bellBtn');
  const cnt = $('#bellCount');
  cnt.textContent = n > 99 ? '99+' : String(n);
  cnt.classList.toggle('hidden', !n);
  btn.classList.toggle('has-critical', a.critical > 0);
  btn.setAttribute('aria-label', n ? `Cảnh báo: ${a.critical} quan trọng, ${a.warning} cần nhắc` : 'Cảnh báo: không có');
  $('#bellSummary').textContent = a.items.length
    ? [a.critical && `${a.critical} quan trọng`, a.warning && `${a.warning} cần nhắc`, a.info && `${a.info} lịch hôm nay`].filter(Boolean).join(' · ')
    : '';
  renderAlertList(a);
  updateTaskbar(n);
  notifyNew(a);
}
window.loadAlerts = loadAlerts;

function renderAlertList(a) {
  if (!a.items.length) { $('#bellList').innerHTML = '<div class="bell-empty">Không có việc tồn đọng. Mọi thứ đang ổn!</div>'; return; }
  let html = '';
  for (const lv of ['critical', 'warning', 'info']) {
    const list = a.items.filter(i => i.level === lv);
    if (!list.length) continue;
    html += `<div class="bell-group ${lv}">${LEVEL_LABEL[lv]} (${list.length})</div>`;
    html += list.map(i => {
      const [first, ...rest] = i.detail.split(' · ');
      return `<button class="alert-item ${lv}" data-view="${i.target.view}" data-id="${i.target.id}"${i.target.reason ? ' data-reason="1"' : ''}>
        <span class="dot" aria-hidden="true"></span>
        <span><span class="at">${esc(i.title)}</span><span class="ad"><b>${esc(first)}</b>${rest.length ? ' · ' + esc(rest.join(' · ')) : ''}</span></span>
      </button>`;
    }).join('');
  }
  $('#bellList').innerHTML = html;
}

// Số trên biểu tượng app ở taskbar (khi đã cài app) + số trên tiêu đề tab
function updateTaskbar(n) {
  document.title = n ? `(${n}) Helpdesk Notes` : 'Helpdesk Notes';
  if ('setAppBadge' in navigator) (n ? navigator.setAppBadge(n) : navigator.clearAppBadge()).catch(() => {});
}

// Thông báo trình duyệt cho cảnh báo mới (mỗi cảnh báo 1 lần/ngày, trên từng thiết bị)
function notifyNew(a) {
  if (!canNotify || Notification.permission !== 'granted') return;
  const today = new Date().toLocaleDateString('en-CA');
  const seen = store2.get('notified');
  const keys = new Set(seen?.day === today ? seen.keys : []);
  const fresh = a.items.filter(i => i.level !== 'info' && !keys.has(i.key));
  if (!fresh.length) return;
  fresh.forEach(i => keys.add(i.key));
  store2.set('notified', { day: today, keys: [...keys] });
  const crit = fresh.filter(i => i.level === 'critical');
  const show = (title, body, tag, target) => {
    const n = new Notification(title, { body, tag, icon: '/icons/icon-192.png', badge: '/icons/icon-192.png', requireInteraction: tag.startsWith('crit') });
    n.onclick = () => { window.focus(); n.close(); if (target) goToAlert(target.view, target.id, target.reason); };
  };
  if (fresh.length <= 3) {
    for (const i of fresh) show(`${i.level === 'critical' ? '‼ Quan trọng' : 'Nhắc nhở'}: ${i.title}`, i.detail, `${i.level === 'critical' ? 'crit' : 'warn'}-${i.key}`, i.target);
  } else {
    show(`${fresh.length} cảnh báo mới${crit.length ? ` (${crit.length} quan trọng)` : ''}`,
      fresh.slice(0, 4).map(i => `• ${i.title} — ${i.detail.split(' · ')[0]}`).join('\n'), `${crit.length ? 'crit' : 'warn'}-sum-${Date.now()}`, null);
  }
}

async function goToAlert(v, id, reason) {
  closeBell();
  const tab = document.querySelector(`.tab[data-view="${v}"]`);
  if (tab && view !== v) tab.click();
  if (v === 'tasks') { await openDetail(Number(id)); if (reason) setTimeout(() => $('#lateReason')?.focus(), 300); }
  else if (v === 'projects') openPmProject(Number(id));
}

// ---------- Mở / đóng bảng ----------
function closeBell() { $('#bellPanel').classList.add('hidden'); $('#bellBtn').setAttribute('aria-expanded', 'false'); }
$('#bellBtn').addEventListener('click', e => {
  e.stopPropagation();
  const p = $('#bellPanel');
  const open = p.classList.toggle('hidden') === false;
  $('#bellBtn').setAttribute('aria-expanded', String(open));
  if (open) { loadAlerts(); refreshPermButton(); }
});
$('#bellList').addEventListener('click', e => {
  const b = e.target.closest('.alert-item');
  if (b) goToAlert(b.dataset.view, b.dataset.id, !!b.dataset.reason);
});
document.addEventListener('click', e => { if (!e.target.closest('.bell-wrap')) closeBell(); });
document.addEventListener('keydown', e => { if (e.key === 'Escape') closeBell(); });

function refreshPermButton() {
  const b = $('#notifPerm');
  b.classList.toggle('hidden', !canNotify || Notification.permission !== 'default');
  if (canNotify && Notification.permission === 'denied') $('#bellNote').textContent = 'Thông báo trình duyệt đang bị chặn — bật lại trong cài đặt trang';
}
$('#notifPerm').addEventListener('click', async () => {
  await Notification.requestPermission().catch(() => {});
  refreshPermButton();
  if (Notification.permission === 'granted') {
    new Notification('Đã bật thông báo Helpdesk Notes', { body: 'Bạn sẽ nhận cảnh báo việc sắp hết hạn trên thiết bị này.', icon: '/icons/icon-192.png' });
    store2.set('notified', null);
    loadAlerts();
  }
});

// Cập nhật mỗi phút khi app đang mở
function startAlerts() {
  loadAlerts();
  refreshPermButton();
  clearInterval(alertTimer);
  alertTimer = setInterval(loadAlerts, 60_000);
}
window.startAlerts = startAlerts;
