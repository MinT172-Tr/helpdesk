// Tab "Đội nhóm" (chỉ quản lý thấy) — dùng chung $, api, esc từ app.js
let teamData = null;
const teamOpen = new Set(); // id người đang mở chi tiết

function ago(ts) {
  if (!ts) return 'chưa có';
  const m = Math.round((Date.now() - new Date(String(ts).replace(' ', 'T'))) / 60000);
  if (m < 2) return 'vừa xong';
  if (m < 60) return `${m} phút trước`;
  if (m < 24 * 60) return `${Math.round(m / 60)} giờ trước`;
  return `${Math.round(m / 1440)} ngày trước`;
}
const num = (n, cls) => (n ? `<b class="tn-${cls}">${n}</b>` : '<span class="muted">0</span>');

window.loadTeam = async function loadTeam() {
  try {
    const { from, to } = reportRange();
    teamData = await api(from && to ? `/api/team?from=${from}&to=${to}` : '/api/team');
  } catch (e) {
    $('#teamTable').innerHTML = `<div class="empty">${esc(e.message)}</div>`;
    return;
  }
  renderTeam();
};

function renderTeam() {
  const { totals: t, members, generatedAt, range: generatedRange } = teamData;
  $('#teamNote').textContent = `${t.people} người dùng app · cập nhật ${new Date(generatedAt).toLocaleTimeString('vi-VN', { hour: '2-digit', minute: '2-digit' })}`
    + (t.noDevice ? ` · ${t.noDevice} người chưa bật thông báo (không nhận được lời nhắc)` : '');
  const need = members.filter(m => m.attention > 0 && m.username !== $('#whoami').textContent).length;
  $('#teamRemindAll').disabled = !need;
  $('#teamRemindAll').textContent = need ? `Nhắc ${need} người còn tồn đọng` : 'Không ai tồn đọng';

  const tile = (n, label, tone, note) => `<div class="tile t-${n || tone === 'accent' || tone === 'info' ? tone : 'ok'}">
      <div class="tl"><i aria-hidden="true"></i>${label}</div><div class="tn">${n}</div><div class="tnote">${note}</div></div>`;
  $('#teamKpis').innerHTML =
    tile(t.open, 'Việc đang mở', 'accent', 'hỗ trợ + task dự án') +
    tile(t.late, 'Hỗ trợ tồn đọng', 'danger', t.late ? `${t.noReason} việc chưa ghi lý do` : 'Không có — tốt') +
    tile(t.stale, 'Ticket đứng yên > 1 giờ', 'warn', t.stale ? 'chưa chuyển trạng thái' : 'Không có — tốt') +
    tile(t.pmUrgent + t.pmBlocked, 'Task dự án cần đôn đốc', 'danger', t.pmUrgent + t.pmBlocked ? `${t.pmUrgent} quá hạn / sắp hạn · ${t.pmBlocked} vướng mắc` : 'Không có — tốt') +
    (generatedRange
      ? tile(t.periodDone, 'Hoàn thành trong kỳ', 'info', `${t.periodCreated} tạo mới · ${t.periodPmDone} task dự án xong`)
      : tile(t.doneToday, 'Đã xong hôm nay', 'info', `${t.doneThisWeek} yêu cầu hỗ trợ xong tuần này`));

  if (!members.length) { $('#teamTable').innerHTML = '<div class="empty">Chưa có ai dùng app.</div>'; return; }
  $('#teamTable').innerHTML = `<table class="pm-table team-table">
    <thead><tr>
      <th>Người</th><th class="r">Hỗ trợ mở</th><th class="r">Tồn đọng</th><th class="r">Đứng yên</th>
      <th class="r">Task dự án</th><th class="r">${teamData.range ? `Trong kỳ ${vn(teamData.range.from)}–${vn(teamData.range.to)}<div class="muted xs">xong · tạo mới</div>` : 'Xong hôm nay · tuần'}</th><th>Mở app lần cuối</th><th></th>
    </tr></thead>
    <tbody>${members.map(memberRows).join('')}</tbody></table>`;
}

function memberRows(m) {
  const open = teamOpen.has(m.id);
  const status = m.attention ? '' : '<span class="pill ok">Ổn</span>';
  const pmCell = m.pm.open
    ? `${m.pm.open}${m.pm.urgent ? `<div class="xs tn-bad">${m.pm.urgent} quá hạn / sắp hạn</div>` : ''}${m.pm.blocked ? `<div class="xs tn-bad">${m.pm.blocked} vướng mắc</div>` : ''}`
    : '<span class="muted">0</span>';
  const nudge = m.nudge ? `<div class="muted xs">Đã nhắc ${ago(m.nudge.at)}${m.nudge.devices ? '' : ' (không tới máy nào)'}</div>` : '';
  const row = `<tr class="team-row${open ? ' open' : ''}" data-id="${m.id}" tabindex="0" aria-expanded="${open}">
    <td><span class="team-name">${esc(m.name)}</span> ${status}<div class="muted xs">${esc(m.username)}${m.devices ? '' : ' · chưa bật thông báo'}</div></td>
    <td class="r">${m.hd.open}<div class="muted xs">${m.hd.doing} đang làm · ${m.hd.waiting} chờ</div></td>
    <td class="r">${num(m.hd.late, 'bad')}${m.hd.noReason ? `<div class="xs tn-bad">${m.hd.noReason} chưa ghi lý do</div>` : ''}</td>
    <td class="r">${num(m.hd.stale, 'warn')}</td>
    <td class="r">${pmCell}</td>
    <td class="r">${m.period
      ? `${m.period.done} · ${m.period.created}<div class="muted xs">${m.period.avgHours != null ? `TB ${m.period.avgHours} giờ` : ''}${m.period.pmDone ? ` · ${m.period.pmDone} task DA` : ''}</div>`
      : `${m.hd.doneToday + m.pm.doneToday} · ${m.hd.doneThisWeek}<div class="muted xs">tuần trước ${m.hd.doneLastWeek}</div>`}</td>
    <td>${ago(m.lastSeen)}${nudge}</td>
    <td class="r"><button class="btn small ${m.attention ? '' : 'ghost'}" data-nudge="${m.id}" ${m.devices ? '' : 'disabled title="Người này chưa bật thông báo trên máy nào"'}>Nhắc</button></td>
  </tr>`;
  if (!open) return row;
  const items = m.items.length
    ? `<ul class="team-items">${m.items.map(i => `<li class="${i.level}"><span class="pill ${i.level === 'critical' ? 'bad' : 'warn'}">${i.kind === 'project' ? 'Dự án' : 'Hỗ trợ'}</span>
        <b>${esc(i.title)}</b><span class="muted"> — ${esc(i.detail)}</span></li>`).join('')}</ul>`
    : '<p class="muted">Không có việc quá hạn, đứng yên hay vướng mắc.</p>';
  return row + `<tr class="team-detail"><td colspan="8">
    ${items}
    <form class="team-nudge" data-id="${m.id}">
      <input name="note" maxlength="500" placeholder="Lời nhắc riêng cho ${esc(m.name)} (để trống = app tự soạn theo việc tồn đọng)">
      <button class="btn small" ${m.devices ? '' : 'disabled'}>Gửi nhắc</button>
    </form>
  </td></tr>`;
}

async function sendNudge(id, note, btn) {
  const m = teamData.members.find(x => x.id === id);
  if (btn) btn.disabled = true;
  try {
    const r = await api(`/api/team/${id}/remind`, { method: 'POST', body: { note } });
    if (!r.devices) alert(`Không gửi tới được máy nào của ${m.name}. Người này cần mở app và bấm "Bật thông báo".`);
    return true;
  } catch (e) {
    alert(e.message);
    return false;
  } finally {
    if (btn) btn.disabled = false;
  }
}

$('#teamTable').addEventListener('click', async e => {
  const b = e.target.closest('[data-nudge]');
  if (b) {
    e.stopPropagation();
    if (await sendNudge(Number(b.dataset.nudge), '', b)) loadTeam();
    return;
  }
  const row = e.target.closest('.team-row');
  if (!row) return;
  const id = Number(row.dataset.id);
  teamOpen.has(id) ? teamOpen.delete(id) : teamOpen.add(id);
  renderTeam();
});
$('#teamTable').addEventListener('keydown', e => {
  if ((e.key === 'Enter' || e.key === ' ') && e.target.classList.contains('team-row')) { e.preventDefault(); e.target.click(); }
});
$('#teamTable').addEventListener('submit', async e => {
  e.preventDefault();
  const f = e.target;
  if (await sendNudge(Number(f.dataset.id), f.note.value, f.querySelector('button'))) loadTeam();
});
$('#teamRefresh').addEventListener('click', () => loadTeam());
$('#teamRemindAll').addEventListener('click', async e => {
  const others = teamData.members.filter(m => m.attention > 0 && m.username !== $('#whoami').textContent);
  const list = others.filter(m => m.devices);
  const skip = others.filter(m => !m.devices);
  if (!list.length) return alert('Những người còn tồn đọng đều chưa bật thông báo trên máy nào.');
  if (!confirm(`Gửi lời nhắc tới ${list.map(m => m.name).join(', ')}?${skip.length ? `\n\nKhông gửi được cho ${skip.map(m => m.name).join(', ')} (chưa bật thông báo).` : ''}`)) return;
  e.target.disabled = true;
  const fails = [];
  for (const m of list) {
    try { await api(`/api/team/${m.id}/remind`, { method: 'POST', body: {} }); } catch (err) { fails.push(`${m.name}: ${err.message}`); }
  }
  if (fails.length) alert(fails.join('\n'));
  loadTeam();
});

// ---- Xuất báo cáo Excel theo kỳ ----
function reportRange() {
  const p = $('#teamPeriod').value;
  const ymd = d => d.toLocaleDateString('en-CA');
  const now = new Date();
  const monday = new Date(now); monday.setDate(now.getDate() - ((now.getDay() + 6) % 7));
  if (p === 'week') return { from: ymd(monday), to: ymd(now) };
  if (p === 'today') return { from: ymd(now), to: ymd(now) };
  if (p === 'month') return { from: ymd(new Date(now.getFullYear(), now.getMonth(), 1)), to: ymd(now) };
  return { from: $('#teamFrom').value, to: $('#teamTo').value };
}
const vn = s => s.slice(8, 10) + '/' + s.slice(5, 7);
$('#teamPeriod').addEventListener('change', () => {
  $('#teamCustom').classList.toggle('hidden', $('#teamPeriod').value !== 'custom');
  if ($('#teamPeriod').value !== 'custom') loadTeam();
});
$('#teamFrom').addEventListener('change', () => { if ($('#teamFrom').value && $('#teamTo').value) loadTeam(); });
$('#teamTo').addEventListener('change', () => { if ($('#teamFrom').value && $('#teamTo').value) loadTeam(); });
$('#teamExport').addEventListener('click', async e => {
  const { from, to } = reportRange();
  if (!from || !to) return alert('Chọn đủ từ ngày và đến ngày.');
  const btn = e.currentTarget;
  btn.disabled = true;
  const label = btn.textContent;
  btn.textContent = 'Đang xuất…';
  try {
    const res = await fetch(`/api/team/export.xlsx?from=${from}&to=${to}`);
    if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || res.statusText);
    const url = URL.createObjectURL(await res.blob());
    const a = Object.assign(document.createElement('a'), { href: url, download: `bao-cao-doi-nhom_${from}_${to}.xlsx` });
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
  } catch (err) {
    alert(`Không xuất được: ${err.message}`);
  } finally {
    btn.disabled = false;
    btn.textContent = label;
  }
});
