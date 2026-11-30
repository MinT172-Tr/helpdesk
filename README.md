# Helpdesk Notes

Web app ghi chú công việc đang xử lý, tự đồng bộ lên https://hotro.easyhrm.vn/helpdesk-kanban, nhắc việc hằng ngày bằng thông báo Windows, kèm dashboard theo dõi.

## Cài đặt
```powershell
npm run setup        # cài thư viện + Chromium cho Playwright
npm start            # http://localhost:5080
```
Mở web, đăng nhập bằng tài khoản hotro.easyhrm.vn của bạn. Mỗi người dùng tài khoản riêng, và công việc, dashboard, phiên đồng bộ của từng người được tách riêng.

Cấu hình tuỳ chọn: copy `.env.example` thành `.env`.
Tự chạy khi mở máy: `powershell -ExecutionPolicy Bypass -File scripts\install-autostart.ps1` (thêm `-Public` để mở luôn link public).

## Dùng từ thiết bị khác
### Tailscale (khuyên dùng — link cố định)
```powershell
npm run tailscale              # Serve: chỉ thiết bị trong tailnet → https://<tên-máy>.<tailnet>.ts.net
npm run tailscale -- -Funnel   # mở công khai ra internet
npm run tailscale -- -Off      # tắt
```
- Cần cài Tailscale và đăng nhập. Lần đầu, tailnet phải bật Serve/Funnel (script in ra link để bấm Enable).
- Cấu hình nằm trong dịch vụ Tailscale, khởi động lại máy vẫn giữ. Link hiện trong app → Thống kê.

### Cloudflare Quick Tunnel (link tạm)
```powershell
npm run public       # tải cloudflared (lần đầu) và in ra link https://xxxx.trycloudflare.com
```
- Link HTTPS miễn phí qua Cloudflare Quick Tunnel, không cần tài khoản. Link **đổi mỗi lần chạy lại** và hiện trong app → Thống kê → "Truy cập từ thiết bị khác".
- Máy chạy app phải luôn bật. Muốn link cố định thì dùng Cloudflare Tunnel có tên miền riêng hoặc triển khai lên server.
- Server vẫn chỉ nghe `127.0.0.1`; tunnel kết nối từ chính máy này. App tin `X-Forwarded-*` chỉ từ loopback, tự bật cookie `Secure` + HSTS khi chạy qua HTTPS.

## Tạo yêu cầu từ tin nhắn Zalo (copy → dán)
- **Mọi máy, không cần cài gì:** copy tin nhắn → chuyển sang app/tab Helpdesk Notes → `Ctrl+V` (ngoài ô nhập) hoặc `Ctrl+Shift+H`.
  Form "Yêu cầu hỗ trợ" tự điền: công việc = câu đầu (bỏ lời chào), mô tả = toàn bộ tin, ảnh dán vào → đính kèm.
- **Máy chạy server:** bấm `Ctrl+Shift+H` ngay trong Zalo (cần script chạy nền):
  ```powershell
  npm run hotkey                 # chạy thử (biểu tượng ở khay hệ thống)
  npm run hotkey -- -Install     # tự chạy khi đăng nhập Windows;  -Uninstall để gỡ;  -Key J để đổi phím
  ```
  App/web đang mở → điền vào cửa sổ đó (không mở tab mới); chưa mở → mở bằng app đã cài (giao thức `web+helpdesk:`), không có app thì mở web.
  Script chỉ gửi được tới server trên chính máy này, kèm khoá trong `data/local.key`; nội dung dùng 1 lần, hết hạn sau 10 phút.
- **Đoán khách hàng:** MST trùng ticket cũ → tên khách hàng đã có / dự án easyhrm (không phân biệt dấu) → cụm "Công ty / Bệnh viện / BV …" trong tin.

## Cài như ứng dụng trên máy tính (PWA)
Mở app bằng Chrome/Edge (localhost hoặc link public) → bấm nút **Cài app** trên thanh trên cùng (hoặc biểu tượng cài đặt ở thanh địa chỉ). App có cửa sổ riêng, biểu tượng trên Start menu/Desktop/taskbar.

## Cách hoạt động
- **Đăng nhập:** app gửi tài khoản/mật khẩu tới `POST /api/auth/login` của easyhrm để kiểm tra. Đúng thì lưu cookie easyhrm của người đó vào `data/sessions/<id>.json` và tạo phiên app (cookie `HttpOnly; SameSite=Strict`, 30 ngày). Sai quá 10 lần trong 5 phút thì bị chặn tạm thời.
- **Ghi nhớ mật khẩu:** nếu chọn, mật khẩu được mã hoá AES-256-GCM (khoá ở `data/secret.key`) để tự đăng nhập lại khi phiên easyhrm hết hạn. Nếu không chọn, khi phiên easyhrm hết hạn phải đăng nhập lại trên app, và đăng xuất sẽ xoá luôn phiên easyhrm.
- **Đồng bộ:** khi tạo hoặc sửa việc, Playwright (Chromium headless) mở kanban bằng phiên của chính người đó (`src/easyhrm.js` → `pushTask`):
  - **Không có mã thẻ** → tạo thẻ mới qua "+ Thêm yêu cầu" (tiêu đề, dự án, cấp độ, mô tả + khách hàng/hạn). Người phụ trách để mặc định là chính người dùng. App tự điền mã thẻ (vd. DACT-1648) sau khi tạo. Cờ "đã tạo" được đặt ngay khi bấm Lưu, nên lần thử lại không tạo trùng.
  - **Có mã thẻ** (thẻ có sẵn) → lần đầu gắn: lấy tiêu đề và cấp độ từ easyhrm về. Những lần sau: chỉ đẩy **trạng thái** và **cấp độ**, không sửa tiêu đề/mô tả của thẻ.
  - Trạng thái: Cần làm → Yêu cầu mới · Đang làm / Chờ phản hồi → Đã tiếp nhận · Đã xong → Hoàn thành (thẻ đã "Đã đóng" thì giữ nguyên).
  - Cấp độ: Thấp / Trung bình / Cao / Khẩn cấp.
  - Ghi chú tiến độ chỉ lưu trong app, không đẩy lên easyhrm.
- **Nhắc việc:** theo cron `REMINDER_CRON` và khi app khởi động, chỉ khi còn việc chưa xong. Thông báo hiện trên máy chạy app.
- **Dữ liệu:** `data/` (SQLite, phiên, khoá). Không commit thư mục này.

## Xác định các bước tạo thẻ trên kanban
```powershell
npm run inspect -- <username>              # chụp trang kanban bằng phiên của người đó → inspect-output/
npm run inspect -- <username> "Thêm"       # bấm nút có chữ "Thêm" rồi chụp tiếp form
```
