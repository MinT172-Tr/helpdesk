// Tab "Lịch họp" — dùng chung $, api, esc từ app.js
const MT_STATUS = { scheduled: 'Đã lên lịch', done: 'Đã họp', cancelled: 'Đã huỷ' };
const DOW = ['CN', 'T2', 'T3', 'T4', 'T5', 'T6', 'T7'];
let weekStart = mondayOf(new Date());
let mtCurrent = null;

function mondayOf(d) {
  const x = new Date(d.getFullYear(), d.getMonth(), d.getDate());
  x.setDate(x.getDate() - ((x.getDay() + 6) % 7));
  return x;
}
const ymd = d => d.toLocaleDateString('en-CA');
const addDays = (d, n) => { const x = new Date(d); x.setDate(x.getDate() + n); return x; };
const nowLocal = () => { const d = new Date(); return `${ymd(d)}T${d.toTimeString().slice(0, 5)}`; };
const dm = s => `${s.slice(8, 10)}/${s.slice(5, 7)}`;
const isUrl = s => /^https?:\/\/\S+$/i.test(s || '');

// ---------- Tạo nhanh ----------
function resetMtForm() {
  const f = $('#mtForm');
  f.reset();
  const d = new Date();
  d.setMinutes(Math.ceil((d.getMinutes() + 1) / 30) * 30, 0, 0); // tròn lên nửa giờ tiếp theo
  f.date.value = ymd(d);
  f.start.value = d.toTimeString().slice(0, 5);
  f.end.value = new Date(d.getTime() + 60 * 60_000).toTimeString().slice(0, 5);
}
function mtInfo(msg, err) { const el = $('#mtInfo'); el.textContent = msg || ''; el.className = 'quick-info' + (err ? ' err' : ''); }

$('#mtForm').start.addEventListener('change', e => {
  // Giữ thời lượng 1 giờ khi đổi giờ bắt đầu (nếu giờ kết thúc đang trước hoặc bằng)
  const f = e.target.form;
  if (!f.end.value || f.end.value <= f.start.value) {
    const [h, m] = f.start.value.split(':').map(Number);
    f.end.value = `${String(Math.min(23, h + 1)).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
  }
});

$('#mtForm').addEventListener('submit', async e => {
  e.preventDefault();
  const f = e.target;
  if (!f.title.value.trim()) { f.title.focus(); return mtInfo('Nhập tiêu đề cuộc họp', true); }
  if (!f.date.value || !f.start.value) return mtInfo('Chọn ngày và giờ bắt đầu', true);
  const body = {
    title: f.title.value, customer: f.customer.value, location: f.location.value, participants: f.participants.value,
    agenda: f.agenda.value, remind_before: f.remind_before.value,
    start_at: `${f.date.value}T${f.start.value}`, end_at: f.end.value ? `${f.date.value}T${f.end.value}` : '',
  };
  const btn = $('#mtSave');
  btn.disabled = true;
  try {
    const m = await api('/api/meetings', { method: 'POST', body });
    weekStart = mondayOf(new Date(m.start_at));
    resetMtForm();
    mtInfo(`Đã lưu: ${m.title} — ${DOW[new Date(m.start_at).getDay()]} ${dm(m.start_at)} lúc ${m.start_at.slice(11)}.`);
    loadMeetings();
    updateGreeting();
  } catch (err) { mtInfo(err.message, true); }
  finally { btn.disabled = false; }
});
['title', 'date', 'start'].forEach(n => $('#mtForm')[n].addEventListener('input', () => $('#mtInfo').classList.contains('err') && mtInfo('')));

// ---------- Tuần ----------
async function loadMeetings() {
  const from = ymd(weekStart);
  const to = ymd(addDays(weekStart, 6));
  const list = await api(`/api/meetings?from=${from}&to=${to}`);
  const thisWeek = ymd(mondayOf(new Date())) === from;
  $('#weekLabel').textContent = thisWeek ? 'Tuần này' : `Tuần ${dm(from)} – ${dm(to)}`;
  const active = list.filter(m => m.status !== 'cancelled');
  $('#weekSub').textContent = `${dm(from)} – ${dm(to)}/${to.slice(0, 4)} · ${active.length ? `${active.length} cuộc họp` : 'chưa có cuộc họp nào'}`;
  renderStrip(list);
  renderAgenda(list);
}
window.loadMeetings = loadMeetings;

function renderStrip(list) {
  const today = ymd(new Date());
  $('#weekStrip').innerHTML = Array.from({ length: 7 }, (_, i) => {
    const d = addDays(weekStart, i);
    const key = ymd(d);
    const n = list.filter(m => m.start_at.startsWith(key) && m.status !== 'cancelled').length;
    return `<button class="day-cell ${key === today ? 'today' : ''} ${n ? 'has' : ''}" data-day="${key}">
      <span class="dw">${DOW[d.getDay()]}</span><span class="dn">${d.getDate()}</span>
      <span class="dc">${n ? `${n} cuộc họp` : '—'}</span>
    </button>`;
  }).join('');
}

function renderAgenda(list) {
  const now = nowLocal();
  const days = [...new Set(list.map(m => m.start_at.slice(0, 10)))];
  if (!days.length) {
    $('#agenda').innerHTML = '<div class="empty"><b>Tuần này trống lịch</b>Thêm cuộc họp ở ô phía trên — app sẽ nhắc trước giờ họp.</div>';
    return;
  }
  $('#agenda').innerHTML = days.map(day => {
    const d = new Date(day + 'T00:00');
    const label = `${['Chủ nhật', 'Thứ Hai', 'Thứ Ba', 'Thứ Tư', 'Thứ Năm', 'Thứ Sáu', 'Thứ Bảy'][d.getDay()]}, ${dm(day)}`;
    return `<section class="agenda-day" id="day-${day}">
      <h3>${label}${day === ymd(new Date()) ? ' · <span class="today-tag">Hôm nay</span>' : ''}</h3>
      <div class="sheet">${list.filter(m => m.start_at.startsWith(day)).map(m => meetingRow(m, now)).join('')}</div>
    </section>`;
  }).join('');
}

function meetingRow(m, now) {
  const end = m.end_at || m.start_at;
  const live = m.status === 'scheduled' && m.start_at <= now && now <= end;
  const past = end < now;
  let tag = '';
  if (m.status === 'cancelled') tag = '<span class="pill">Đã huỷ</span>';
  else if (m.status === 'done') tag = `<span class="pill ok">Đã họp</span>${m.minutes ? '' : ' <span class="pill warn">Chưa ghi biên bản</span>'}`;
  else if (live) tag = '<span class="pill info">Đang diễn ra</span>';
  else if (past) tag = `<span class="pill warn">${m.minutes ? 'Chưa đánh dấu đã họp' : 'Chưa ghi biên bản'}</span>`;
  const loc = m.location
    ? (isUrl(m.location) ? `<a href="${esc(m.location)}" target="_blank" rel="noopener" class="join">Vào phòng họp</a>` : `<span>${esc(m.location)}</span>`)
    : '';
  return `<div class="meeting ${m.status} ${past && m.status === 'scheduled' ? 'past' : ''}" data-mid="${m.id}">
    <div class="m-time"><b>${m.start_at.slice(11)}</b>${m.end_at ? `<span>${m.end_at.slice(11)}</span>` : ''}</div>
    <div class="m-body">
      <div class="t">${m.customer ? `<span class="cust">${esc(m.customer)}</span> – ` : ''}${esc(m.title)}</div>
      <div class="meta">${loc}${m.participants ? `<span>${esc(m.participants)}</span>` : ''}${m.remind_before && m.status === 'scheduled' && !past ? `<span>Nhắc trước ${m.remind_before} phút</span>` : ''}</div>
    </div>
    <div class="m-tag">${tag}</div>
  </div>`;
}

$('#weekStrip').addEventListener('click', e => {
  const c = e.target.closest('.day-cell');
  if (!c) return;
  const sec = document.getElementById('day-' + c.dataset.day);
  if (sec) sec.scrollIntoView({ behavior: 'smooth', block: 'start' });
  else { const f = $('#mtForm'); f.date.value = c.dataset.day; f.title.focus(); mtInfo(`Ngày ${dm(c.dataset.day)} chưa có cuộc họp — nhập để thêm.`); }
});
$('#weekPrev').addEventListener('click', () => { weekStart = addDays(weekStart, -7); loadMeetings(); });
$('#weekNext').addEventListener('click', () => { weekStart = addDays(weekStart, 7); loadMeetings(); });
$('#weekToday').addEventListener('click', () => { weekStart = mondayOf(new Date()); loadMeetings(); });

// ---------- Chi tiết ----------
const mtDlg = $('#mtDetail');
const mtF = $('#mtDetailForm');

$('#agenda').addEventListener('click', async e => {
  if (e.target.closest('a')) return;
  const row = e.target.closest('.meeting');
  if (!row) return;
  mtCurrent = await api(`/api/meetings/${row.dataset.mid}`);
  const m = mtCurrent;
  for (const k of ['title', 'customer', 'location', 'participants', 'agenda', 'minutes', 'status']) mtF[k].value = m[k] ?? '';
  mtF.remind_before.value = String(m.remind_before);
  mtF.date.value = m.start_at.slice(0, 10);
  mtF.start.value = m.start_at.slice(11);
  mtF.end.value = m.end_at ? m.end_at.slice(11) : '';
  const join = $('#mtJoin');
  join.classList.toggle('hidden', !isUrl(m.location));
  if (isUrl(m.location)) join.href = m.location;
  mtDlg.showModal();
});

mtF.addEventListener('submit', async e => {
  e.preventDefault();
  const body = {
    title: mtF.title.value, customer: mtF.customer.value, location: mtF.location.value, participants: mtF.participants.value,
    agenda: mtF.agenda.value, minutes: mtF.minutes.value, status: mtF.status.value, remind_before: mtF.remind_before.value,
    start_at: `${mtF.date.value}T${mtF.start.value}`, end_at: mtF.end.value ? `${mtF.date.value}T${mtF.end.value}` : '',
  };
  // Ghi biên bản cho cuộc họp đã qua → tự đánh dấu "Đã họp"
  if (body.minutes.trim() && body.status === 'scheduled' && (body.end_at || body.start_at) < nowLocal()) body.status = 'done';
  try {
    await api(`/api/meetings/${mtCurrent.id}`, { method: 'PUT', body });
    mtDlg.close();
    loadMeetings();
    updateGreeting();
  } catch (err) { alert(err.message); }
});
$('#mtClose').addEventListener('click', () => mtDlg.close());
$('#mtDelete').addEventListener('click', async () => {
  if (!confirm(`Xoá cuộc họp "${mtCurrent.title}"?`)) return;
  await api(`/api/meetings/${mtCurrent.id}`, { method: 'DELETE' });
  mtDlg.close();
  loadMeetings();
  updateGreeting();
});

// ---------- Xuất .ics (Outlook / Google Calendar) ----------
$('#mtIcs').addEventListener('click', () => {
  const m = mtCurrent;
  const icsText = s => String(s || '').replace(/\\/g, '\\\\').replace(/;/g, '\\;').replace(/,/g, '\\,').replace(/\r?\n/g, '\\n');
  const icsTime = s => s.replace(/[-:]/g, '') + '00';
  const end = m.end_at || new Date(new Date(m.start_at).getTime() + 3600_000).toLocaleString('sv-SE').slice(0, 16).replace(' ', 'T');
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+/, '');
  const desc = [m.customer && `Khách hàng: ${m.customer}`, m.participants && `Người tham gia: ${m.participants}`, m.agenda].filter(Boolean).join('\n');
  const lines = [
    'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Helpdesk Notes//VI', 'CALSCALE:GREGORIAN',
    'BEGIN:VEVENT', `UID:hn-meeting-${m.id}@helpdesk-notes`, `DTSTAMP:${stamp}`,
    `DTSTART:${icsTime(m.start_at)}`, `DTEND:${icsTime(end)}`,
    `SUMMARY:${icsText((m.customer ? m.customer + ' - ' : '') + m.title)}`,
    m.location ? `LOCATION:${icsText(m.location)}` : null,
    desc ? `DESCRIPTION:${icsText(desc)}` : null,
    m.remind_before ? `BEGIN:VALARM\r\nACTION:DISPLAY\r\nDESCRIPTION:${icsText(m.title)}\r\nTRIGGER:-PT${m.remind_before}M\r\nEND:VALARM` : null,
    'END:VEVENT', 'END:VCALENDAR',
  ].filter(Boolean);
  const blob = new Blob([lines.join('\r\n') + '\r\n'], { type: 'text/calendar;charset=utf-8' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `hop-${m.start_at.slice(0, 10)}-${m.id}.ics`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
});

resetMtForm();
