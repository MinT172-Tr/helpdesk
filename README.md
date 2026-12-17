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

### AI đọc tin nhắn / ảnh chụp đoạn chat (SDS-AI nội bộ)
- Bật bằng `SDS_AI_KEY` trong `.env` (key riêng từ RnD; xem `.env.example`). Máy chạy app cần mạng công ty / VPN tới `10.100.110.251`.
- Model `SDS-AI/softdream` chạy trên máy chủ công ty, nên dữ liệu khách hàng không ra ngoài.
- **Dán tin nhắn:** form được điền ngay theo quy tắc. Sau khoảng 3–5 giây, AI điền lại tiêu đề, khách hàng (khớp với danh sách đã có) và ưu tiên. Mô tả giữ nguyên tin gốc.
- **Dán ảnh chụp đoạn chat khi form trống:** ảnh được đính kèm, rồi AI đọc ảnh (khoảng 5–8 giây) để điền tiêu đề, khách hàng, ưu tiên, cùng nội dung đọc được vào Mô tả. AI có thể đọc sai vài chữ, nên luôn đối chiếu với ảnh.
- Nút **Đọc bằng AI**: đọc lại Mô tả và các ảnh đang đính kèm.
- AI chỉ điền đè những ô bạn chưa sửa. App không bao giờ tự bấm Lưu.
- **Giới hạn lượt gọi:** SDS-AI cho cả team QLDV dùng chung 100 lượt/phút, kể cả qua công cụ khác, nên app chỉ dùng một phần:
  - Cả app tối đa 60 lượt/phút (`SDS_AI_RPM`).
  - Mỗi người tối đa 10 lượt/phút (`SDS_AI_USER_RPM`), và mỗi lúc chỉ 1 lượt đang chạy.
  - Dán lại cùng tin nhắn hoặc cùng ảnh trong 10 phút thì app dùng lại kết quả cũ, không tốn lượt.
  - Khi SDS-AI báo hết lượt (429), cả app tạm ngừng gọi theo thời gian gateway yêu cầu (mặc định 60 giây). Form vẫn được điền theo cách thường.

## Thông báo trên máy của từng người (không cần cài gì)
- Lần đầu mở app, mỗi máy thấy dải **"Bật thông báo"** (hoặc bấm chuông, chọn **Bật thông báo trên thiết bị này**). Chỉ cần bấm một lần.
- Từ đó, server gửi **thông báo đẩy (Web Push)** tới đúng người. Thông báo hiện ở góc màn hình Windows, **kể cả khi đã tắt tab hoặc app**, miễn là Chrome hoặc Edge còn chạy nền (mặc định trên Windows là có).
- Các loại thông báo:
  - Nhắc việc tồn đọng lúc 8:15 và 17:15.
  - Ticket quá hạn, đến hạn, hoặc đứng yên quá 1–2 giờ.
  - Yêu cầu mới được giao trên easyhrm.
  - Cuộc họp sắp bắt đầu.
- Bấm vào thông báo là mở đúng việc trong app.
- Cảnh báo tồn đọng chỉ gửi trong giờ làm (`PUSH_HOUR_FROM` đến `PUSH_HOUR_TO`, mặc định 7h–20h). Mỗi cảnh báo gửi 1 lần mỗi ngày. Lịch họp thì gửi theo giờ họp.
- Đăng xuất thì máy đó thôi nhận thông báo của tài khoản vừa thoát.
- Người đã bật thông báo đẩy sẽ không nhận thêm thông báo Windows kiểu cũ từ máy chạy server, nên không bị báo trùng.
- Yêu cầu: server ra được internet (tới dịch vụ đẩy của Google, Microsoft…). Nội dung thông báo được mã hoá đầu cuối.
- Khoá gửi thông báo nằm ở `data/vapid.json`. **Khi chuyển server, mang theo file này** để các máy không phải bật lại.

## Bot Zalo cho nhóm nội bộ
Kinh doanh nhắn `@BOT <nội dung>` trong nhóm Zalo → bot tạo thẻ trên easyhrm **chưa có người phụ trách**, rồi báo mã thẻ vào nhóm. Ai nhận xử lý thì vào easyhrm (helpdesk-kanban) tự nhận; thẻ về app của người đó ở lượt đọc ngược kế tiếp (tối đa 15 phút, hoặc bấm đồng bộ). `ZALO_TICKET_USER` chỉ là tài khoản dùng để tạo thẻ, không phải người nhận việc.
- **Cài đặt:** tạo bot ở bot.zaloplatforms.com, đặt vào `.env`: `ZALO_BOT_TOKEN`, `ZALO_WEBHOOK_SECRET` (chuỗi ngẫu nhiên 8–256 ký tự tự đặt), `ZALO_TICKET_USER`, `ZALO_BOT_NAMES` (tên bot hiện trong nhóm khi @). Khởi động lại server rồi:
  ```powershell
  npm run zalo                # kiểm tra token; cho biết bot có vào được nhóm không (can_join_groups)
  npm run zalo -- --set       # đăng ký webhook về link public của app (lấy từ Tailscale)
  npm run zalo -- --off       # gỡ webhook
  ```
  Thêm bot vào nhóm, @BOT một lần: mã nhóm sẽ hiện trong `data/server.log`. Điền vào `ZALO_GROUP_IDS` rồi khởi động lại.
- **Sau khi tạo thẻ,** nội dung tin và ảnh được xoá khỏi app (chỉ còn trên easyhrm). Bot nhắn 2 tin vào nhóm cho mỗi yêu cầu: "đã nhận" và "đã tạo thẻ <mã>"; mỗi tin tính vào hạn mức tin nhắn hằng tháng của bot.
- **Bot làm gì:** chỉ xử lý tin có `@BOT` (chữ hoặc ảnh có chú thích). AI (SDS-AI) điền tiêu đề, khách hàng, ưu tiên; không có AI thì lấy câu đầu làm tiêu đề, khách hàng "Chưa rõ khách hàng". Ảnh được tải về và đính kèm vào thẻ. Người nhận được thông báo đẩy nếu đã bật.
- **An toàn:** webhook chỉ nhận khi đúng header `X-Bot-Api-Secret-Token`; chỉ nhóm trong `ZALO_GROUP_IDS`; không xử lý tin trùng (Zalo gửi lại); tối đa 10 yêu cầu / phút. Nội dung tin chỉ là dữ liệu, bot không thực hiện lệnh nào trong tin.
- **Giới hạn:** tài liệu Zalo chưa nói rõ bot có nhận mọi tin trong nhóm hay chỉ tin @mention, và `can_join_groups` của bot phải là true. Tin ảnh phải có chú thích chứa `@BOT`.

## Tab Đội nhóm (cho quản lý)
- Bật bằng `MANAGERS=minhnn,...` trong `.env` (tài khoản easyhrm, cách nhau dấu phẩy). Chỉ những tài khoản này thấy tab **Đội nhóm**.
- Mỗi người một dòng, người cần đôn đốc lên đầu:
  - hỗ trợ đang mở, **tồn đọng** (qua ngày chưa xong) và số việc chưa ghi lý do;
  - ticket đứng yên quá 1 giờ;
  - task dự án đang mở, quá hạn / sắp hạn (≤ 3 ngày), vướng mắc;
  - số việc xong hôm nay và tuần này;
  - lần cuối mở app.
- Bấm vào một dòng để xem danh sách việc cần chú ý của người đó.
- **Nhắc:** gửi thông báo đẩy "Nhắc việc từ <tên bạn>" tới mọi máy đã bật thông báo của người đó. Để trống lời nhắc thì app tự soạn theo việc tồn đọng. Mỗi người tối đa 1 lần / 5 phút.
  - Người chưa bấm **Bật thông báo** trên máy nào thì không nhận được lời nhắc (nút Nhắc bị mờ).
  - **Nhắc người còn tồn đọng:** gửi cho mọi người có việc cần chú ý (trừ chính bạn).

## Khi easyhrm đổi giao diện
easyhrm (Blazor Server) không có API đọc ticket, nên app đọc và ghi bằng cách thao tác trang web. Để không bị hỏng khi easyhrm đổi giao diện:
- **Đọc linh hoạt:** app dựa vào những thứ ít thay đổi, như mã thẻ `ABC-123`, tên cột "Yêu cầu mới / Đã tiếp nhận / Hoàn thành", nhãn cấp độ, nhãn ô… Khi class CSS đổi, app tự chuyển sang cách đọc dự phòng. Đã thử: xoá toàn bộ class trên trang, vẫn đọc đúng 31/31 thẻ.
- **Tự kiểm tra (chỉ đọc):** mở kanban, đọc thẻ, kiểm tra bộ lọc, mở chi tiết thẻ rồi Esc, mở form tạo rồi Huỷ, xem danh sách và bảng dự án.
  - Chạy 1 phút sau khi khởi động, 6:45 sáng thứ 2 – thứ 7, và ngay khi đồng bộ gặp lỗi.
  - Chạy tay: `npm run check-easyhrm`.
- **An toàn dữ liệu:**
  - Bước nào lỗi thì app tạm dừng đọc/ghi phần đó (hỗ trợ / dự án). Việc trong app giữ trạng thái chờ, không mất.
  - Có thông báo Windows và băng cảnh báo trên app (nút "Kiểm tra lại").
  - Đang lỗi thì cứ 20 phút kiểm tra lại. Khi đạt, app **tự đồng bộ lại**.
- **Chống ghi sai:**
  - Trước khi bấm Lưu tạo thẻ, app đọc lại form. Điền chưa đúng ô thì huỷ, không tạo thẻ.
  - App không bao giờ ghi đè danh sách dự án hoặc bảng task bằng dữ liệu đọc thiếu.
- **Sửa nhanh:** mỗi bước lỗi có ảnh chụp và HTML trong `data/diagnostics/`. Các chỗ cần chỉnh nằm ở `src/easyhrm.js` (phần kanban, form, `selfTest`) và `src/pm.js`.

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
- **Nhắc việc:** theo cron `REMINDER_CRON` (mặc định 8:15 và 17:15, thứ 2 – thứ 7). App luôn gửi đúng giờ, kể cả khi không có gì gấp:
  - **Đầu ngày:** việc hỗ trợ đang mở, task dự án đang làm, lịch họp hôm nay (có thêm dòng ‼ nếu có việc quá hạn hoặc vướng mắc).
  - **Cuối ngày:** hôm nay đã xong bao nhiêu (hỗ trợ và task dự án), còn lại bao nhiêu, ngày mai làm tiếp việc gì, ngày mai có họp không.
  - Khi server vừa khởi động, app chỉ nhắc nếu có việc gấp.
- **Dữ liệu:** `data/` (SQLite, phiên, khoá). Không commit thư mục này.
- **Ảnh đính kèm (cho nhẹ máy):**
  - Khi lưu: thu nhỏ cạnh dài còn tối đa 1920px, rồi chọn bản nhỏ nhất giữa JPEG (chất lượng 82) và PNG bảng màu (chỉ dùng cho ảnh PNG, tức ảnh chụp màn hình). Chữ trong ảnh vẫn đọc rõ.
  - Đã thử: ảnh chụp điện thoại 5,8 MB còn khoảng 1 MB; ảnh chụp màn hình 2K 788 KB còn 177 KB. Nếu bản nén không nhỏ hơn ít nhất 10% thì giữ bản gốc; ảnh GIF giữ nguyên.
  - Ảnh chỉ lưu trên máy **3 tháng** (`FILE_RETENTION_DAYS`, mặc định 90). App dọn ảnh hết hạn khi khởi động và lúc 12:30 hằng ngày. Ảnh đã đẩy lên easyhrm vẫn còn trên easyhrm.

## Xác định các bước tạo thẻ trên kanban
```powershell
npm run inspect -- <username>              # chụp trang kanban bằng phiên của người đó → inspect-output/
npm run inspect -- <username> "Thêm"       # bấm nút có chữ "Thêm" rồi chụp tiếp form
```
