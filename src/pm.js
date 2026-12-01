// Tự động hoá mục "Quản trị dự án" trên hotro.easyhrm.vn
//   /customer-kanban            : bảng danh sách dự án (phân trang "Sau ›"), mã #id = id trong URL
//   /customer/{id}/kanban       : mỗi .kanban-column là 1 giai đoạn; .task-card là task (#mã, tiêu đề, người xử lý, select trạng thái)
//   "+ Thêm công việc" (trong cột) → modal "Thêm thẻ mới": Tên thẻ, Người được giao, "Tạo thẻ"
import * as db from './db.js';
import * as pm from './pmdb.js';
import { launch, openUserPage, gotoKanban, baseUrl, openCreateForm, closeForm } from './easyhrm.js';
import { authOf, syncHooks, PAUSED_MSG } from './sync.js';
import { canWrite, LayoutChanged, snapshot } from './uihealth.js';

export const pmState = { running: false, progress: null, lastRun: null };
const pullQueue = new Set();
let pushRequested = false;
let running = false;

export function pmPull(userId) { pullQueue.add(userId); kick(); }
export function pmPush() { pushRequested = true; kick(); }
function kick() { if (!running) run().catch(e => console.error('[pm]', e)); }

// ---------- Đọc ----------
async function readProjectList(page) {
  await page.goto(`${baseUrl()}/customer-kanban`, { waitUntil: 'domcontentloaded' });
  await page.locator('table tbody tr').first().waitFor({ timeout: 25000 });
  await page.waitForTimeout(800);
  const all = [];
  for (let guard = 0; guard < 20; guard++) {
    const rows = await page.evaluate(() => [...document.querySelectorAll('table tbody tr')].map(tr => {
      const td = tr.querySelectorAll('td');
      const txt = el => (el?.innerText || '').replace(/\s+/g, ' ').trim();
      const statusBadge = td[3]?.querySelector('.badge');
      return {
        name: txt(td[0]?.querySelector('.fw-semibold')),
        idText: txt(td[0]?.querySelector('.text-muted')),
        solution: txt(td[1]),
        owner: txt(td[2]),
        status: txt(statusBadge),
        status_note: statusBadge?.getAttribute('title') || null,
        progress: txt(td[4]),
        period: txt(td[5]),
      };
    }));
    for (const r of rows) {
      const id = Number((r.idText.match(/#(\d+)/) || [])[1]);
      if (!id) continue;
      const [, done, total] = r.progress.match(/(\d+)\s*\/\s*(\d+)/) || [];
      all.push({ customer_id: id, name: r.name, solution: r.solution || null, owner: r.owner || null, status: r.status || null,
        status_note: r.status_note, done: done ? Number(done) : null, total: total ? Number(total) : null,
        period: r.period && r.period !== '—' ? r.period.replace(/\s*→\s*/, ' → ') : null });
    }
    const pageInfo = await page.evaluate(() => (document.body.innerText.match(/Trang (\d+) \/ (\d+)/) || []).slice(1).map(Number));
    if (!pageInfo.length || pageInfo[0] >= pageInfo[1]) break;
    const first = await page.locator('table tbody tr').first().innerText();
    await page.getByRole('button', { name: 'Sau ›' }).click();
    await page.waitForFunction(f => document.querySelector('table tbody tr')?.innerText !== f, first, { timeout: 15000 });
    await page.waitForTimeout(500);
  }
  return [...new Map(all.map(p => [p.customer_id, p])).values()];
}

async function openBoard(page, customerId) {
  await page.goto(`${baseUrl()}/customer/${Number(customerId)}/kanban`, { waitUntil: 'domcontentloaded' });
  // Dự án "Chưa khởi tạo" không có cột nào, chỉ có thông báo "chưa có board Kanban"
  await page.locator('.kanban-column').first().or(page.getByText('chưa có board Kanban')).first().waitFor({ timeout: 25000 });
  await page.waitForTimeout(1200);
}

async function readBoard(page) {
  if (await page.getByText('chưa có board Kanban').count()) return { paused: false, phases: [] };
  return page.evaluate(() => {
    const txt = el => (el?.textContent || '').replace(/\s+/g, ' ').trim();
    const paused = /Dự án đang tạm dừng/.test(document.body.innerText);
    const phases = [...document.querySelectorAll('.kanban-column')].map(col => {
      const h = col.querySelector('.kanban-column-header');
      const dates = (txt(h?.querySelector('.phase-date-range')) || txt(h)).match(/\d{2}\/\d{2}\/\d{4}/g) || [];
      const badges = [...(h?.querySelectorAll('.badge') || [])].map(txt).filter(Boolean);
      const tasks = [...col.querySelectorAll('.task-card')].map(c => {
        const codeEl = c.querySelector('.badge.font-monospace');
        const sel = c.querySelector('select');
        const bottom = sel ? sel.nextElementSibling : null;
        const note = bottom && !bottom.querySelector('.badge') ? txt(bottom) : null;
        const pill = [...c.querySelectorAll('.badge.rounded-pill')].find(b => !b.title);
        const time = [...c.querySelectorAll('span.text-muted')].map(txt).find(t => /\d{2}\/\d{2}/.test(t));
        return {
          code: Number(txt(codeEl).replace('#', '')),
          title: txt(codeEl?.nextElementSibling),
          assignee: c.querySelector('[title^="Người xử lý"]')?.textContent.trim() || null,
          status: sel ? sel.options[sel.selectedIndex]?.text.trim() : null,
          priority: txt(pill) || null,
          note: note || null,
          time_label: time || null,
        };
      }).filter(t => t.code);
      return {
        name: txt(h?.querySelector('.fw-semibold')),
        date_from: dates[0] ? dates[0].split('/').reverse().join('-') : null,
        date_to: dates[1] ? dates[1].split('/').reverse().join('-') : null,
        badges,
        activated: !/Kích hoạt/.test(h?.innerText || ''),
        tasks,
      };
    }).filter(p => p.name);
    return { paused, phases };
  });
}

/** Tab Gantt: mỗi thanh có tooltip "Tên — dd/mm/yyyy → dd/mm/yyyy[ — ...]". */
async function readGantt(page, customerId) {
  await page.goto(`${baseUrl()}/customer/${Number(customerId)}/gantt`, { waitUntil: 'domcontentloaded' });
  await page.getByText('Gantt — Tiến độ Dự án').first().waitFor({ timeout: 25000 });
  await page.waitForTimeout(1000);
  return page.evaluate(() => {
    const iso = d => d.split('/').reverse().join('-');
    const seen = new Map();
    for (const el of document.querySelectorAll('[title]')) {
      const m = el.getAttribute('title').match(/^(.+?) — (\d{2}\/\d{2}\/\d{4}) → (\d{2}\/\d{2}\/\d{4})/);
      if (m) seen.set(m[1].trim(), { name: m[1].trim(), from: iso(m[2]), to: iso(m[3]) });
    }
    return [...seen.values()];
  });
}

/** Tên hiển thị của người dùng: lấy từ ô "Người phụ trách" mặc định trong form tạo yêu cầu hỗ trợ (mở rồi Huỷ). */
async function readDisplayName(page, auth) {
  await gotoKanban(page, auth);
  const { modal } = await openCreateForm(page);
  const sel = modal.locator('select').filter({ has: page.locator('option', { hasText: 'Chọn nhân viên' }) }).first();
  let name = null;
  for (let i = 0; i < 10 && (!name || /Chọn/.test(name)); i++) {
    await page.waitForTimeout(500);
    name = await sel.evaluate(s => s.options[s.selectedIndex]?.text.trim()).catch(() => null);
  }
  await closeForm(page, modal);
  return name && !/Chọn/.test(name) ? name : null;
}

async function pullUser(browser, userId) {
  const user = db.getUser(userId);
  if (!user) return;
  if (!canWrite('pm')) return pm.setPulled(userId, PAUSED_MSG); // giao diện đổi → không đọc (tránh lưu dữ liệu sai)
  const auth = authOf(user);
  const page = await openUserPage(browser, userId);
  try {
    await gotoKanban(page, auth); // đảm bảo phiên còn hạn (tự đăng nhập lại nếu cần)
    if (!user.display_name) {
      const name = await readDisplayName(page, auth).catch(() => null);
      if (name) pm.setDisplayName(userId, name);
    }
    const projects = await readProjectList(page);
    if (!projects.length) { // không bao giờ ghi đè danh sách dự án bằng danh sách rỗng
      await snapshot(page, 'ds-du-an');
      throw new LayoutChanged('danh sách dự án', 'không đọc được dự án nào');
    }
    pm.saveProjectList(userId, projects);
    let i = 0;
    for (const p of projects) {
      pmState.progress = `${++i}/${projects.length}`;
      try {
        await openBoard(page, p.customer_id);
        const board = await readBoard(page);
        // Trên trang có mã task (#123) mà đọc thiếu → giao diện đã đổi: không lưu (tránh xoá nhầm task trong app)
        const shown = await page.evaluate(() => [...document.querySelectorAll('body *')]
          .filter(el => el.children.length === 0 && /^#\d+$/.test((el.textContent || '').trim())).length);
        const read = board.phases.reduce((n, ph) => n + ph.tasks.length, 0);
        if (read < shown) {
          await snapshot(page, 'bang-du-an');
          throw new LayoutChanged('bảng công việc dự án', `thấy ${shown} task nhưng chỉ đọc được ${read}`);
        }
        pm.saveBoard(userId, p.customer_id, board);
        // Dự án đang chạy: đọc thêm Gantt để lấy hạn riêng của task (cho cảnh báo sắp hết hạn)
        if (!/Hoàn thành|Tạm dừng|Đã hủy|Chưa khởi tạo/.test(p.status || '')) {
          pm.saveTaskSchedule(userId, p.customer_id, await readGantt(page, p.customer_id).catch(() => []));
        }
      } catch (e) {
        console.warn(`[pm] bỏ qua dự án #${p.customer_id}: ${e.message.split('\n')[0]}`);
        if (e instanceof LayoutChanged) throw e;
      }
    }
    pm.setPulled(userId, null);
  } catch (e) {
    pm.setPulled(userId, String(e.message || e).split('\n')[0].slice(0, 300));
    syncHooks.suspect(e);
  } finally {
    pmState.progress = null;
    await page.context().close().catch(() => {});
  }
}

// ---------- Ghi ----------
const cardOf = (page, code) => page.locator('.task-card').filter({ has: page.locator('.badge.font-monospace', { hasText: new RegExp(`^\\s*#${code}\\s*$`) }) }).first();

async function columnIndex(page, phase) {
  return page.evaluate(name => [...document.querySelectorAll('.kanban-column')]
    .findIndex(c => (c.querySelector('.kanban-column-header .fw-semibold')?.textContent || '').replace(/\s+/g, ' ').trim() === name), phase);
}

async function pushStatus(page, t) {
  await openBoard(page, t.customer_id);
  const card = cardOf(page, t.code);
  if (!(await card.count())) throw new Error(`Không thấy task #${t.code} trên bảng`);
  const sel = card.locator('select').first();
  if (await sel.isDisabled()) throw new Error('easyhrm không cho đổi trạng thái task này (dự án tạm dừng/khoá)');
  await card.scrollIntoViewIfNeeded();
  await sel.selectOption({ label: t.pending_status });
  await page.waitForTimeout(2000);
  // Kiểm tra lại sau khi tải lại trang: trạng thái đã thật sự được lưu
  await openBoard(page, t.customer_id);
  const now = await cardOf(page, t.code).locator('select').first().evaluate(s => s.options[s.selectedIndex]?.text.trim()).catch(() => null);
  if (now !== t.pending_status) throw new Error(`easyhrm chưa nhận trạng thái "${t.pending_status}" (đang là "${now}")`);
  return now;
}

async function pushCreate(page, t) {
  await openBoard(page, t.customer_id);
  if (!t.remote_created) {
    const idx = await columnIndex(page, t.phase);
    if (idx < 0) throw new Error(`Không thấy giai đoạn "${t.phase}"`);
    const col = page.locator('.kanban-column').nth(idx);
    await col.getByRole('button', { name: /Thêm công việc/ }).click();
    const input = page.locator('input[placeholder^="Nhập tên task"]:visible').first();
    await input.waitFor({ timeout: 10000 });
    await input.fill(t.title);
    if (t.assign_to) {
      const sel = page.locator('select:visible').filter({ has: page.locator('option', { hasText: 'Việc cá nhân' }) }).first();
      const opts = (await sel.locator('option').allTextContents()).map(s => s.trim());
      if (!opts.includes(t.assign_to)) throw new Error(`"${t.assign_to}" không có trong danh sách người được giao của dự án`);
      await sel.selectOption({ label: t.assign_to });
    }
    await page.getByRole('button', { name: 'Tạo thẻ', exact: true }).click();
    pm.setTaskFields(t.id, { remote_created: 1 }); // chống tạo trùng nếu bước sau lỗi
    await input.waitFor({ state: 'hidden', timeout: 15000 }).catch(() => { throw new Error('Form "Thêm thẻ mới" không đóng sau khi bấm Tạo thẻ'); });
    await page.waitForTimeout(1500);
    await openBoard(page, t.customer_id);
  }
  const board = await readBoard(page);
  const match = board.phases.find(p => p.name === t.phase)?.tasks.filter(x => x.title === t.title).sort((a, b) => b.code - a.code)[0];
  if (!match) throw new Error('Đã tạo task nhưng chưa thấy trên bảng — sẽ khớp lại ở lần đọc sau');
  return { board, code: match.code };
}

async function pushUser(browser, userId, tasks) {
  const user = db.getUser(userId);
  if (!user) return;
  const page = await openUserPage(browser, userId);
  try {
    await gotoKanban(page, authOf(user));
    for (const t of tasks) {
      try {
        if (t.code == null) {
          const { board, code } = await pushCreate(page, t);
          pm.setTaskFields(t.id, { code, sync_error: null });
          pm.saveBoard(userId, t.customer_id, board);
          if (t.pending_status && t.pending_status !== 'Mới') {
            const status = await pushStatus(page, { ...t, code });
            pm.setTaskFields(t.id, { status, pending_status: null });
          }
        } else {
          const status = await pushStatus(page, t);
          pm.setTaskFields(t.id, { status, pending_status: null, sync_error: null });
        }
      } catch (e) {
        pm.setTaskFields(t.id, { sync_error: String(e.message || e).split('\n')[0].slice(0, 300) });
      }
    }
  } catch (e) {
    for (const t of tasks) pm.setTaskFields(t.id, { sync_error: String(e.message || e).split('\n')[0].slice(0, 300) });
  } finally {
    await page.context().close().catch(() => {});
  }
}

async function run() {
  running = pmState.running = true;
  let browser;
  try {
    while (pushRequested || pullQueue.size) {
      browser ??= await launch();
      if (pushRequested) {
        pushRequested = false;
        if (!canWrite('pm')) { syncHooks.suspect(); continue; } // tạm dừng ghi: task giữ trạng thái chờ, đẩy lại khi ổn
        const byUser = new Map();
        for (const t of pm.pendingPushes()) byUser.set(t.user_id, [...(byUser.get(t.user_id) || []), t]);
        for (const [uid, list] of byUser) await pushUser(browser, uid, list);
        continue; // ưu tiên đẩy trước khi đọc
      }
      const [uid] = pullQueue;
      pullQueue.delete(uid);
      await pullUser(browser, uid);
    }
  } finally {
    await browser?.close().catch(() => {});
    running = pmState.running = false;
    pmState.lastRun = new Date().toISOString();
  }
}
