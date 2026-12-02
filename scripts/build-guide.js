// Xuất hướng dẫn sử dụng ra file để gửi cho mọi người:
//   docs/Huong-dan-su-dung-Helpdesk-Notes.html  — 1 file duy nhất (CSS, JS, icon gộp sẵn), mở được không cần mạng
//   docs/Huong-dan-su-dung-Helpdesk-Notes.pdf   — bản in A4
// Nguồn: public/huong-dan.html (+ .css, .js) — bản trên app tại /huong-dan.html
//   npm run guide
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const pub = f => join(root, 'public', f);
const outDir = join(root, 'docs');
const base = 'Huong-dan-su-dung-Helpdesk-Notes';
mkdirSync(outDir, { recursive: true });

const icon = `data:image/png;base64,${readFileSync(pub('icons/icon-192.png')).toString('base64')}`;
const svg = `data:image/svg+xml;base64,${readFileSync(pub('icons/icon.svg')).toString('base64')}`;
const html = readFileSync(pub('huong-dan.html'), 'utf8')
  .replace('<link rel="stylesheet" href="huong-dan.css">', () => `<style>\n${readFileSync(pub('huong-dan.css'), 'utf8')}</style>`)
  .replace('<script src="huong-dan.js"></script>', () => `<script>\n${readFileSync(pub('huong-dan.js'), 'utf8')}</script>`)
  .replaceAll('src="icons/icon-192.png"', `src="${icon}"`)
  .replace('href="icons/icon.svg"', `href="${svg}"`);
if (/href="huong-dan\.css"|src="huong-dan\.js"/.test(html)) throw new Error('Chưa gộp được CSS/JS vào file');
const htmlPath = join(outDir, `${base}.html`);
writeFileSync(htmlPath, html);

const browser = await chromium.launch();
const page = await browser.newPage();
await page.goto('file:///' + htmlPath.replace(/\\/g, '/'), { waitUntil: 'networkidle' });
await page.emulateMedia({ media: 'print', colorScheme: 'light' });
await page.evaluate(() => document.querySelectorAll('details').forEach(d => { d.open = true; }));
await page.pdf({ path: join(outDir, `${base}.pdf`), format: 'A4', printBackground: true, margin: { top: '14mm', bottom: '14mm', left: '14mm', right: '14mm' } });
await browser.close();
console.log(`Đã xuất:\n  ${htmlPath}\n  ${join(outDir, `${base}.pdf`)}`);
