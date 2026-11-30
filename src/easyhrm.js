// Adapter tự động hoá hotro.easyhrm.vn (Blazor Server).
// - Xác thực: POST /api/auth/login (form Username/Password) → 302 + cookie; sai → 302 /login?error=invalid
// - Mỗi người dùng có phiên trình duyệt riêng: data/sessions/<userId>.json
// - Tạo/cập nhật thẻ trên /helpdesk-kanban: xem pushTask() bên dưới.
import { chromium } from 'playwright';
import { existsSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { dataDir } from './db.js';

export const baseUrl = () => (process.env.EASYHRM_URL || 'https://hotro.easyhrm.vn').replace(/\/$/, '');
const sessionFile = userId => join(dataDir, 'sessions', `${Number(userId)}.json`);
const isLoginUrl = u => new URL(u, baseUrl()).pathname.toLowerCase().startsWith('/login');

export class InvalidCredentials extends Error {}

/** Kiểm tra tài khoản bằng HTTP (không cần mở trình duyệt). Trả về cookie để dùng cho phiên đồng bộ. */
export async function verifyLogin(username, password) {
  const res = await fetch(`${baseUrl()}/api/auth/login`, {
    method: 'POST',
    redirect: 'manual',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ Username: username, Password: password, RememberMe: 'true', ReturnUrl: '' }),
    signal: AbortSignal.timeout(20000),
  });
  const location = res.headers.get('location') || '';
  const setCookies = res.headers.getSetCookie();
  if (location.includes('error') || isLoginUrl(location || '/login')) {
    throw new InvalidCredentials('Sai tài khoản hoặc mật khẩu hotro.easyhrm.vn');
  }
  if (!setCookies.length) throw new Error(`Không nhận được phiên đăng nhập từ easyhrm (HTTP ${res.status})`);
  return setCookies.map(toPlaywrightCookie);
}

function toPlaywrightCookie(header) {
  const [pair, ...attrs] = header.split(';').map(s => s.trim());
  const i = pair.indexOf('=');
  const c = { name: pair.slice(0, i), value: pair.slice(i + 1), domain: new URL(baseUrl()).hostname, path: '/', expires: -1, httpOnly: false, secure: false, sameSite: 'Lax' };
  for (const a of attrs) {
    const [k, v = ''] = a.split('=');
    const key = k.toLowerCase();
    if (key === 'path') c.path = v || '/';
    else if (key === 'httponly') c.httpOnly = true;
    else if (key === 'secure') c.secure = true;
    else if (key === 'expires') c.expires = Math.floor(new Date(v).getTime() / 1000) || -1;
    else if (key === 'max-age') c.expires = Math.floor(Date.now() / 1000) + Number(v);
    else if (key === 'samesite') c.sameSite = { strict: 'Strict', none: 'None' }[v.toLowerCase()] || 'Lax';
  }
  return c;
}

export function saveCookies(userId, cookies) {
  writeFileSync(sessionFile(userId), JSON.stringify({ cookies, origins: [] }), { mode: 0o600 });
}
export function clearSession(userId) {
  rmSync(sessionFile(userId), { force: true });
}

export async function launch({ headful } = {}) {
  return chromium.launch({ headless: !(headful ?? process.env.SYNC_HEADFUL === 'true') });
}

/** Mở 1 trang cho người dùng, dùng phiên đã lưu của họ. */
export async function openUserPage(browser, userId) {
  const file = sessionFile(userId);
  const context = await browser.newContext({
    storageState: existsSync(file) ? file : undefined,
    viewport: { width: 1440, height: 900 },
    locale: 'vi-VN',
  });
  const page = await context.newPage();
  page.setDefaultTimeout(20000);
  return page;
}

/**
 * Mở trang kanban. Nếu phiên hết hạn và có mật khẩu đã ghi nhớ (getPassword trả về chuỗi) → tự đăng nhập lại.
 */
export async function gotoKanban(page, { userId, username, getPassword }) {
  await page.goto(`${baseUrl()}/helpdesk-kanban`, { waitUntil: 'domcontentloaded' });
  if (isLoginUrl(page.url())) {
    const password = getPassword?.();
    if (!password) throw new Error('Phiên easyhrm đã hết hạn — đăng xuất rồi đăng nhập lại trên app (hoặc chọn "Ghi nhớ mật khẩu")');
    await page.context().addCookies(await verifyLogin(username, password));
    await page.goto(`${baseUrl()}/helpdesk-kanban`, { waitUntil: 'domcontentloaded' });
    if (isLoginUrl(page.url())) throw new Error('Không đăng nhập lại được easyhrm');
  }
  await page.context().storageState({ path: sessionFile(userId) });
  // Chờ Blazor kết nối SignalR và render xong bảng kanban
  await page.waitForLoadState('networkidle', { timeout: 15000 }).catch(() => {});
  await page.locator('.kanban-column').first().waitFor({ state: 'visible', timeout: 20000 });
  await page.waitForTimeout(800);
}

// ---------------------------------------------------------------------------
// Kanban /helpdesk-kanban
//   Bộ lọc: select Dự án (option có tiền tố "📁 "), 2 ô date Từ/Đến ngày (mặc định 7 ngày), ô search theo tiêu đề.
//   Cột: Yêu cầu mới | Đã tiếp nhận | Hoàn thành (cột dài tải dần khi cuộn).
//   Thẻ: .card chứa .badge.font-monospace = mã (DACT-1645).
//   Bấm mã → drawer "Chi tiết yêu cầu": select Trạng thái (Yêu cầu mới/Đã tiếp nhận/Hoàn thành/Đã đóng), select Cấp độ.
//   "+ Thêm yêu cầu" → modal "Tạo yêu cầu mới": Tiêu đề, Dự án, Người điều phối, Cấp độ, Người phụ trách, Mô tả, Lưu.
// ---------------------------------------------------------------------------
export const STATUS_TO_REMOTE = { todo: 'Yêu cầu mới', doing: 'Đã tiếp nhận', waiting: 'Đã tiếp nhận', done: 'Hoàn thành' };
export const PRIORITY_TO_REMOTE = { low: 'Thấp', normal: 'Trung bình', high: 'Cao', urgent: 'Khẩn cấp' };
const PRIORITY_FROM_REMOTE = Object.fromEntries(Object.entries(PRIORITY_TO_REMOTE).map(([k, v]) => [v, k]));
const DONE_REMOTE = ['Hoàn thành', 'Đã đóng'];
const LOOKBACK_DAYS = 365;

const cleanProject = s => s.replace(/^[^\p{L}\p{N}]+/u, '').trim(); // bỏ "📁 "
const settle = page => page.waitForTimeout(1200);

async function projectFilter(page) {
  return page.locator('select').filter({ has: page.locator('option', { hasText: '📁' }) }).first();
}

/** Danh sách dự án người dùng được thấy (lấy từ bộ lọc Dự án). */
export async function readProjects(page) {
  const sel = await projectFilter(page);
  const opts = await sel.locator('option').allTextContents();
  return opts.map(cleanProject).filter(Boolean);
}

async function selectProjectFilter(page, project) {
  const sel = await projectFilter(page);
  const opts = await sel.locator('option').allTextContents();
  const label = opts.find(o => cleanProject(o) === project);
  if (!label) return false;
  const current = await sel.evaluate(s => s.options[s.selectedIndex]?.text);
  if (current !== label) { await sel.selectOption({ label }); await settle(page); }
  return true;
}

async function widenDateRange(page, days = LOOKBACK_DAYS) {
  const from = page.locator('input[type=date]').first();
  const d = new Date(); d.setDate(d.getDate() - days);
  const want = d.toLocaleDateString('en-CA');
  if ((await from.inputValue()) !== want) {
    await from.fill(want);
    await from.dispatchEvent('change');
    await settle(page);
  }
}

async function searchTitle(page, text) {
  const s = page.locator('input[type=search]').first();
  if ((await s.inputValue()) === text) return;
  await s.fill(text);
  await s.press('Enter');
  await settle(page);
}

const cardBadge = (page, code) => page.locator('.card .badge.font-monospace', { hasText: new RegExp(`^\\s*${code}\\s*$`) }).first();

/** Cuộn các cột để tải thêm thẻ. Trả về true nếu có thêm thẻ. */
async function loadMore(page) {
  const before = await page.locator('.card .badge.font-monospace').count();
  await page.evaluate(() => {
    for (const col of document.querySelectorAll('.kanban-column')) {
      for (const el of [col, ...col.querySelectorAll('*')]) {
        if (el.scrollHeight > el.clientHeight + 10 && /(auto|scroll)/.test(getComputedStyle(el).overflowY)) el.scrollTop = el.scrollHeight;
      }
    }
    window.scrollTo(0, document.body.scrollHeight);
  });
  await page.waitForTimeout(1500);
  return (await page.locator('.card .badge.font-monospace').count()) > before;
}

/** Đọc mọi thẻ đang hiển thị trên kanban (cột, mã, tiêu đề, người xử lý, cấp độ, mô tả). */
async function readCards(page, project) {
  return page.evaluate(project => [...document.querySelectorAll('.kanban-column')].flatMap(col => {
    const column = (col.innerText || '').split('\n').map(s => s.trim()).find(Boolean) || '';
    return [...col.querySelectorAll('.card')].map(card => {
      const head = card.firstElementChild;
      const codeEl = head?.querySelector('.badge.font-monospace');
      if (!codeEl) return null;
      const code = codeEl.textContent.trim();
      const titleBox = codeEl.parentElement;
      const title = (titleBox?.textContent || '').replace(code, '').replace(/\s+/g, ' ').trim();
      const desc = card.children[1] && !card.children[1].querySelector('.badge') ? card.children[1].textContent.trim() : '';
      return {
        code, title, column, project,
        assignee: card.querySelector('[title^="Người xử lý"]')?.textContent.trim() || null,
        priority: card.querySelector('[title="Cấp độ"]')?.textContent.trim() || null,
        description: desc.replace(/\n{3,}/g, '\n\n').slice(0, 10000),
      };
    }).filter(c => c && /^[A-Z][A-Z0-9]*-\d+$/.test(c.code));
  }), project);
}

/**
 * Quét kanban hỗ trợ để đồng bộ ngược: mọi dự án, thẻ tạo trong `days` ngày gần nhất.
 * Cột đang mở tải đủ; cột "Hoàn thành" chỉ tải thêm vài trang (đủ để bắt thẻ vừa hoàn thành).
 */
export async function scanHelpdesk(page, auth, { days = 90, extraPages = 2 } = {}) {
  await gotoKanban(page, auth);
  await widenDateRange(page, days);
  await searchTitle(page, '');
  const all = new Map();
  for (const project of await readProjects(page)) {
    await selectProjectFilter(page, project);
    for (let i = 0; i < extraPages; i++) if (!(await loadMore(page))) break;
    for (const c of await readCards(page, project)) if (!all.has(c.code)) all.set(c.code, c);
  }
  return [...all.values()];
}

/** Tìm thẻ theo mã trên kanban (thử từng dự án, nới khoảng ngày, cuộn để tải thêm). */
async function findCard(page, code, { titleHint, project } = {}) {
  await widenDateRange(page);
  const projects = await readProjects(page);
  const order = project && projects.includes(project) ? [project, ...projects.filter(p => p !== project)] : projects;
  for (const p of order) {
    await selectProjectFilter(page, p);
    for (const q of titleHint ? [titleHint, ''] : ['']) {
      await searchTitle(page, q);
      for (let i = 0; i < 15; i++) {
        const badge = cardBadge(page, code);
        if (await badge.count()) return badge;
        if (!(await loadMore(page))) break;
      }
    }
  }
  return null;
}

async function openCard(page, code, hints) {
  const badge = await findCard(page, code, hints);
  if (!badge) throw new Error(`Không tìm thấy thẻ ${code} trên kanban`);
  await badge.scrollIntoViewIfNeeded();
  await badge.click();
  await page.getByText('Chi tiết yêu cầu').first().waitFor({ state: 'visible' });
  await page.getByText(code, { exact: true }).last().waitFor();
  await settle(page);
}

const drawerStatus = page => page.locator('select:visible').filter({ has: page.locator('option', { hasText: 'Đã đóng' }) }).first();
const drawerPriority = page => page.locator('select:visible').filter({ has: page.locator('option', { hasText: 'Khẩn cấp' }) }).last();
const selectedText = sel => sel.evaluate(s => s.options[s.selectedIndex]?.text.trim());

async function readDrawer(page) {
  const title = await page.evaluate(() => {
    const head = [...document.querySelectorAll('*')].find(e => e.children.length === 0 && e.textContent.trim() === 'Chi tiết yêu cầu');
    const box = head?.parentElement?.parentElement;
    const lines = (box?.innerText || '').split('\n').map(s => s.trim()).filter(Boolean);
    return lines.find(l => l !== 'Chi tiết yêu cầu' && !/^[A-Z]+-\d+$/.test(l) && !/Sao chép|Chuyển Kỹ thuật/.test(l)) || null;
  });
  return { title, status: await selectedText(drawerStatus(page)), priority: await selectedText(drawerPriority(page)) };
}

async function setSelect(page, sel, label) {
  if ((await selectedText(sel)) === label) return false;
  await sel.selectOption({ label });
  await settle(page);
  if ((await selectedText(sel)) !== label) throw new Error(`Không đổi được sang "${label}"`);
  return true;
}

async function closeDrawer(page) {
  await page.keyboard.press('Escape').catch(() => {});
  await page.waitForTimeout(500);
}

/** Tiêu đề thẻ trên easyhrm: "Khách hàng - Công việc xử lý" (bỏ trùng nếu tiêu đề đã bắt đầu bằng tên khách hàng). */
export function remoteTitle(task) {
  const title = String(task.title || '').trim();
  const customer = String(task.customer || '').trim();
  if (!customer || title.toLowerCase().startsWith(customer.toLowerCase())) return title;
  return `${customer} - ${title}`;
}

/** Mô tả thẻ: chi tiết công việc (+ hạn xử lý nếu có). Khách hàng đã nằm ở tiêu đề. */
function remoteDescription(task) {
  const due = task.due_date ? `Hạn xử lý: ${task.due_date.split('-').reverse().join('/')}` : '';
  return [String(task.description || '').trim(), due].filter(Boolean).join('\n\n');
}

/** Đưa ảnh vào ô file (Blazor InputFile) rồi chờ easyhrm hiện tên file. */
async function putFiles(scope, input, files) {
  await input.setInputFiles(files.map(f => ({ name: f.name, mimeType: f.mimeType, buffer: f.buffer })));
  const deadline = Date.now() + 20000;
  while (Date.now() < deadline) {
    const text = await scope.innerText().catch(() => '');
    if (files.every(f => text.includes(f.name.replace(/\.[^.]+$/, '')))) return true;
    await scope.page().waitForTimeout(500);
  }
  return false; // không thấy tên file hiển thị — vẫn tiếp tục, kiểm tra lại ở bước sau
}

async function attachmentCount(page) {
  const t = await page.evaluate(() => (document.body.innerText.match(/FILE ĐÍNH KÈM \((\d+)\)/i) || [])[1]);
  return t === undefined ? null : Number(t);
}

/** Thêm ảnh vào thẻ đang mở (mục "File đính kèm" trong chi tiết thẻ). */
async function attachToDrawer(page, files) {
  const before = await attachmentCount(page);
  const input = page.locator('input[type=file]:not(#file-upload)').last(); // ô "Kéo thả hoặc bấm để đính kèm"
  await input.setInputFiles(files.map(f => ({ name: f.name, mimeType: f.mimeType, buffer: f.buffer })));
  const deadline = Date.now() + 60000;
  while (Date.now() < deadline) {
    await page.waitForTimeout(1000);
    const now = await attachmentCount(page);
    if (before !== null && now !== null && now >= before + files.length) return;
  }
  throw new Error('Chưa đính kèm được ảnh lên thẻ (easyhrm chưa nhận file) — sẽ thử lại');
}

async function createCard(page, task, onSubmitted) {
  const title = remoteTitle(task);
  const files = task.files || [];
  await page.getByRole('button', { name: /Thêm yêu cầu/ }).click();
  const modal = page.locator('.helpdesk-modal').filter({ hasText: 'Tạo yêu cầu mới' }).first();
  await modal.waitFor({ state: 'visible' });
  await modal.locator('input[type=text]').first().fill(title);
  if (task.project) {
    const projSel = modal.locator('select').first();
    const opts = await projSel.locator('option').allTextContents();
    const label = opts.find(o => cleanProject(o) === task.project);
    if (!label) throw new Error(`Không có dự án "${task.project}" trên easyhrm`);
    await projSel.selectOption({ label });
  }
  await modal.locator('select').filter({ has: page.locator('option', { hasText: 'Khẩn cấp' }) }).selectOption({ label: PRIORITY_TO_REMOTE[task.priority] });
  const desc = remoteDescription(task);
  if (desc) await modal.locator('textarea').first().fill(desc);
  if (files.length) await putFiles(modal, modal.locator('input[type=file]').first(), files);
  await modal.getByRole('button', { name: 'Lưu', exact: true }).click();
  // Đánh dấu "đã tạo" (và ảnh đã gửi) ngay khi bấm Lưu: nếu bước sau lỗi, lần thử lại không tạo trùng / gửi trùng ảnh
  await onSubmitted?.(title, files.map(f => f.id));
  try {
    await modal.waitFor({ state: 'hidden', timeout: 20000 });
  } catch {
    const msg = (await modal.innerText().catch(() => '')).split('\n').find(l => /bắt buộc|lỗi|không hợp lệ|vui lòng/i.test(l));
    throw new Error(`Form tạo thẻ không đóng sau khi Lưu${msg ? ': ' + msg : ''} — kiểm tra trên easyhrm`);
  }
  await settle(page);
}

/** Tìm mã thẻ vừa tạo: thẻ mới nhất có đúng tiêu đề, trong cột Yêu cầu mới/bất kỳ. */
async function findCreatedCode(page, task) {
  await widenDateRange(page);
  if (task.project) await selectProjectFilter(page, task.project);
  const want = (task.remote_title || remoteTitle(task)).replace(/\s+/g, ' ').trim();
  await searchTitle(page, want);
  const codes = await page.evaluate(w => [...document.querySelectorAll('.card')].map(card => {
    const badge = card.querySelector('.badge.font-monospace');
    const text = card.firstElementChild?.innerText.replace(/\s+/g, ' ').trim() || '';
    return badge && text.includes(w) ? badge.textContent.trim() : null;
  }).filter(Boolean), want);
  codes.sort((a, b) => Number(b.split('-')[1]) - Number(a.split('-')[1]));
  return codes[0] || null;
}

/**
 * Đồng bộ 1 công việc.
 *  - Chưa có mã & chưa tạo → tạo thẻ mới (gọi hooks.onCreated ngay sau khi Lưu để chống tạo trùng), rồi tìm mã.
 *  - Có mã → mở thẻ: lần đầu gắn thì lấy tiêu đề/cấp độ từ easyhrm về; sau đó đẩy trạng thái + cấp độ.
 * Trả về { ref, remoteTitle, pull: {title?, priority?} }.
 */
export async function pushTask(page, task, auth, hooks = {}) {
  await gotoKanban(page, auth);
  let ref = task.remote_ref;
  let firstLink = !task.synced_at && !task.remote_created && !!ref;
  let pendingFiles = task.files || [];

  if (!ref) {
    if (!task.remote_created) {
      await createCard(page, task, hooks.onCreated);
      pendingFiles = []; // ảnh đã đi kèm form tạo thẻ
    }
    ref = await findCreatedCode(page, task);
    if (!ref) throw new Error('Đã tạo thẻ nhưng chưa tìm thấy mã thẻ — sẽ thử lại (không tạo trùng)');
    await hooks.onRef?.(ref);
  }

  // Thẻ "Đã đóng" bị ẩn khỏi kanban: nếu việc đã xong mà không còn thấy thẻ thì coi như đã đóng, không báo lỗi
  if (task.status === 'done' && !(await findCard(page, ref, { titleHint: task.remote_title, project: task.project }))) {
    return { ref, remoteTitle: task.remote_title, pull: {}, note: 'Thẻ đã đóng trên easyhrm' };
  }
  await openCard(page, ref, { titleHint: task.remote_title, project: task.project });
  const remote = await readDrawer(page);
  const pull = {};
  if (firstLink) {
    if (remote.title && task.title === ref) pull.title = remote.title;
    if (PRIORITY_FROM_REMOTE[remote.priority]) pull.priority = PRIORITY_FROM_REMOTE[remote.priority];
  } else {
    await setSelect(page, drawerPriority(page), PRIORITY_TO_REMOTE[task.priority]);
  }
  // Ảnh thêm sau khi thẻ đã có → đưa vào mục "File đính kèm" (trước khi đổi trạng thái, vì thẻ hoàn thành có thể bị khoá)
  if (pendingFiles.length) {
    await attachToDrawer(page, pendingFiles);
    await hooks.onFilesSynced?.(pendingFiles.map(f => f.id));
  }
  const wantStatus = STATUS_TO_REMOTE[task.status];
  const alreadyDone = task.status === 'done' && DONE_REMOTE.includes(remote.status);
  if (!alreadyDone) await setSelect(page, drawerStatus(page), wantStatus);
  await closeDrawer(page);
  return { ref, remoteTitle: remote.title, pull };
}
