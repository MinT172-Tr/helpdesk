// Chuông cảnh báo + số trên taskbar + thông báo trình duyệt — dùng chung $, api, esc, view, openDetail từ app.js
const LEVEL_LABEL = { critical: 'Quan trọng', warning: 'Cần nhắc', info: 'Hôm nay' };
const canNotify = 'Notification' in window && window.isSecureContext;
const canPush = canNotify && 'serviceWorker' in navigator && 'PushManager' in window;
let alertTimer = null;
let lastAlerts = null;
let pushOn = false; // thiết bị này đã đăng ký thông báo đẩy với server → server tự nhắc, trang không tự hiện nữa (tránh trùng)

// ---------- Thông báo đẩy (Web Push) ----------
const b64ToBytes = s => Uint8Array.from(atob((s + '='.repeat((4 - s.length % 4) % 4)).replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0));
/** Đăng ký thiết bị này với server. interactive: được phép hỏi quyền (chỉ khi người dùng bấm nút). */
async function ensurePush(interactive) {
  if (!canPush) return false;
  if (Notification.permission === 'default' && interactive) await Notification.requestPermission().catch(() => {});
  if (Notification.permission !== 'granted') return false;
  try {
    const reg = await navigator.serviceWorker.ready;
    const { key } = await api('/api/push/key');
    let sub = await reg.pushManager.getSubscription();
    // Khoá server đổi (vd. chuyển server không mang theo khoá) → đăng ký lại
    if (sub && sub.options?.applicationServerKey) {
      const cur = new Uint8Array(sub.options.applicationServerKey), want = b64ToBytes(key);
      if (cur.length !== want.length || cur.some((b, i) => b !== want[i])) { await sub.unsubscribe().catch(() => {}); sub = null; }
    }
    // Lần đăng ký đầu trên trình duyệt mới đôi khi treo (Chrome đang kết nối dịch vụ đẩy) → chờ tối đa 10 giây rồi gọi lại
    const tries = [];
    for (let i = 0; i < 3 && !sub; i++) {
      const p = reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64ToBytes(key) });
      tries.push(p);
      sub = await Promise.race([p, new Promise(ok => setTimeout(() => ok(null), 10_000))]);
    }
    if (!sub) throw new Error('trình duyệt chưa đăng ký được thông báo đẩy');
    // Lượt bị treo có thể xong muộn với địa chỉ nhận khác → luôn báo server địa chỉ hiện tại của trình duyệt
    const report = async () => {
      const cur = await reg.pushManager.getSubscription();
      if (cur) await api('/api/push/subscribe', { method: 'POST', body: { sub: cur.toJSON() } });
    };
    tries.forEach(p => p.then(() => setTimeout(() => report().catch(() => {}), 500), () => {}));
    await report();
    pushOn = true;
  } catch (e) {
    console.warn('[push]', e.message);
    pushOn = false;
  }
  refreshPermButton();
  return pushOn;
}
// Đăng xuất: thiết bị này thôi nhận thông báo của tài khoản cũ (đăng nhập lại sẽ tự đăng ký cho người mới)
window.pushLogout = async () => {
  if (!canPush) return;
  try {
    const sub = await (await navigator.serviceWorker.ready).pushManager.getSubscription();
    if (sub) await api('/api/push/unsubscribe', { method: 'POST', body: { endpoint: sub.endpoint } });
  } catch { /* bỏ qua */ }
  pushOn = false;
};

// Dải mời bật thông báo (ẩn 3 ngày khi bấm "Để sau")
function refreshNudge() {
  const later = store2.get('pushNudgeLater');
  const show = canPush && Notification.permission === 'default' && !(later && Date.now() - later < 3 * 86400_000);
  $('#pushNudge').classList.toggle('hidden', !show);
}
async function turnOnPush() {
  const ok = await ensurePush(true);
  refreshNudge();
  if (ok) {
    await api('/api/push/test', { method: 'POST' }).catch(() => {});
    store2.set('notified', null);
  } else if (canNotify && Notification.permission === 'granted') {
    new Notification('Đã bật thông báo Helpdesk Notes', { body: 'Thông báo hiện khi app đang mở.', icon: '/icons/icon-192.png' });
  } else if (Notification.permission === 'denied') {
    alert('Trình duyệt đang chặn thông báo của trang này.\nBấm biểu tượng ổ khoá cạnh địa chỉ trang → Thông báo → Cho phép, rồi tải lại trang.');
  }
}
$('#pushNudgeOn').addEventListener('click', turnOnPush);
$('#pushNudgeLater').addEventListener('click', () => { store2.set('pushNudgeLater', Date.now()); refreshNudge(); });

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
  if (!canNotify || Notification.permission !== 'granted' || pushOn) return; // đã bật thông báo đẩy → server nhắc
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
  const need = canNotify && (Notification.permission === 'default' || (canPush && Notification.permission === 'granted' && !pushOn));
  b.classList.toggle('hidden', !need);
  $('#bellNote').textContent = canNotify && Notification.permission === 'denied'
    ? 'Thông báo đang bị chặn — bấm ổ khoá cạnh địa chỉ trang → Thông báo → Cho phép'
    : pushOn ? 'Đã bật thông báo trên thiết bị này — nhắc cả khi đã tắt app'
    : 'Nhắc tự động 8:15 và 17:15 hằng ngày';
}
$('#notifPerm').addEventListener('click', turnOnPush);

// Cập nhật mỗi phút khi app đang mở
function startAlerts() {
  loadAlerts();
  refreshPermButton();
  refreshNudge();
  if (canPush && Notification.permission === 'granted') ensurePush(false); // đã cho phép từ trước → tự đăng ký thiết bị cho người đang đăng nhập
  clearInterval(alertTimer);
  alertTimer = setInterval(loadAlerts, 60_000);
}
window.startAlerts = startAlerts;
