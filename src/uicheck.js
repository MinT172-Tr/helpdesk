// Chạy bài tự kiểm tra giao diện easyhrm (easyhrm.selfTest) và cập nhật uihealth.
//  - Khi khởi động, mỗi sáng, và khi đồng bộ gặp lỗi (tối đa 1 lần / 20 phút).
//  - Đang lỗi: kiểm tra lại theo lịch đọc kanban → đạt thì tự đồng bộ lại các việc đang chờ.
import * as db from './db.js';
import { launch, openUserPage, selfTest } from './easyhrm.js';
import { decrypt } from './secret.js';
import { getHealth, recordCheck } from './uihealth.js';

const MIN_GAP = 20 * 60_000;
let running = null;
let lastRun = 0;
const recoverHooks = [];

/** Đăng ký việc cần làm khi giao diện ổn trở lại (vd. đẩy các việc đang chờ). */
export const onRecover = fn => recoverHooks.push(fn);

/** Tài khoản dùng để kiểm tra: người dùng trên máy chạy server, không có thì người đầu tiên được phép. */
function pickUser(users) {
  const d = db.desktopUser();
  return (d && users.some(u => u.id === d.id) ? d : users[0]) || null;
}

/**
 * Chạy kiểm tra. force: bỏ qua giãn cách 20 phút. Trả về health mới, hoặc null nếu không kết luận được
 * (mạng / phiên hết hạn / không có tài khoản) — khi đó giữ nguyên trạng thái cũ.
 */
export const isChecking = () => !!running;

export function checkEasyhrm(users, { force = false, minGap = MIN_GAP } = {}) {
  if (running) return running;
  if (!force && Date.now() - lastRun < minGap) return Promise.resolve(null);
  lastRun = Date.now();
  running = (async () => {
    const user = pickUser(users);
    if (!user) return null;
    const wasOk = getHealth().ok;
    const auth = { userId: user.id, username: user.username, getPassword: () => (user.password_enc ? decrypt(user.password_enc) : null) };
    const browser = await launch();
    try {
      let checks;
      for (let attempt = 0; attempt < 2; attempt++) { // lỗi chập chờn: thử lại 1 lần trước khi kết luận
        const page = await openUserPage(browser, user.id);
        try { checks = await selfTest(page, auth); } finally { await page.context().close().catch(() => {}); }
        if (checks.every(c => c.ok)) break;
      }
      const h = recordCheck(checks);
      const bad = checks.filter(c => !c.ok);
      console.log(`[ui] kiểm tra giao diện easyhrm: ${bad.length ? 'LỖI ' + bad.map(c => c.name).join(', ') : 'ổn'}`);
      if (h.ok && !wasOk) for (const fn of recoverHooks) { try { fn(); } catch (e) { console.error('[ui]', e.message); } }
      return h;
    } catch (e) {
      console.warn('[ui] không kiểm tra được giao diện easyhrm:', String(e.message || e).split('\n')[0]);
      return null;
    } finally {
      await browser.close().catch(() => {});
    }
  })().finally(() => { running = null; });
  return running;
}
