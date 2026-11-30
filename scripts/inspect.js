// Mở trang kanban bằng phiên của 1 người dùng đã đăng nhập trên app, chụp lại để xác định cách tạo thẻ.
// Dùng:  npm run inspect -- <username> ["Text nút cần bấm"]
// Kết quả ở ./inspect-output/ (screenshot, html, danh sách nút & ô nhập).
import 'dotenv/config';
import { mkdirSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import * as db from '../src/db.js';
import { launch, openUserPage, gotoKanban } from '../src/easyhrm.js';
import { decrypt } from '../src/secret.js';

const [username, clickText] = process.argv.slice(2);
const user = db.listUsers().find(u => u.username.toLowerCase() === String(username).toLowerCase());
if (!user) {
  console.error(`Không thấy người dùng "${username}". Đăng nhập trên web app trước. Người dùng hiện có: ${db.listUsers().map(u => u.username).join(', ') || '(chưa có)'}`);
  process.exit(1);
}

const out = new URL('../inspect-output/', import.meta.url);
mkdirSync(out, { recursive: true });

async function dump(page, name) {
  await page.waitForTimeout(1500);
  await page.screenshot({ path: fileURLToPath(new URL(`${name}.png`, out)), fullPage: true });
  writeFileSync(new URL(`${name}.html`, out), await page.content());
  const controls = await page.evaluate(() => {
    const vis = el => !!(el.offsetWidth || el.offsetHeight || el.getClientRects().length);
    return [...document.querySelectorAll('button, a, input, textarea, select, [contenteditable=true], [role=button]')]
      .filter(vis).map(el => ({
        tag: el.tagName.toLowerCase(), type: el.type || undefined, id: el.id || undefined, name: el.name || undefined,
        cls: typeof el.className === 'string' ? el.className.slice(0, 80) : undefined,
        text: (el.innerText || el.value || el.placeholder || el.title || el.getAttribute('aria-label') || '').trim().slice(0, 60),
      }));
  });
  writeFileSync(new URL(`${name}.controls.json`, out), JSON.stringify(controls, null, 2));
  console.log(`→ ${name}: ${controls.length} controls, url=${page.url()}`);
}

const browser = await launch();
try {
  const page = await openUserPage(browser, user.id);
  await gotoKanban(page, { userId: user.id, username: user.username, getPassword: () => user.password_enc && decrypt(user.password_enc) });
  await dump(page, '01-kanban');
  if (clickText) {
    await page.getByText(clickText, { exact: false }).first().click();
    await dump(page, '02-after-click');
  }
} finally {
  await browser.close();
}
