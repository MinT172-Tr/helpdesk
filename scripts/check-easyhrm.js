// Kiểm tra giao diện easyhrm (CHỈ ĐỌC) và in kết quả từng bước.
//   npm run check-easyhrm              # dùng tài khoản đang dùng app trên máy này
//   npm run check-easyhrm -- <username>
// Bước lỗi: ảnh chụp + HTML lưu ở data/diagnostics để sửa nhanh. Kết quả cập nhật luôn cho server (data/ui-health.json).
import 'dotenv/config';
import * as db from '../src/db.js';
import { checkEasyhrm } from '../src/uicheck.js';
import { DIAG_DIR } from '../src/uihealth.js';

const name = process.argv[2];
const users = db.listUsers().filter(u => !name || u.username === name);
if (!users.length) { console.error(name ? `Không có tài khoản "${name}" trong app` : 'Chưa có ai đăng nhập app'); process.exit(1); }

console.log('Đang kiểm tra giao diện easyhrm (chỉ đọc, ~1–2 phút)…');
const h = await checkEasyhrm(users, { force: true });
if (!h) { console.error('Không kiểm tra được (mạng hoặc phiên easyhrm hết hạn — đăng nhập lại trên app).'); process.exit(2); }
for (const c of h.checks) {
  console.log(`${c.ok ? (c.fallback ? ' ~ ' : ' ✓ ') : ' ✗ '} ${c.name}${c.detail ? ' — ' + c.detail : ''}${c.shot ? `  [${c.shot}]` : ''}`);
}
console.log(h.ok ? '\nỔn: đồng bộ chạy bình thường.' : `\nCó bước lỗi: đồng bộ phần đó tạm dừng. Ảnh chụp/HTML: ${DIAG_DIR}`);
process.exit(h.ok ? 0 : 3);
