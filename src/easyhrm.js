// Adapter tự động hoá hotro.easyhrm.vn (Blazor Server).
// - Xác thực: POST /api/auth/login (form Username/Password) → 302 + cookie; sai → 302 /login?error=invalid
// - Mỗi người dùng có phiên trình duyệt riêng: data/sessions/<userId>.json
// - Tạo/cập nhật thẻ trên /helpdesk-kanban: xem pushTask() bên dưới.
import { chromium } from 'playwright';
import { existsSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { dataDir } from './db.js';
import { LayoutChanged, noteFallback, snapshot } from './uihealth.js';

export { LayoutChanged };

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
  await waitKanbanReady(page);
  await page.waitForTimeout(800);
}

/**
 * Kanban sẵn sàng khi có .kanban-column, hoặc (dự phòng nếu easyhrm đổi class) trang có đủ tên 3 cột và ít nhất 1 mã thẻ.
 * Trang trống/lỗi máy chủ → lỗi thường (thử lại sau); có nội dung mà không nhận ra → LayoutChanged.
 */
async function waitKanbanReady(page) {
  try {
    await page.waitForFunction(cols => {
      if (document.querySelector('.kanban-column')) return true;
      const t = document.body?.innerText || '';
      return cols.every(c => t.includes(c)) && /\b[A-Z][A-Z0-9]*-\d+\b/.test(t);
    }, OPEN_COLUMNS.concat('Hoàn thành'), { timeout: 25000 });
  } catch {
    const text = await page.evaluate(() => document.body?.innerText || '').catch(() => '');
    if (text.trim().length < 80 || /unhandled error|Bad Gateway|Service Unavailable/i.test(text)) {
      throw new Error('easyhrm không phản hồi hoặc đang lỗi — sẽ thử lại');
    }
    await snapshot(page, 'mo-kanban');
    throw new LayoutChanged('mở kanban', 'không nhận ra bảng kanban (cột Yêu cầu mới / Đã tiếp nhận / Hoàn thành)');
  }
  if (!(await page.locator('.kanban-column').count())) noteFallback('mở kanban');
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
const OPEN_COLUMNS = ['Yêu cầu mới', 'Đã tiếp nhận'];
export const KNOWN_COLUMNS = ['Yêu cầu mới', 'Đã tiếp nhận', 'Hoàn thành', 'Đã đóng'];
const LOOKBACK_DAYS = 365;

const cleanProject = s => s.replace(/^[^\p{L}\p{N}]+/u, '').trim(); // bỏ "📁 "
const settle = page => page.waitForTimeout(1200);

/** Locator đầu tiên có mặt trên trang (thử lần lượt: cách chính → các cách dự phòng). */
async function firstPresent(...locators) {
  for (const l of locators) if (await l.count().catch(() => 0)) return l.first();
  return null;
}

/** Bộ lọc dự án: select có option "📁 …"; dự phòng: select có option "Tất cả dự án". Không có → null. */
async function projectFilter(page) {
  const opt = t => page.locator('select').filter({ has: page.locator('option', { hasText: t }) });
  return firstPresent(opt('📁'), opt(/Tất cả dự án/i));
}
const searchBox = page => firstPresent(page.locator('input[type=search]'), page.getByPlaceholder(/tìm/i));

/** Danh sách dự án người dùng được thấy (lấy từ bộ lọc Dự án). Không thấy bộ lọc → []. */
export async function readProjects(page) {
  const sel = await projectFilter(page);
  if (!sel) { noteFallback('bộ lọc dự án'); return []; }
  const opts = await sel.locator('option').allTextContents();
  return opts.map(cleanProject).filter(o => o && !/^Tất cả/i.test(o));
}

async function selectProjectFilter(page, project) {
  if (!project) return false;
  const sel = await projectFilter(page);
  if (!sel) return false;
  const opts = await sel.locator('option').allTextContents();
  const label = opts.find(o => cleanProject(o) === project);
  if (!label) return false;
  const current = await sel.evaluate(s => s.options[s.selectedIndex]?.text);
  if (current !== label) { await sel.selectOption({ label }); await settle(page); }
  return true;
}

async function widenDateRange(page, days = LOOKBACK_DAYS) {
  const from = await firstPresent(page.locator('input[type=date]'));
  if (!from) { noteFallback('bộ lọc ngày'); return; } // không có ô ngày → đọc với khoảng mặc định của easyhrm
  const d = new Date(); d.setDate(d.getDate() - days);
  const want = d.toLocaleDateString('en-CA');
  if ((await from.inputValue()) !== want) {
    await from.fill(want);
    await from.dispatchEvent('change');
    await settle(page);
  }
}

async function searchTitle(page, text) {
  const s = await searchBox(page);
  if (!s) { if (text) noteFallback('ô tìm kiếm'); return; } // không lọc được → tìm bằng cách cuộn
  if ((await s.inputValue()) === text) return;
  await s.fill(text);
  await s.press('Enter');
  await settle(page);
}

const CODE_SRC = '^[A-Z][A-Z0-9]*-\\d+$';

/** Nhãn mã thẻ trên kanban (cách chính: .card .badge.font-monospace; dự phòng: phần tử có đúng chữ mã thẻ). */
async function cardBadge(page, code) {
  return firstPresent(
    page.locator('.card .badge.font-monospace', { hasText: new RegExp(`^\\s*${code}\\s*$`) }),
    page.getByText(code, { exact: true }),
  );
}

const countCodes = page => page.evaluate(src => {
  const re = new RegExp(src);
  return [...document.querySelectorAll('body *')].filter(el => el.children.length === 0 && re.test((el.textContent || '').trim())).length;
}, CODE_SRC);

/** Cuộn các cột để tải thêm thẻ. Trả về true nếu có thêm thẻ. */
async function loadMore(page) {
  const before = await countCodes(page);
  await page.evaluate(() => {
    const cols = document.querySelectorAll('.kanban-column');
    const roots = cols.length ? [...cols] : [document.body]; // dự phòng: cuộn mọi vùng cuộn được trên trang
    for (const col of roots) {
      for (const el of [col, ...col.querySelectorAll('*')]) {
        if (el.scrollHeight > el.clientHeight + 10 && /(auto|scroll)/.test(getComputedStyle(el).overflowY)) el.scrollTop = el.scrollHeight;
      }
    }
    window.scrollTo(0, document.body.scrollHeight);
  });
  await page.waitForTimeout(1500);
  return (await countCodes(page)) > before;
}

/**
 * Chạy trong trình duyệt. Đọc thẻ trên kanban:
 *  - 'primary' : theo class hiện tại của easyhrm (.kanban-column / .card / .badge.font-monospace)
 *  - 'fallback': theo nội dung — mã thẻ dạng ABC-123, tên cột, nhãn cấp độ (vẫn chạy khi easyhrm đổi class/bố cục)
 * mode 'auto' = primary, không ra thẻ nào thì fallback.
 */
function readCardsInPage({ project, mode, codeSrc, cols, prios }) {
  const CODE = new RegExp(codeSrc);
  const clean = s => (s || '').replace(/\s+/g, ' ').trim();
  const visible = el => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; };

  const primary = () => [...document.querySelectorAll('.kanban-column')].flatMap(col => {
    const column = (col.innerText || '').split('\n').map(s => s.trim()).find(Boolean) || '';
    return [...col.querySelectorAll('.card')].map(card => {
      const head = card.firstElementChild;
      const codeEl = head?.querySelector('.badge.font-monospace');
      if (!codeEl) return null;
      const code = codeEl.textContent.trim();
      const titleBox = codeEl.parentElement;
      const title = clean((titleBox?.textContent || '').replace(code, ''));
      const desc = card.children[1] && !card.children[1].querySelector('.badge') ? card.children[1].textContent.trim() : '';
      return {
        code, title, column, project,
        assignee: card.querySelector('[title^="Người xử lý"]')?.textContent.trim() || null,
        priority: card.querySelector('[title="Cấp độ"]')?.textContent.trim() || null,
        description: desc.replace(/\n{3,}/g, '\n\n').slice(0, 10000),
      };
    }).filter(c => c && CODE.test(c.code));
  });

  const fallback = () => {
    const skip = el => el.closest('select,option,script,style,[role=dialog],dialog,.modal');
    const codeEls = [...document.querySelectorAll('body *')]
      .filter(el => el.children.length === 0 && CODE.test(clean(el.textContent)) && !skip(el) && visible(el));
    const centerX = el => { const r = el.getBoundingClientRect(); return r.left + r.width / 2; };
    // Tiêu đề cột: phần tử nhỏ nhất có chữ bắt đầu bằng tên cột (cho phép kèm số đếm).
    // Mỗi tên cột chọn 1 ứng viên có nhiều mã thẻ nằm thẳng bên dưới nhất (loại chữ trạng thái trong thẻ, ô lọc…)
    const headerOf = el => {
      const t = clean(el.textContent);
      return cols.find(c => t.startsWith(c) && t.length <= c.length + 12 && !/[A-Z]+-\d+/.test(t));
    };
    const cands = [...document.querySelectorAll('body *')]
      .filter(el => !skip(el) && visible(el) && headerOf(el) && ![...el.children].some(ch => headerOf(ch)));
    const codePos = codeEls.map(el => { const r = el.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top }; });
    const score = el => {
      const r = el.getBoundingClientRect();
      return codePos.filter(p => p.y > r.top && Math.abs(p.x - (r.left + r.width / 2)) < Math.max(r.width, 120)).length * 1e6 - r.top;
    };
    const headers = cols.map(name => cands.filter(el => headerOf(el) === name).sort((a, b) => score(b) - score(a))[0])
      .filter(Boolean).map(el => ({ el, name: headerOf(el), x: centerX(el) }));
    // Thẻ = phần tử tổ tiên lớn nhất chỉ chứa đúng 1 mã và không chứa tiêu đề cột
    const hits = new Map();
    for (const el of codeEls) for (let a = el.parentElement; a && a !== document.body; a = a.parentElement) hits.set(a, (hits.get(a) || 0) + 1);
    const cards = codeEls.map(el => {
      let card = el;
      for (let p = card.parentElement; p && p !== document.body && hits.get(p) === 1 && !headers.some(h => p.contains(h.el)); p = p.parentElement) card = p;
      return { el, card };
    });
    const columnOf = card => {
      for (let a = card.parentElement; a && a !== document.body; a = a.parentElement) {
        const hs = headers.filter(h => a.contains(h.el));
        if (hs.length === 1) return hs[0].name;
        if (hs.length > 1) break;
      }
      // dự phòng: tiêu đề cột thẳng hàng theo chiều ngang
      const x = centerX(card);
      return headers.slice().sort((a, b) => Math.abs(a.x - x) - Math.abs(b.x - x))[0]?.name || '';
    };
    return cards.map(({ el, card }) => {
      const code = clean(el.textContent);
      const lines = (card.innerText || '').split('\n').map(clean).filter(Boolean);
      const own = clean((el.parentElement?.textContent || '').replace(code, ''));
      const title = (own && own.length < 400 ? own : '') || lines.map(l => clean(l.replace(code, '')))
        .find(l => l.length >= 3 && !prios.includes(l) && !cols.includes(l) && !/^[\d\s/:.-]+$/.test(l)) || '';
      return {
        code, title, column: columnOf(card), project,
        assignee: card.querySelector('[title^="Người xử lý"]')?.textContent.trim() || null,
        priority: card.querySelector('[title="Cấp độ"]')?.textContent.trim() || lines.find(l => prios.includes(l)) || null,
        description: '',
      };
    });
  };

  if (mode === 'fallback') return { strategy: 'fallback', cards: fallback() };
  const p = primary();
  if (p.length || mode === 'primary') return { strategy: 'primary', cards: p };
  return { strategy: 'fallback', cards: fallback() };
}

/** Đọc mọi thẻ đang hiển thị trên kanban. Trả về { strategy, cards }. */
export async function readCards(page, project = null, mode = 'auto') {
  return page.evaluate(readCardsInPage, {
    project, mode, codeSrc: CODE_SRC, cols: KNOWN_COLUMNS, prios: Object.values(PRIORITY_TO_REMOTE),
  });
}

/** Như readCards nhưng chờ easyhrm render xong (số thẻ ổn định 2 lần liên tiếp; tối đa ~12 giây nếu chưa có thẻ). */
async function readCardsSettled(page, project = null) {
  let last = await readCards(page, project);
  for (let i = 0; i < 12; i++) {
    await page.waitForTimeout(1000);
    const now = await readCards(page, project);
    if (now.cards.length && now.cards.length === last.cards.length) return now;
    last = now;
  }
  return last;
}

/**
 * Quét kanban hỗ trợ để đồng bộ ngược: mọi dự án, thẻ tạo trong `days` ngày gần nhất.
 * Cột đang mở tải đủ; cột "Hoàn thành" chỉ tải thêm vài trang (đủ để bắt thẻ vừa hoàn thành).
 * Không đọc được thẻ nào → LayoutChanged (không áp dụng gì vào app).
 */
export async function scanHelpdesk(page, auth, { days = 90, extraPages = 2 } = {}) {
  await gotoKanban(page, auth);
  await widenDateRange(page, days);
  await searchTitle(page, '');
  const all = new Map();
  let usedFallback = false;
  const projects = await readProjects(page);
  for (const project of projects.length ? projects : [null]) {
    await selectProjectFilter(page, project);
    for (let i = 0; i < extraPages; i++) if (!(await loadMore(page))) break;
    const r = await readCardsSettled(page, project);
    if (r.strategy === 'fallback' && r.cards.length) usedFallback = true;
    for (const c of r.cards) if (!all.has(c.code)) all.set(c.code, c);
  }
  if (!all.size) {
    await snapshot(page, 'doc-the');
    throw new LayoutChanged('đọc thẻ', 'không đọc được thẻ nào trên kanban');
  }
  if (usedFallback) noteFallback('đọc thẻ');
  return [...all.values()];
}

/**
 * Thẻ đã gắn với việc đang mở trong app nhưng lượt quét không thấy (thường đã Hoàn thành từ lâu, nằm sâu trong cột
 * nên không được tải): lọc kanban theo tiêu đề để đọc đúng cột hiện tại của từng thẻ.
 * wanted: [{ code, title, project }]. Trả về các thẻ tìm được (cùng dạng với scanHelpdesk).
 */
export async function lookupCards(page, wanted) {
  if (!wanted.length) return [];
  await widenDateRange(page, 90);
  const projects = await readProjects(page);
  const found = [];
  try {
    for (const w of wanted) {
      const order = w.project && projects.includes(w.project) ? [w.project] : projects.length ? projects : [null];
      for (const p of order) {
        await selectProjectFilter(page, p);
        await searchTitle(page, String(w.title || '').slice(0, 80));
        const hit = (await readCardsSettled(page, p)).cards.find(c => c.code === w.code);
        if (hit) { found.push(hit); break; }
      }
    }
  } finally {
    await searchTitle(page, '').catch(() => {});
  }
  return found;
}

/** Tìm thẻ theo mã trên kanban (thử từng dự án, nới khoảng ngày, cuộn để tải thêm). */
async function findCard(page, code, { titleHint, project } = {}) {
  await widenDateRange(page);
  const projects = await readProjects(page);
  const order = !projects.length ? [null]
    : project && projects.includes(project) ? [project, ...projects.filter(p => p !== project)] : projects;
  for (const p of order) {
    await selectProjectFilter(page, p);
    for (const q of titleHint ? [titleHint, ''] : ['']) {
      await searchTitle(page, q);
      for (let i = 0; i < 15; i++) {
        const badge = await cardBadge(page, code);
        if (badge) return badge;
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
  try {
    await page.getByText('Chi tiết yêu cầu').first().waitFor({ state: 'visible' });
  } catch {
    await snapshot(page, 'chi-tiet-the');
    throw new LayoutChanged('mở chi tiết thẻ', 'bấm mã thẻ nhưng không thấy khung "Chi tiết yêu cầu"');
  }
  await page.getByText(code, { exact: true }).last().waitFor();
  await settle(page);
  // Ô Trạng thái và Cấp độ phải tìm được trước khi đọc/ghi
  for (const [name, sel] of [['Trạng thái', drawerStatus(page)], ['Cấp độ', drawerPriority(page)]]) {
    if (!(await sel.count())) {
      await snapshot(page, 'chi-tiet-the');
      await closeDrawer(page);
      throw new LayoutChanged('mở chi tiết thẻ', `không thấy ô ${name}`);
    }
  }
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

/**
 * Mở form "Tạo yêu cầu mới". Các ô tìm theo nhãn / chữ gợi ý / nội dung trước, theo vị trí sau cùng.
 * Thiếu ô bắt buộc → đóng form, LayoutChanged. Trả về { modal, f }.
 */
export async function openCreateForm(page) {
  const btn = await firstPresent(page.getByRole('button', { name: /Thêm yêu cầu/ }), page.getByText(/^\s*\+?\s*Thêm yêu cầu\s*$/));
  if (!btn) {
    await snapshot(page, 'nut-them-yeu-cau');
    throw new LayoutChanged('form tạo yêu cầu', 'không thấy nút "Thêm yêu cầu"');
  }
  await btn.click();
  const modal = page.locator('.helpdesk-modal, .modal, [role=dialog], dialog').filter({ hasText: 'Tạo yêu cầu mới' }).last();
  try {
    // easyhrm đang bận render có thể bỏ lỡ cú bấm → bấm lại 1 lần
    await modal.waitFor({ state: 'visible', timeout: 8000 }).catch(async () => { await btn.click(); await modal.waitFor({ state: 'visible', timeout: 12000 }); });
  } catch {
    await snapshot(page, 'form-tao');
    await page.keyboard.press('Escape').catch(() => {});
    throw new LayoutChanged('form tạo yêu cầu', 'không thấy form "Tạo yêu cầu mới"');
  }
  const f = {
    title: await firstPresent(modal.getByLabel(/Tiêu đề/i), modal.getByPlaceholder(/tiêu đề/i), modal.locator('input[type=text]')),
    priority: await firstPresent(modal.locator('select').filter({ has: page.locator('option', { hasText: 'Khẩn cấp' }) })),
    description: await firstPresent(modal.getByLabel(/Mô tả/i), modal.getByPlaceholder(/mô tả/i), modal.locator('textarea')),
    save: await firstPresent(modal.getByRole('button', { name: 'Lưu', exact: true }), modal.getByRole('button', { name: /^\s*(Lưu|Tạo)/ })),
    file: await firstPresent(modal.locator('input[type=file]')),
  };
  const missing = Object.entries({ title: 'Tiêu đề', priority: 'Cấp độ', description: 'Mô tả', save: 'nút Lưu' }).filter(([k]) => !f[k]).map(([, v]) => v);
  if (missing.length) {
    await snapshot(page, 'form-tao');
    await closeForm(page, modal);
    throw new LayoutChanged('form tạo yêu cầu', `không thấy ô ${missing.join(', ')}`);
  }
  return { modal, f };
}

/** Đóng form mà không lưu (Huỷ / Đóng, không có thì Esc). */
export async function closeForm(page, modal) {
  const cancel = await firstPresent(modal.getByRole('button', { name: /^\s*(Huỷ|Hủy|Đóng)\s*$/ }));
  if (cancel) await cancel.click().catch(() => {}); else await page.keyboard.press('Escape').catch(() => {});
  await modal.waitFor({ state: 'hidden', timeout: 5000 }).catch(() => {});
}

async function createCard(page, task, onSubmitted) {
  const title = remoteTitle(task);
  const files = task.files || [];
  const { modal, f } = await openCreateForm(page);
  await f.title.fill(title);
  let projSel = null;
  if (task.project) {
    projSel = await firstPresent(modal.locator('select').filter({ has: page.locator('option', { hasText: task.project }) }));
    const opts = projSel ? await projSel.locator('option').allTextContents() : [];
    const label = opts.find(o => cleanProject(o) === task.project);
    if (!label) { await closeForm(page, modal); throw new Error(`Không có dự án "${task.project}" trên easyhrm`); }
    await projSel.selectOption({ label });
  }
  await f.priority.selectOption({ label: PRIORITY_TO_REMOTE[task.priority] });
  // Yêu cầu từ bot Zalo: để trống người phụ trách (form mặc định là người tạo) — ai nhận việc thì vào easyhrm tự nhận
  let assignSel = null;
  if (task.origin === 'zalo') {
    assignSel = await firstPresent(modal.locator('select').filter({ has: page.locator('option', { hasText: 'Chọn nhân viên' }) }));
    const none = assignSel ? (await assignSel.locator('option').allTextContents()).find(o => /Chọn nhân viên/.test(o)) : null;
    if (!none) {
      await snapshot(page, 'form-tao');
      await closeForm(page, modal);
      throw new LayoutChanged('form tạo yêu cầu', 'không thấy ô "Người phụ trách" với lựa chọn "— Chọn nhân viên —"');
    }
    await assignSel.selectOption({ label: none });
  }
  const desc = remoteDescription(task);
  if (desc) await f.description.fill(desc);
  // Đọc lại form trước khi Lưu: nếu easyhrm đổi bố cục khiến điền nhầm ô thì huỷ, không tạo thẻ sai
  const wrong = [];
  if ((await f.title.inputValue()).trim() !== title) wrong.push('tiêu đề');
  if ((await selectedText(f.priority)) !== PRIORITY_TO_REMOTE[task.priority]) wrong.push('cấp độ');
  if (projSel && cleanProject((await selectedText(projSel)) || '') !== task.project) wrong.push('dự án');
  if (assignSel && !/Chọn nhân viên/.test((await selectedText(assignSel)) || '')) wrong.push('người phụ trách');
  if (desc && (await f.description.inputValue()).trim() !== desc.trim()) wrong.push('mô tả');
  if (wrong.length) {
    await snapshot(page, 'form-tao-sai');
    await closeForm(page, modal);
    throw new LayoutChanged('form tạo yêu cầu', `điền chưa đúng ô ${wrong.join(', ')} — đã huỷ, chưa tạo thẻ`);
  }
  if (files.length && f.file) await putFiles(modal, f.file, files);
  await f.save.click();
  // Đánh dấu "đã tạo" (và ảnh đã gửi) ngay khi bấm Lưu: nếu bước sau lỗi, lần thử lại không tạo trùng / gửi trùng ảnh
  await onSubmitted?.(title, f.file ? files.map(x => x.id) : []);
  try {
    await modal.waitFor({ state: 'hidden', timeout: 20000 });
  } catch {
    const msg = (await modal.innerText().catch(() => '')).split('\n').find(l => /bắt buộc|lỗi|không hợp lệ|vui lòng/i.test(l));
    throw new Error(`Form tạo thẻ không đóng sau khi Lưu${msg ? ': ' + msg : ''} — kiểm tra trên easyhrm`);
  }
  await settle(page);
}

/** Tìm mã thẻ vừa tạo: thẻ mới nhất có đúng tiêu đề. */
async function findCreatedCode(page, task) {
  await widenDateRange(page);
  if (task.project) await selectProjectFilter(page, task.project);
  const want = (task.remote_title || remoteTitle(task)).replace(/\s+/g, ' ').trim();
  await searchTitle(page, want);
  const { cards } = await readCards(page, task.project);
  const codes = cards.filter(c => c.title.includes(want)).map(c => c.code);
  codes.sort((a, b) => Number(b.split('-')[1]) - Number(a.split('-')[1]));
  return codes[0] || null;
}

/**
 * Đồng bộ 1 công việc.
 *  - Chưa có mã & chưa tạo → tạo thẻ mới (gọi hooks.onCreated ngay sau khi Lưu để chống tạo trùng), rồi tìm mã.
 *  - Có mã → mở thẻ: lần đầu gắn thì lấy tiêu đề/cấp độ từ easyhrm về; sau đó đẩy trạng thái + cấp độ.
 * Trả về { ref, remoteTitle, pull: {title?, priority?} }.
 */
// Tab "Thảo luận" trong khung chi tiết thẻ (khác tab "🔒 Thảo luận với kỹ thuật")
const discussionTab = page => page.locator('button:visible').filter({ hasText: /^\s*Thảo luận\s*\d*\s*$/ }).first();
async function discussionBox(page) {
  const byHint = page.locator('textarea[placeholder*="phản hồi" i]:visible');
  return (await byHint.count()) ? byHint.last() : page.locator('textarea:visible').last();
}
const pageText = page => page.evaluate(() => document.body.innerText.replace(/\s+/g, ' '));

/** Đăng từng câu vào tab Thảo luận của thẻ đang mở. Câu đã có trong luồng thì bỏ qua (chạy lại không đăng trùng). */
async function postDiscussion(page, messages) {
  const tab = discussionTab(page);
  if (!(await tab.count())) {
    await snapshot(page, 'thao-luan');
    throw new LayoutChanged('tab Thảo luận', 'không thấy tab "Thảo luận" trong chi tiết thẻ');
  }
  await tab.click();
  await settle(page);
  for (const msg of messages) {
    const probe = msg.replace(/\s+/g, ' ').trim().slice(0, 80);
    if ((await pageText(page)).includes(probe)) continue;
    const box = await discussionBox(page);
    if (!(await box.count())) {
      await snapshot(page, 'thao-luan');
      throw new LayoutChanged('tab Thảo luận', 'không thấy ô nhập phản hồi');
    }
    await box.fill(msg);
    const send = page.locator('button:visible').filter({ hasText: /^\s*Gửi\b/ }).last();
    if (await send.count()) await send.click();
    else await box.press('Enter');
    try {
      await page.waitForFunction(p => document.body.innerText.replace(/\s+/g, ' ').includes(p), probe, { timeout: 15000 });
    } catch {
      await snapshot(page, 'thao-luan');
      throw new Error('Đã gửi lý do vào Thảo luận nhưng chưa thấy hiện lên — sẽ thử lại');
    }
    await settle(page);
  }
}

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
  // Lý do chưa hoàn thành → đăng vào tab "Thảo luận" (trước khi đổi trạng thái, thẻ hoàn thành có thể bị khoá)
  if (task.reasons?.length) {
    await postDiscussion(page, task.reasons.map(r => r.text));
    await hooks.onReasonsSynced?.(task.reasons.map(r => r.id));
    await page.locator('button:visible').filter({ hasText: /^\s*Chi tiết\s*$/ }).first().click();
    await settle(page);
  }
  const wantStatus = STATUS_TO_REMOTE[task.status];
  const alreadyDone = task.status === 'done' && DONE_REMOTE.includes(remote.status);
  if (!alreadyDone) await setSelect(page, drawerStatus(page), wantStatus);
  await closeDrawer(page);
  return { ref, remoteTitle: remote.title, pull };
}

// ---------------------------------------------------------------------------
// Tự kiểm tra giao diện easyhrm (CHỈ ĐỌC: mở thẻ rồi Esc, mở form tạo rồi Huỷ — không lưu gì).
// Mỗi bước: { name, area, ok, detail, fallback, shot }. area 'helpdesk' | 'pm': bước lỗi → tạm dừng ghi khu vực đó.
// Lỗi không phải do giao diện (mạng, phiên hết hạn) ở bước đầu → ném lỗi (không kết luận được).
// ---------------------------------------------------------------------------
export const PM_TABLE_HEADERS = ['Khách hàng', 'Giải pháp', 'Người phụ trách', 'Trạng thái', 'Tiến độ', 'Thời gian dự án']; // pm.js đọc theo đúng thứ tự cột này

export async function selfTest(page, auth) {
  const checks = [];
  const step = async (name, area, fn) => {
    try {
      const r = await fn();
      checks.push({ name, area, ok: true, detail: r?.detail || null, fallback: !!r?.fallback });
      return r || {};
    } catch (e) {
      const shot = await snapshot(page, 'kiem-tra-' + name);
      checks.push({ name, area, ok: false, detail: String(e.message || e).split('\n')[0].slice(0, 300), shot });
      return null;
    }
  };

  try {
    await gotoKanban(page, auth);
    checks.push({ name: 'Mở kanban hỗ trợ', area: 'helpdesk', ok: true });
  } catch (e) {
    if (!(e instanceof LayoutChanged)) throw e;
    checks.push({ name: 'Mở kanban hỗ trợ', area: 'helpdesk', ok: false, detail: e.message });
  }

  if (checks[0].ok) {
    await step('Cột trạng thái', 'helpdesk', async () => {
      const missing = await page.evaluate(cols => cols.filter(c => !document.body.innerText.includes(c)), OPEN_COLUMNS.concat('Hoàn thành'));
      if (missing.length) throw new LayoutChanged('cột trạng thái', `không thấy cột ${missing.join(', ')}`);
    });
    const filters = await step('Bộ lọc dự án / ngày / tìm kiếm', 'helpdesk', async () => {
      const lacking = [];
      if (!(await projectFilter(page))) lacking.push('dự án');
      if (!(await page.locator('input[type=date]').count())) lacking.push('ngày');
      if (!(await searchBox(page))) lacking.push('tìm kiếm');
      // Thiếu bộ lọc vẫn đọc/ghi được (chậm hơn) → không chặn, chỉ cảnh báo
      return lacking.length ? { fallback: true, detail: `không thấy bộ lọc ${lacking.join(', ')} — dùng cách dự phòng` } : null;
    });
    const read = await step('Đọc thẻ', 'helpdesk', async () => {
      await widenDateRange(page, 30);
      let r = await readCardsSettled(page);
      if (!r.cards.length && (await loadMore(page))) r = await readCardsSettled(page);
      if (!r.cards.length) throw new LayoutChanged('đọc thẻ', 'không đọc được thẻ nào');
      const odd = [...new Set(r.cards.map(c => c.column).filter(c => !KNOWN_COLUMNS.includes(c)))];
      if (odd.length) throw new LayoutChanged('đọc thẻ', `không nhận ra cột: ${odd.slice(0, 3).join(', ')}`);
      if (r.cards.every(c => !c.title)) throw new LayoutChanged('đọc thẻ', 'đọc được mã nhưng không đọc được tiêu đề');
      return {
        fallback: r.strategy === 'fallback',
        detail: `${r.cards.length} thẻ${r.strategy === 'fallback' ? ' (cách đọc dự phòng)' : ''}`,
        sample: r.cards.find(c => OPEN_COLUMNS.includes(c.column)) || r.cards[0],
      };
    });
    if (read?.sample) {
      await step('Chi tiết thẻ (trạng thái, cấp độ)', 'helpdesk', async () => {
        await openCard(page, read.sample.code, { titleHint: read.sample.title, project: read.sample.project });
        const opts = async sel => (await sel.locator('option').allTextContents()).map(s => s.trim());
        const st = await opts(drawerStatus(page));
        const pr = await opts(drawerPriority(page));
        await closeDrawer(page);
        const lack = [...new Set(Object.values(STATUS_TO_REMOTE)), 'Đã đóng'].filter(x => !st.includes(x))
          .concat(Object.values(PRIORITY_TO_REMOTE).filter(x => !pr.includes(x)));
        if (lack.length) throw new LayoutChanged('chi tiết thẻ', `thiếu lựa chọn ${lack.join(', ')}`);
        return { detail: read.sample.code };
      });
      if (await page.getByText('Chi tiết yêu cầu').first().isVisible().catch(() => false)) await gotoKanban(page, auth);
    }
    await step('Form tạo yêu cầu', 'helpdesk', async () => {
      const { modal, f } = await openCreateForm(page);
      const pr = (await f.priority.locator('option').allTextContents()).map(s => s.trim());
      await closeForm(page, modal);
      const lack = Object.values(PRIORITY_TO_REMOTE).filter(x => !pr.includes(x));
      if (lack.length) throw new LayoutChanged('form tạo yêu cầu', `ô Cấp độ thiếu ${lack.join(', ')}`);
    });
    void filters;
  }

  await step('Danh sách dự án (Quản trị dự án)', 'pm', async () => {
    await page.goto(`${baseUrl()}/customer-kanban`, { waitUntil: 'domcontentloaded' });
    try { await page.locator('table tbody tr').first().waitFor({ timeout: 25000 }); }
    catch { throw new LayoutChanged('danh sách dự án', 'không thấy bảng dự án'); }
    const { heads, ids } = await page.evaluate(() => ({
      heads: [...document.querySelectorAll('table thead th')].map(th => th.innerText.replace(/\s+/g, ' ').trim()),
      ids: [...document.querySelectorAll('table tbody tr')].map(tr => Number(((tr.querySelector('td')?.innerText || '').match(/#(\d+)/) || [])[1])).filter(Boolean),
    }));
    const lack = PM_TABLE_HEADERS.filter((h, i) => !(heads[i] || '').startsWith(h));
    if (lack.length) throw new LayoutChanged('danh sách dự án', `cột bảng đã đổi (mong đợi ${PM_TABLE_HEADERS.join(' | ')}; thấy ${heads.join(' | ')})`);
    if (!ids.length) throw new LayoutChanged('danh sách dự án', 'không đọc được mã dự án #id');
    return { detail: `${ids.length} dự án trang đầu`, ids };
  }).then(async r => {
    if (!r?.ids) return;
    await step('Bảng công việc dự án', 'pm', async () => {
      for (const id of r.ids.slice(0, 5)) { // tìm 1 dự án có task để đối chiếu
        await page.goto(`${baseUrl()}/customer/${id}/kanban`, { waitUntil: 'domcontentloaded' });
        try { await page.locator('.kanban-column').first().or(page.getByText('chưa có board Kanban')).first().waitFor({ timeout: 25000 }); }
        catch { throw new LayoutChanged('bảng công việc dự án', `không nhận ra bảng của dự án #${id}`); }
        await page.waitForTimeout(1200);
        const { shown, read } = await page.evaluate(() => ({
          shown: [...document.querySelectorAll('body *')].filter(el => el.children.length === 0 && /^#\d+$/.test((el.textContent || '').trim())).length,
          read: document.querySelectorAll('.kanban-column .task-card .badge.font-monospace').length,
        }));
        if (!shown) continue;
        if (read < shown) throw new LayoutChanged('bảng công việc dự án', `dự án #${id}: thấy ${shown} task, đọc được ${read}`);
        return { detail: `dự án #${id}: ${read} task` };
      }
      return { detail: 'các dự án đầu chưa có task để đối chiếu' };
    });
  });
  return checks;
}
