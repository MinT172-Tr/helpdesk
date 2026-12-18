// Báo cáo đội nhóm ra Excel dành cho squad leader / trưởng phòng (định kỳ tuần / tháng / tuỳ chọn).
// Sổ làm việc gồm: Tổng quan (KPI + điểm nổi bật + xếp hạng) · Theo người · Phân tích · Cần xử lý · Hỗ trợ chi tiết · Task dự án.
// Số liệu "hiện tại" (đang mở, tồn đọng…) lấy từ team.overview để khớp tab Đội nhóm;
// số liệu "trong kỳ" (tạo mới, hoàn thành, thời gian xử lý) tính theo khoảng ngày được chọn và so với kỳ liền trước cùng độ dài.
import ExcelJS from 'exceljs';
import { db, lateTasks } from './db.js';
import { overview } from './team.js';

const STATUS = { todo: 'Yêu cầu mới', doing: 'Đang xử lý', waiting: 'Chờ phản hồi', done: 'Hoàn thành' };
const PRIO = { low: 'Thấp', normal: 'Bình thường', high: 'Cao', urgent: 'Khẩn' };
const PRIO_ORDER = ['urgent', 'high', 'normal', 'low'];
const ORIGIN = o => (o === 'zalo' ? 'Zalo' : o === 'easyhrm' ? 'easyhrm' : 'Ghi tay');
const ymd = d => d.toLocaleDateString('en-CA');
const isDay = s => /^\d{4}-\d{2}-\d{2}$/.test(String(s || ''));
const dmy = s => (s ? String(s).slice(0, 10).split('-').reverse().join('/') : '');
const addDays = (s, n) => { const d = new Date(`${s}T00:00:00`); d.setDate(d.getDate() + n); return ymd(d); };
const daysBetween = (a, b) => Math.round((new Date(`${b}T00:00:00`) - new Date(`${a}T00:00:00`)) / 86_400_000);
const round1 = n => Math.round(n * 10) / 10;
const avg = a => (a.length ? round1(a.reduce((x, y) => x + y, 0) / a.length) : null);
const STALE_MIN = Number(process.env.STALE_WARN_MIN) || 60;

/** Chuẩn hoá khoảng ngày: mặc định tuần này (thứ 2 → hôm nay); tối đa 366 ngày. */
export function parseRange(from, to) {
  const today = new Date();
  const monday = new Date(today); monday.setDate(monday.getDate() - ((monday.getDay() + 6) % 7));
  let f = isDay(from) ? from : ymd(monday);
  let t = isDay(to) ? to : ymd(today);
  if (f > t) [f, t] = [t, f];
  if (daysBetween(f, t) > 366) throw new Error('Khoảng ngày tối đa 1 năm');
  return { from: f, to: t };
}

const hoursBetween = (a, b) => {
  if (!a || !b) return null;
  const h = (new Date(String(b).replace(' ', 'T')) - new Date(String(a).replace(' ', 'T'))) / 3_600_000;
  return h >= 0 ? round1(h) : null;
};
// Excel lưu ngày giờ không kèm múi giờ → dựng Date theo UTC với đúng giờ trên đồng hồ để ô hiển thị đúng giờ địa phương
const xd = s => {
  const m = String(s || '').match(/^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2}))?/);
  return m ? new Date(Date.UTC(+m[1], +m[2] - 1, +m[3], +(m[4] || 0), +(m[5] || 0))) : null;
};

// ---------- Giao diện ----------
const C = { navy: 'FF1F3864', blue: 'FF2F5D8A', light: 'FFF2F5FA', line: 'FFD0D7E2', text: 'FF1F2937', muted: 'FF6B7280',
  green: 'FF2E7D32', greenBg: 'FFE3F4E6', amber: 'FF9A6700', amberBg: 'FFFFF3CD', red: 'FFB42318', redBg: 'FFFDE4E1', white: 'FFFFFFFF' };
const FONT = 'Calibri';
const fill = argb => ({ type: 'pattern', pattern: 'solid', fgColor: { argb } });
const thin = argb => ({ style: 'thin', color: { argb } });
const box = argb => ({ top: thin(argb), left: thin(argb), bottom: thin(argb), right: thin(argb) });
const TONE = { ok: [C.greenBg, C.green], warn: [C.amberBg, C.amber], bad: [C.redBg, C.red] };

function tone(cell, t, bold = true) {
  cell.fill = fill(TONE[t][0]);
  cell.font = { name: FONT, size: 10, bold, color: { argb: TONE[t][1] } };
}
function page(ws, { landscape = true, repeat } = {}) {
  ws.pageSetup = { paperSize: 9, orientation: landscape ? 'landscape' : 'portrait', fitToPage: true, fitToWidth: 1, fitToHeight: 0,
    margins: { left: 0.4, right: 0.4, top: 0.6, bottom: 0.6, header: 0.3, footer: 0.3 }, horizontalCentered: true };
  ws.headerFooter = { oddFooter: '&L&8Báo cáo đội nhóm — Helpdesk Notes&C&8Trang &P / &N&R&8&D' };
  if (repeat) ws.pageSetup.printTitlesRow = repeat;
}
function banner(ws, title, sub, lastCol) {
  ws.mergeCells(1, 2, 1, lastCol);
  const a = ws.getCell(1, 2);
  a.value = title; a.font = { name: FONT, size: 18, bold: true, color: { argb: C.white } };
  a.alignment = { vertical: 'middle', indent: 1 };
  ws.mergeCells(2, 2, 2, lastCol);
  const b = ws.getCell(2, 2);
  b.value = sub; b.font = { name: FONT, size: 10, color: { argb: 'FFDCE6F5' } };
  b.alignment = { vertical: 'middle', indent: 1 };
  for (let c = 1; c <= lastCol + 1; c++) { ws.getCell(1, c).fill = fill(C.navy); ws.getCell(2, c).fill = fill(C.blue); }
  ws.getRow(1).height = 36; ws.getRow(2).height = 20;
  ws.getColumn(1).width = 2; ws.getColumn(lastCol + 1).width = 2;
}
function sectionTitle(ws, row, text, c1, c2) {
  ws.mergeCells(row, c1, row, c2);
  const c = ws.getCell(row, c1);
  c.value = text; c.font = { name: FONT, size: 12, bold: true, color: { argb: C.navy } };
  for (let i = c1; i <= c2; i++) ws.getCell(row, i).border = { bottom: { style: 'medium', color: { argb: C.blue } } };
  ws.getRow(row).height = 22;
}
function headRow(ws, row, c1, labels) {
  labels.forEach((l, i) => {
    const c = ws.getCell(row, c1 + i);
    c.value = l; c.font = { name: FONT, size: 10, bold: true, color: { argb: C.white } };
    c.fill = fill(C.blue); c.border = box(C.blue);
    c.alignment = { vertical: 'middle', horizontal: 'center', wrapText: true };
  });
  ws.getRow(row).height = 32;
}
function bodyCell(c, { zebra, num, align, fmt, wrap } = {}) {
  c.font = { name: FONT, size: 10, color: { argb: C.text } };
  c.border = box(C.line);
  if (zebra) c.fill = fill(C.light);
  c.alignment = { vertical: 'middle', horizontal: align || (num ? 'center' : 'left'), wrapText: !!wrap };
  if (fmt) c.numFmt = fmt;
}
function dataBar(ws, ref, argb) {
  ws.addConditionalFormatting({ ref, rules: [{ type: 'dataBar', priority: 1, cfvo: [{ type: 'num', value: 0 }, { type: 'max' }], color: { argb } }] });
}
/** Bảng nhỏ trong sheet Phân tích: tiêu đề + dòng đầu cột + dữ liệu; trả về dòng trống kế tiếp. */
function miniTable(ws, row, c1, title, heads, rows, { bar } = {}) {
  sectionTitle(ws, row, title, c1, c1 + heads.length - 1);
  headRow(ws, row + 1, c1, heads);
  if (!rows.length) {
    ws.mergeCells(row + 2, c1, row + 2, c1 + heads.length - 1);
    const c = ws.getCell(row + 2, c1);
    c.value = 'Không có dữ liệu trong kỳ'; c.font = { name: FONT, size: 10, italic: true, color: { argb: C.muted } };
    return row + 4;
  }
  rows.forEach((r, i) => r.forEach((v, j) => {
    const c = ws.getCell(row + 2 + i, c1 + j);
    c.value = v; bodyCell(c, { zebra: i % 2, num: typeof v === 'number', align: j === 0 ? 'left' : undefined });
  }));
  if (bar) for (const j of bar) dataBar(ws, `${ws.getCell(row + 2, c1 + j).address}:${ws.getCell(row + 1 + rows.length, c1 + j).address}`, 'FF8FB3DE');
  return row + rows.length + 4;
}
function table(ws, heads, widths, rows, { fmts = [], wrapCols = [] } = {}) {
  headRow(ws, 1, 1, heads);
  rows.forEach((r, i) => r.forEach((v, j) => {
    const c = ws.getCell(i + 2, j + 1);
    c.value = v;
    bodyCell(c, { zebra: i % 2, fmt: fmts[j], wrap: wrapCols.includes(j), align: v instanceof Date || typeof v === 'number' ? 'center' : undefined });
  }));
  widths.forEach((w, i) => { ws.getColumn(i + 1).width = w; });
  ws.views = [{ state: 'frozen', ySplit: 1, showGridLines: false }];
  if (rows.length) ws.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: heads.length } };
  page(ws, { repeat: '1:1' });
}
const pct = (a, b) => (b > 0 ? a / b : null);
function delta(cur, prev, lowerIsBetter = false) {
  if (cur == null || prev == null) return { text: 'chưa có kỳ trước để so sánh', t: null };
  const diff = round1(cur - prev);
  if (diff === 0) return { text: `= kỳ trước (${prev})`, t: null };
  const up = diff > 0;
  // Kỳ trước quá ít dữ liệu thì phần trăm vô nghĩa → chỉ hiện chênh lệch tuyệt đối
  const txt = prev >= 10 ? `${up ? '▲' : '▼'} ${Math.abs(round1((diff / prev) * 100))}%` : `${up ? '▲ +' : '▼ '}${diff}`;
  return { text: `${txt} so với kỳ trước (${prev})`, t: up !== lowerIsBetter ? 'ok' : 'bad' };
}

export async function buildReport(users, { from, to }, byName) {
  const ov = overview(users);
  const mem = new Map(ov.members.map(m => [m.id, m]));
  const nameOf = id => mem.get(id)?.name || '';
  const today = ymd(new Date());
  const nowStr = new Date().toLocaleString('sv-SE');
  const len = daysBetween(from, to) + 1;
  const prevTo = addDays(from, -1), prevFrom = addDays(prevTo, -(len - 1));

  const wb = new ExcelJS.Workbook();
  wb.creator = byName || 'Helpdesk Notes';
  wb.title = `Báo cáo đội nhóm ${dmy(from)} – ${dmy(to)}`;
  wb.created = new Date();

  // ---------- Thu thập số liệu ----------
  const inR = (s, a, b) => !!s && s.slice(0, 10) >= a && s.slice(0, 10) <= b;
  const all = db.prepare('SELECT * FROM tasks WHERE user_id IN (' + (users.map(() => '?').join(',') || 'NULL') + ')').all(...users.map(u => u.id));
  const byUser = new Map(users.map(u => [u.id, all.filter(t => t.user_id === u.id)]));
  const per = users.map(u => {
    const ts = byUser.get(u.id);
    const m = mem.get(u.id);
    const created = ts.filter(t => inR(t.created_at, from, to));
    const done = ts.filter(t => t.status === 'done' && inR(t.done_at, from, to));
    const hh = done.map(t => hoursBetween(t.created_at, t.done_at)).filter(h => h != null);
    const fast = hh.filter(h => h <= 24).length;
    const pmDone = u.display_name ? db.prepare(`SELECT COUNT(*) n FROM pm_tasks WHERE user_id = ? AND assignee = ? AND COALESCE(pending_status, status) = 'Hoàn thành'
      AND substr(done_at,1,10) BETWEEN ? AND ?`).get(u.id, u.display_name, from, to).n : 0;
    return { u, m, created: created.length, done: done.length, hh, fast, avg: avg(hh), pmDone,
      open: m.hd.open, late: m.hd.late, noReason: m.hd.noReason, stale: m.hd.stale,
      pmOpen: m.pm.open, pmUrgent: m.pm.urgent, pmBlocked: m.pm.blocked, attention: m.attention };
  });
  const sumP = k => per.reduce((n, p) => n + p[k], 0);
  const teamHours = per.flatMap(p => p.hh);
  const prevAll = all.filter(t => inR(t.created_at, prevFrom, prevTo)).length;
  const prevDoneRows = all.filter(t => t.status === 'done' && inR(t.done_at, prevFrom, prevTo));
  const prevHours = avg(prevDoneRows.map(t => hoursBetween(t.created_at, t.done_at)).filter(h => h != null));
  const periodCreated = sumP('created'), periodDone = sumP('done');
  const openNow = sumP('open');
  const doneRate = pct(periodDone, periodDone + openNow);

  // ---------- Sheet: Tổng quan ----------
  const ws = wb.addWorksheet('Tổng quan', { views: [{ showGridLines: false }], properties: { tabColor: { argb: C.navy } } });
  for (let c = 2; c <= 13; c++) ws.getColumn(c).width = 13.5;
  banner(ws, 'BÁO CÁO HOẠT ĐỘNG ĐỘI NHÓM HỖ TRỢ', `Kỳ báo cáo: ${dmy(from)} – ${dmy(to)} (${len} ngày)   ·   Xuất lúc ${dmy(nowStr)} ${nowStr.slice(11, 16)}   ·   Người xuất: ${byName || ''}   ·   ${users.length} nhân sự`, 13);

  const tiles = [
    ['YÊU CẦU TẠO MỚI', periodCreated, '0', delta(periodCreated, prevAll)],
    ['YÊU CẦU HOÀN THÀNH', periodDone, '0', delta(periodDone, prevDoneRows.length)],
    ['TỶ LỆ HOÀN THÀNH', doneRate, '0%', { text: 'xong ÷ (xong + đang mở)', t: null }],
    ['THỜI GIAN XỬ LÝ TB', avg(teamHours), '0.0 "giờ"', delta(avg(teamHours), prevHours, true)],
    ['TỒN ĐỌNG HIỆN TẠI', sumP('late'), '0', { text: `${sumP('noReason')} việc chưa ghi lý do`, t: sumP('late') ? 'bad' : 'ok' }],
    ['TASK DỰ ÁN QUÁ HẠN / SẮP HẠN', sumP('pmUrgent'), '0', { text: `${sumP('pmBlocked')} task vướng mắc`, t: sumP('pmUrgent') ? 'bad' : 'ok' }],
  ];
  tiles.forEach(([label, val, fmt, d], i) => {
    const c1 = 2 + i * 2, c2 = c1 + 1;
    for (const r of [4, 5, 6]) ws.mergeCells(r, c1, r, c2);
    const l = ws.getCell(4, c1), v = ws.getCell(5, c1), s = ws.getCell(6, c1);
    l.value = label; l.font = { name: FONT, size: 8, bold: true, color: { argb: C.muted } }; l.alignment = { horizontal: 'center', vertical: 'middle', wrapText: true };
    v.value = val == null ? '—' : val; v.numFmt = fmt; v.font = { name: FONT, size: 24, bold: true, color: { argb: C.navy } }; v.alignment = { horizontal: 'center', vertical: 'middle' };
    s.value = d.text; s.font = { name: FONT, size: 8, color: { argb: d.t ? TONE[d.t][1] : C.muted }, bold: !!d.t };
    s.alignment = { horizontal: 'center', vertical: 'middle', wrapText: true };
    for (const r of [4, 5, 6]) for (const c of [c1, c2]) {
      const cell = ws.getCell(r, c);
      cell.fill = fill(C.light);
      cell.border = { top: r === 4 ? { style: 'medium', color: { argb: C.blue } } : undefined, bottom: r === 6 ? thin(C.line) : undefined, left: c === c1 ? thin(C.line) : undefined, right: c === c2 ? thin(C.line) : undefined };
    }
  });
  ws.getRow(4).height = 26; ws.getRow(5).height = 40; ws.getRow(6).height = 28;

  // Điểm nổi bật (tự động)
  sectionTitle(ws, 8, 'ĐIỂM NỔI BẬT', 2, 13);
  const insights = [];
  const topDone = [...per].sort((a, b) => b.done - a.done)[0];
  if (topDone?.done) insights.push(['ok', `Hoàn thành nhiều yêu cầu nhất: ${topDone.m.name} (${topDone.done} yêu cầu${topDone.avg != null ? `, thời gian xử lý TB ${topDone.avg} giờ` : ''}).`]);
  const fastest = per.filter(p => p.hh.length >= 3).sort((a, b) => a.avg - b.avg)[0];
  if (fastest) insights.push(['ok', `Xử lý nhanh nhất (từ 3 yêu cầu trở lên): ${fastest.m.name} — trung bình ${fastest.avg} giờ/yêu cầu.`]);
  const worst = [...per].filter(p => p.attention > 0).sort((a, b) => b.attention - a.attention)[0];
  if (worst) insights.push(['bad', `Cần đôn đốc: ${worst.m.name} — ${worst.late} tồn đọng (${worst.noReason} chưa ghi lý do), ${worst.pmUrgent} task dự án quá hạn/sắp hạn, ${worst.pmBlocked} vướng mắc.`]);
  else insights.push(['ok', 'Không có ai tồn đọng, quá hạn hay vướng mắc — tình hình tốt.']);
  if (teamHours.length) insights.push([avg(teamHours) <= 24 ? 'ok' : 'warn', `${Math.round((per.reduce((n, p) => n + p.fast, 0) / teamHours.length) * 100)}% yêu cầu hoàn thành trong kỳ được xử lý trong vòng 24 giờ.`]);  const topCust = db.prepare(`SELECT customer, COUNT(*) n FROM tasks WHERE user_id IN (${users.map(() => '?').join(',') || 'NULL'}) AND customer IS NOT NULL AND customer != ''
    AND substr(created_at,1,10) BETWEEN ? AND ? GROUP BY customer ORDER BY n DESC LIMIT 1`).get(...users.map(u => u.id), from, to);
  if (topCust) insights.push(['warn', `Khách hàng phát sinh nhiều yêu cầu nhất: ${topCust.customer} (${topCust.n} yêu cầu).`]);
  insights.forEach(([t, text], i) => {
    const r = 9 + i;
    ws.mergeCells(r, 2, r, 13);
    const c = ws.getCell(r, 2);
    c.value = `●  ${text}`;
    c.font = { name: FONT, size: 10.5, color: { argb: C.text } };
    c.alignment = { vertical: 'middle', indent: 1, wrapText: true };
    ws.getCell(r, 2).border = { left: { style: 'thick', color: { argb: TONE[t][1] } } };
    for (let k = 2; k <= 13; k++) ws.getCell(r, k).fill = fill(TONE[t][0]);
    ws.getRow(r).height = 22;
  });

  // Xếp hạng theo người
  let r0 = 9 + insights.length + 1;
  sectionTitle(ws, r0, 'XẾP HẠNG NHÂN SỰ THEO SỐ YÊU CẦU HOÀN THÀNH TRONG KỲ', 2, 13);
  const heads = ['Hạng', 'Nhân sự', '', 'Hoàn thành\ntrong kỳ', 'Tạo mới\ntrong kỳ', 'Thời gian\nxử lý TB (giờ)', 'Đang mở', 'Tồn đọng', 'Task dự án\nquá hạn', 'Task dự án\nxong trong kỳ', 'Đánh giá', ''];
  headRow(ws, r0 + 1, 2, heads);
  ws.mergeCells(r0 + 1, 3, r0 + 1, 4); ws.mergeCells(r0 + 1, 12, r0 + 1, 13);
  const ranked = [...per].sort((a, b) => b.done - a.done || (a.avg ?? 1e9) - (b.avg ?? 1e9) || a.m.name.localeCompare(b.m.name, 'vi'));
  const rate = p => (p.attention === 0 ? ['Tốt', 'ok'] : p.attention <= 5 ? ['Theo dõi', 'warn'] : ['Cần đôn đốc', 'bad']);
  ranked.forEach((p, i) => {
    const r = r0 + 2 + i;
    ws.mergeCells(r, 3, r, 4); ws.mergeCells(r, 12, r, 13);
    const vals = [i + 1, p.m.name, null, p.done, p.created, p.avg ?? '—', p.open, p.late, p.pmUrgent, p.pmDone, rate(p)[0], null];
    vals.forEach((v, j) => {
      const c = ws.getCell(r, 2 + j);
      if (v !== null) c.value = v;
      bodyCell(c, { zebra: i % 2, num: typeof v === 'number' || v === '—', align: j === 1 ? 'left' : undefined, fmt: j === 5 ? '0.0' : undefined });
    });
    ws.getCell(r, 3).font = { name: FONT, size: 10, bold: true, color: { argb: C.text } };
    ws.getCell(r, 5).font = { name: FONT, size: 10, bold: true, color: { argb: C.navy } };
    if (p.late) tone(ws.getCell(r, 9), 'bad');
    if (p.pmUrgent) tone(ws.getCell(r, 10), 'bad');
    tone(ws.getCell(r, 12), rate(p)[1]);
    ws.getCell(r, 12).alignment = { horizontal: 'center', vertical: 'middle' };
    ws.getCell(r, 13).fill = fill(TONE[rate(p)[1]][0]);
    ws.getRow(r).height = 20;
  });
  if (ranked.length) dataBar(ws, `E${r0 + 2}:E${r0 + 1 + ranked.length}`, 'FF8FB3DE');
  const rt = r0 + 2 + ranked.length;
  ws.mergeCells(rt, 2, rt, 4);
  ws.getCell(rt, 2).value = 'TỔNG CỘNG';
  const sumCols = [5, 6, 8, 9, 10, 11];
  sumCols.forEach(col => {
    const L = ws.getCell(rt, col).address.replace(/\d+/, '');
    const val = { 5: periodDone, 6: periodCreated, 8: openNow, 9: sumP('late'), 10: sumP('pmUrgent'), 11: sumP('pmDone') }[col];
    ws.getCell(rt, col).value = ranked.length ? { formula: `SUM(${L}${r0 + 2}:${L}${r0 + 1 + ranked.length})`, result: val } : val;
  });
  ws.getCell(rt, 7).value = avg(teamHours) ?? '—'; ws.getCell(rt, 7).numFmt = '0.0';
  for (let c = 2; c <= 13; c++) {
    const cell = ws.getCell(rt, c);
    cell.font = { name: FONT, size: 10, bold: true, color: { argb: C.navy } };
    cell.fill = fill('FFE1E9F5');
    cell.border = { top: { style: 'medium', color: { argb: C.blue } }, bottom: thin(C.blue) };
    cell.alignment = { horizontal: c <= 4 ? 'left' : 'center', vertical: 'middle' };
  }
  ws.getRow(rt).height = 22;
  const notes = [
    'Ghi chú:',
    '• "Trong kỳ" tính theo ngày tạo / ngày hoàn thành trong khoảng đã chọn; "Đang mở", "Tồn đọng" là số liệu tại lúc xuất file (app không lưu lịch sử tồn đọng của các kỳ cũ).',
    '• Tồn đọng = yêu cầu hỗ trợ qua ngày chưa xong. Task dự án quá hạn/sắp hạn = quá hạn hoặc còn ≤ 3 ngày. Tỷ lệ hoàn thành = xong trong kỳ ÷ (xong trong kỳ + đang mở).',
    '• Đánh giá: Tốt = không có điểm cần chú ý; Theo dõi = 1–5 điểm; Cần đôn đốc = trên 5 điểm (chưa ghi lý do ×3, tồn đọng ×2, task vướng mắc ×2, ticket đứng yên và task quá hạn/sắp hạn ×1).',
  ];
  notes.forEach((n, i) => {
    const r = rt + 2 + i;
    ws.mergeCells(r, 2, r, 13);
    const c = ws.getCell(r, 2);
    c.value = n; c.font = { name: FONT, size: 9, italic: i > 0, bold: i === 0, color: { argb: C.muted } };
    c.alignment = { wrapText: true, vertical: 'top' };
    if (i > 0) ws.getRow(r).height = 26;
  });
  page(ws);

  // ---------- Sheet: Theo người ----------
  const wp = wb.addWorksheet('Theo người', { properties: { tabColor: { argb: C.blue } } });
  const ph = ['Nhân sự', 'Tài khoản', 'Hỗ trợ\ntạo mới', 'Hỗ trợ\nhoàn thành', 'Xong trong\n24 giờ (%)', 'Thời gian\nxử lý TB (giờ)', 'Hỗ trợ\nđang mở', 'Tồn đọng', 'Chưa ghi\nlý do', 'Ticket đứng\nyên > 1 giờ',
    'Task dự án\nđang mở', 'Task dự án\nquá hạn/sắp hạn', 'Task dự án\nvướng mắc', 'Task dự án\nxong trong kỳ', 'Điểm cần\nchú ý', 'Đánh giá', 'Mở app\nlần cuối'];
  const prow = ranked.map(p => [p.m.name, p.m.username, p.created, p.done, p.hh.length ? p.fast / p.hh.length : '', p.avg ?? '', p.open, p.late, p.noReason, p.stale,
    p.pmOpen, p.pmUrgent, p.pmBlocked, p.pmDone, p.attention, rate(p)[0], xd(p.m.lastSeen)]);
  table(wp, ph, [24, 14, 11, 12, 12, 13, 11, 10, 11, 13, 12, 15, 12, 13, 10, 14, 17], prow, { fmts: [, , , , '0%', '0.0', , , , , , , , , , , 'dd/mm/yyyy hh:mm'] });
  ranked.forEach((p, i) => {
    const r = i + 2;
    tone(wp.getCell(r, 16), rate(p)[1]); wp.getCell(r, 16).alignment = { horizontal: 'center', vertical: 'middle' }; wp.getCell(r, 16).border = box(C.line);
    for (const [col, v] of [[8, p.late], [9, p.noReason], [10, p.stale], [12, p.pmUrgent], [13, p.pmBlocked]]) if (v) { tone(wp.getCell(r, col), 'bad'); wp.getCell(r, col).border = box(C.line); wp.getCell(r, col).alignment = { horizontal: 'center', vertical: 'middle' }; }
    wp.getCell(r, 1).font = { name: FONT, size: 10, bold: true, color: { argb: C.text } };
  });
  if (ranked.length) dataBar(wp, `D2:D${1 + ranked.length}`, 'FF8FB3DE');
  wp.views = [{ state: 'frozen', xSplit: 1, ySplit: 1, showGridLines: false }];

  // ---------- Sheet: Phân tích ----------
  const wa = wb.addWorksheet('Phân tích', { views: [{ showGridLines: false }], properties: { tabColor: { argb: 'FF5B8DB8' } } });
  [2, 26, 14, 14, 3, 26, 14, 14].forEach((w, i) => { wa.getColumn(i + 1).width = w; });
  banner(wa, 'PHÂN TÍCH YÊU CẦU HỖ TRỢ', `Kỳ báo cáo: ${dmy(from)} – ${dmy(to)}`, 8);
  const inPeriodTasks = all.filter(t => inR(t.created_at, from, to) || (t.status === 'done' && inR(t.done_at, from, to)));
  // Xu hướng: theo ngày (≤ 45 ngày) hoặc theo tuần
  const trend = [];
  const weekly = len > 45;
  if (!weekly) for (let i = 0; i < len; i++) {
    const d = addDays(from, i);
    trend.push([dmy(d), all.filter(t => t.created_at.slice(0, 10) === d).length, all.filter(t => t.status === 'done' && (t.done_at || '').slice(0, 10) === d).length]);
  } else {
    for (let s = from; s <= to; s = addDays(s, 7)) {
      const e = addDays(s, 6) > to ? to : addDays(s, 6);
      trend.push([`${dmy(s).slice(0, 5)} – ${dmy(e).slice(0, 5)}`, all.filter(t => inR(t.created_at, s, e)).length, all.filter(t => t.status === 'done' && inR(t.done_at, s, e)).length]);
    }
  }
  let ar = 4;
  ar = miniTable(wa, ar, 2, weekly ? 'XU HƯỚNG THEO TUẦN' : 'XU HƯỚNG THEO NGÀY', [weekly ? 'Tuần' : 'Ngày', 'Tạo mới', 'Hoàn thành'], trend, { bar: [1, 2] });
  // Cột phải của các bảng còn lại
  let rr = 4;
  const byPrio = PRIO_ORDER.map(p => [PRIO[p], all.filter(t => t.priority === p && inR(t.created_at, from, to)).length, all.filter(t => t.priority === p && t.status === 'done' && inR(t.done_at, from, to)).length]).filter(r => r[1] || r[2]);
  rr = miniTable(wa, rr, 6, 'THEO MỨC ĐỘ ƯU TIÊN', ['Mức độ', 'Tạo mới', 'Hoàn thành'], byPrio, { bar: [1, 2] });
  const origins = new Map();
  for (const t of inPeriodTasks) { const k = ORIGIN(t.origin); const o = origins.get(k) || [0, 0]; if (inR(t.created_at, from, to)) o[0]++; if (t.status === 'done' && inR(t.done_at, from, to)) o[1]++; origins.set(k, o); }
  rr = miniTable(wa, rr, 6, 'THEO NGUỒN PHÁT SINH', ['Nguồn', 'Tạo mới', 'Hoàn thành'], [...origins].map(([k, v]) => [k, ...v]).sort((a, b) => b[1] - a[1]), { bar: [1, 2] });
  const grp = key => {
    const m = new Map();
    for (const t of inPeriodTasks) {
      const k = (t[key] || '').trim() || '(chưa có)';
      const o = m.get(k) || [0, 0];
      if (inR(t.created_at, from, to)) o[0]++;
      if (t.status === 'done' && inR(t.done_at, from, to)) o[1]++;
      m.set(k, o);
    }
    return [...m].map(([k, v]) => [k, ...v]).sort((a, b) => b[1] - a[1] || b[2] - a[2]);
  };
  rr = miniTable(wa, rr, 6, 'THEO DỰ ÁN (TOP 10)', ['Dự án', 'Tạo mới', 'Hoàn thành'], grp('project').slice(0, 10), { bar: [1, 2] });
  rr = miniTable(wa, rr, 6, 'KHÁCH HÀNG PHÁT SINH NHIỀU NHẤT (TOP 10)', ['Khách hàng', 'Tạo mới', 'Hoàn thành'], grp('customer').filter(r => r[0] !== '(chưa có)').slice(0, 10), { bar: [1, 2] });
  page(wa, { landscape: false });
  void ar; void rr;

  // ---------- Sheet: Cần xử lý ----------
  const wn = wb.addWorksheet('Cần xử lý', { properties: { tabColor: { argb: 'FFC0392B' } } });
  const items = [];
  const lastReason = db.prepare('SELECT reason, day FROM late_reasons WHERE task_id = ? ORDER BY day DESC LIMIT 1');
  for (const u of users) {
    const name = nameOf(u.id);
    for (const t of lateTasks(u.id)) {
      const lr = lastReason.get(t.id);
      items.push({ lv: t.hasReason ? 1 : 0, name, kind: 'Hỗ trợ tồn đọng', code: t.remote_ref || '', title: t.title, ctx: [t.customer, t.project].filter(Boolean).join(' · '),
        due: t.deadline, days: t.daysLate, note: lr ? `Lý do (${dmy(lr.day)}): ${lr.reason}` : 'CHƯA GHI LÝ DO' });
    }
    for (const t of byUser.get(u.id)) {
      if (!['todo', 'doing'].includes(t.status)) continue;
      const mins = (Date.now() - new Date(String(t.status_changed_at || t.created_at).replace(' ', 'T'))) / 60000;
      if (mins < STALE_MIN) continue;
      if (items.some(i => i.name === name && i.code && i.code === t.remote_ref && i.kind === 'Hỗ trợ tồn đọng')) continue;
      items.push({ lv: mins >= STALE_MIN * 2 ? 0 : 1, name, kind: 'Ticket đứng yên', code: t.remote_ref || '', title: t.title, ctx: [t.customer, t.project].filter(Boolean).join(' · '),
        due: '', days: '', note: `Chưa chuyển trạng thái "${STATUS[t.status]}" ${Math.floor(mins / 60)} giờ ${Math.round(mins % 60)} phút` });
    }
    if (u.display_name) {
      const soon = addDays(today, 3);
      const rows = db.prepare(`SELECT t.code, t.title, t.due_date, COALESCE(t.pending_status, t.status, 'Mới') st, p.name project FROM pm_tasks t
        JOIN pm_projects p ON p.user_id = t.user_id AND p.customer_id = t.customer_id
        WHERE t.user_id = ? AND (t.assignee = ? OR (t.code IS NULL AND t.assign_to = ?)) AND COALESCE(t.pending_status, t.status, 'Mới') != 'Hoàn thành'`).all(u.id, u.display_name, u.display_name);
      for (const r of rows) {
        const overdue = r.due_date && r.due_date < today, near = r.due_date && !overdue && r.due_date <= soon, blocked = r.st === 'Vướng mắc';
        if (!overdue && !near && !blocked) continue;
        items.push({ lv: overdue || blocked ? 0 : 1, name, kind: overdue ? 'Task dự án quá hạn' : blocked ? 'Task dự án vướng mắc' : 'Task dự án sắp hạn', code: r.code ? `#${r.code}` : '',
          title: r.title, ctx: r.project, due: r.due_date || '', days: overdue ? daysBetween(r.due_date, today) : '', note: `Trạng thái: ${r.st}` });
      }
    }
  }
  items.sort((a, b) => a.lv - b.lv || String(a.name).localeCompare(b.name, 'vi') || (b.days || 0) - (a.days || 0));
  const nHeads = ['Mức độ', 'Nhân sự', 'Loại', 'Mã', 'Nội dung', 'Khách hàng / Dự án', 'Hạn', 'Trễ (ngày)', 'Lý do / Ghi chú'];
  table(wn, nHeads, [13, 22, 22, 12, 52, 34, 12, 11, 56], items.map(i => [i.lv === 0 ? 'Nghiêm trọng' : 'Cảnh báo', i.name, i.kind, i.code, i.title, i.ctx, xd(i.due), i.days, i.note]),
    { fmts: [, , , , , , 'dd/mm/yyyy'], wrapCols: [4, 5, 8] });
  items.forEach((i, k) => {
    tone(wn.getCell(k + 2, 1), i.lv === 0 ? 'bad' : 'warn'); wn.getCell(k + 2, 1).alignment = { horizontal: 'center', vertical: 'middle' }; wn.getCell(k + 2, 1).border = box(C.line);
    if (i.note === 'CHƯA GHI LÝ DO') tone(wn.getCell(k + 2, 9), 'bad');
  });
  if (!items.length) { wn.mergeCells('A2:I2'); wn.getCell('A2').value = 'Không có việc nào cần xử lý — tốt.'; wn.getCell('A2').font = { name: FONT, size: 11, italic: true, color: { argb: C.green } }; }

  // ---------- Sheet: Hỗ trợ chi tiết ----------
  const wd = wb.addWorksheet('Hỗ trợ - chi tiết', { properties: { tabColor: { argb: 'FF7F8FA6' } } });
  const drows = [];
  for (const u of users) {
    for (const t of byUser.get(u.id)) {
      const created = inR(t.created_at, from, to), doneIn = t.status === 'done' && inR(t.done_at, from, to);
      if (!(t.status !== 'done' || created || doneIn)) continue;
      drows.push([nameOf(u.id), t.remote_ref || '', t.title, t.customer || '', t.project || '', PRIO[t.priority] || t.priority, STATUS[t.status] || t.status,
        xd(t.due_date), xd(t.created_at), xd(t.done_at), t.status === 'done' ? (hoursBetween(t.created_at, t.done_at) ?? '') : '',
        [created && 'Tạo mới', doneIn && 'Hoàn thành', t.status !== 'done' && 'Đang mở'].filter(Boolean).join(', '), ORIGIN(t.origin)]);
    }
  }
  drows.sort((a, b) => a[0].localeCompare(b[0], 'vi') || (a[8] - b[8]));
  table(wd, ['Nhân sự', 'Mã thẻ', 'Tiêu đề', 'Khách hàng', 'Dự án', 'Mức độ', 'Trạng thái', 'Hạn', 'Tạo lúc', 'Hoàn thành lúc', 'Thời gian\nxử lý (giờ)', 'Trong kỳ', 'Nguồn'],
    [22, 12, 52, 24, 24, 13, 15, 12, 17, 17, 12, 22, 10], drows, { fmts: [, , , , , , , 'dd/mm/yyyy', 'dd/mm/yyyy hh:mm', 'dd/mm/yyyy hh:mm', '0.0'], wrapCols: [2] });
  drows.forEach((r, k) => {
    const c = wd.getCell(k + 2, 7);
    if (r[6] === 'Hoàn thành') tone(c, 'ok', false); else if (r[6] === 'Chờ phản hồi') tone(c, 'warn', false);
    c.alignment = { horizontal: 'center', vertical: 'middle' }; c.border = box(C.line);
  });

  // ---------- Sheet: Task dự án ----------
  const wt = wb.addWorksheet('Task dự án', { properties: { tabColor: { argb: 'FF7F8FA6' } } });
  const trows = [];
  for (const u of users) {
    if (!u.display_name) continue;
    const rows = db.prepare(`SELECT t.code, t.phase, t.title, t.due_date, t.done_at, COALESCE(t.pending_status, t.status, 'Mới') st, p.name project
      FROM pm_tasks t JOIN pm_projects p ON p.user_id = t.user_id AND p.customer_id = t.customer_id
      WHERE t.user_id = ? AND (t.assignee = ? OR (t.code IS NULL AND t.assign_to = ?)) ORDER BY p.name, t.id`).all(u.id, u.display_name, u.display_name);
    for (const r of rows) {
      const done = r.st === 'Hoàn thành';
      const inRange = done && inR(r.done_at, from, to);
      if (done && !inRange) continue;
      const tag = inRange ? 'Hoàn thành' : r.due_date && r.due_date < today ? 'Đang mở · Quá hạn' : 'Đang mở';
      trows.push([nameOf(u.id), r.project, r.phase, r.code ? `#${r.code}` : '', r.title, r.st, xd(r.due_date), xd(r.done_at), tag]);
    }
  }
  table(wt, ['Nhân sự', 'Dự án', 'Giai đoạn', 'Mã', 'Tên task', 'Trạng thái', 'Hạn', 'Hoàn thành lúc', 'Trong kỳ'], [22, 30, 22, 9, 52, 14, 12, 17, 20], trows,
    { fmts: [, , , , , , 'dd/mm/yyyy', 'dd/mm/yyyy hh:mm'], wrapCols: [4] });
  trows.forEach((r, k) => {
    const c = wt.getCell(k + 2, 9);
    if (r[8].includes('Quá hạn')) tone(c, 'bad', false); else if (r[8] === 'Hoàn thành') tone(c, 'ok', false);
    c.alignment = { horizontal: 'center', vertical: 'middle' }; c.border = box(C.line);
    if (r[5] === 'Vướng mắc') tone(wt.getCell(k + 2, 6), 'warn', false);
  });

  return wb.xlsx.writeBuffer();
}
