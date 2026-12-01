// Theo dõi giao diện easyhrm: app đọc/ghi easyhrm bằng cách thao tác trang web, nên khi easyhrm đổi giao diện
// cần (1) phát hiện sớm, (2) dừng ghi để không ghi sai, (3) lưu ảnh chụp + HTML để sửa nhanh, (4) tự chạy lại khi ổn.
// Trạng thái lưu ở data/ui-health.json (server và lệnh `npm run check-easyhrm` dùng chung).
import { readFileSync, writeFileSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import notifier from 'node-notifier';
import { dataDir } from './db.js';

const FILE = join(dataDir, 'ui-health.json');
export const DIAG_DIR = join(dataDir, 'diagnostics');
const KEEP_FILES = 40;

/** Lỗi do không tìm thấy thành phần giao diện mong đợi (khác lỗi mạng / sai mật khẩu). */
export class LayoutChanged extends Error {
  constructor(step, detail) {
    super(`Giao diện easyhrm đã thay đổi ở bước "${step}"${detail ? ': ' + detail : ''}`);
    this.step = step;
  }
}

const EMPTY = { ok: true, area: {}, checkedAt: null, checks: [], fallbacks: {}, notifiedAt: null };

export function getHealth() {
  try { return { ...EMPTY, ...JSON.parse(readFileSync(FILE, 'utf8')) }; } catch { return { ...EMPTY }; }
}
function save(h) { writeFileSync(FILE, JSON.stringify(h, null, 1)); }

/** Được phép ghi lên easyhrm ở khu vực này không ('helpdesk' | 'pm'). */
export const canWrite = area => getHealth().area[area] !== false;

/**
 * Ghi kết quả kiểm tra. checks: [{ name, area, ok, detail, fallback, shot }]
 * Khu vực nào có bước lỗi → tạm dừng ghi khu vực đó. Báo Windows 1 lần/ngày khi chuyển sang lỗi.
 */
export function recordCheck(checks) {
  const prev = getHealth();
  const area = {};
  for (const c of checks) if (c.area) area[c.area] = (area[c.area] ?? true) && c.ok;
  const ok = checks.every(c => c.ok);
  const h = { ...prev, ok, area, checks, checkedAt: new Date().toISOString() };
  const today = new Date().toLocaleDateString('sv-SE');
  if (!ok && (prev.ok || !String(prev.notifiedAt || '').startsWith(today))) {
    const bad = checks.filter(c => !c.ok).map(c => c.name);
    notifier.notify({
      title: 'easyhrm đổi giao diện — đã tạm dừng đồng bộ',
      message: `Bước lỗi: ${bad.join(', ')}. Việc trong app vẫn lưu bình thường, sẽ tự đồng bộ lại khi ổn.`,
      appID: 'Helpdesk Notes', sound: true, wait: false,
    });
    h.notifiedAt = new Date().toISOString();
  }
  if (ok && !prev.ok) console.log('[ui] giao diện easyhrm ổn trở lại — tiếp tục đồng bộ');
  save(h);
  return h;
}

/** Ghi nhận đã phải dùng cách đọc dự phòng (vẫn chạy được nhưng nên cập nhật code). */
export function noteFallback(step) {
  const h = getHealth();
  h.fallbacks = { ...h.fallbacks, [step]: new Date().toISOString() };
  save(h);
  console.warn(`[ui] dùng cách đọc dự phòng ở bước "${step}"`);
}

/** Lưu ảnh chụp + HTML trang hiện tại vào data/diagnostics (giữ ~20 lần gần nhất). Trả về tên file. */
export async function snapshot(page, label) {
  try {
    mkdirSync(DIAG_DIR, { recursive: true });
    const base = `${new Date().toISOString().replace(/[:.]/g, '-')}-${String(label).replace(/[^\w-]+/g, '_').slice(0, 40)}`;
    await page.screenshot({ path: join(DIAG_DIR, base + '.png'), fullPage: false }).catch(() => {});
    writeFileSync(join(DIAG_DIR, base + '.html'), await page.content().catch(() => ''));
    const all = readdirSync(DIAG_DIR).sort();
    for (const f of all.slice(0, Math.max(0, all.length - KEEP_FILES))) rmSync(join(DIAG_DIR, f), { force: true });
    return base;
  } catch { return null; }
}
