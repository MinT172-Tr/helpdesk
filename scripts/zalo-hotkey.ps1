# Phím tắt tạo yêu cầu hỗ trợ từ nội dung vừa copy (Zalo PC, email, Teams… đều dùng được)
#   1. Bôi đen tin nhắn trong Zalo, bấm Ctrl+C
#   2. Bấm Ctrl+Shift+H → app mở form "Yêu cầu hỗ trợ" với nội dung đã điền sẵn
# Chạy:     npm run hotkey                    (chạy nền, có biểu tượng ở khay hệ thống — chuột phải để thoát)
# Tự chạy:  npm run hotkey -- -Install        (thêm vào Startup, tự bật khi đăng nhập Windows)
# Gỡ:       npm run hotkey -- -Uninstall
# Đổi phím: npm run hotkey -- -Key J          (Ctrl+Shift+J)
param([switch]$Install, [switch]$Uninstall, [string]$Key = 'H', [switch]$Background)
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$startupLnk = Join-Path ([Environment]::GetFolderPath('Startup')) 'Helpdesk Notes - phim tat.lnk'

# Cổng của app: lấy từ .env (PORT=...), mặc định 5080
$port = 5080
$envFile = Join-Path $root '.env'
if (Test-Path $envFile) {
  $m = Select-String -Path $envFile -Pattern '^\s*PORT\s*=\s*(\d+)' | Select-Object -First 1
  if ($m) { $port = [int]$m.Matches[0].Groups[1].Value }
}
$base = "http://localhost:$port"

if ($Uninstall) {
  Remove-Item $startupLnk -ErrorAction SilentlyContinue
  Write-Host 'Đã gỡ phím tắt khỏi Startup (nếu đang chạy, chuột phải biểu tượng ở khay hệ thống → Thoát).'
  exit 0
}
if ($Install) {
  $ws = New-Object -ComObject WScript.Shell
  $s = $ws.CreateShortcut($startupLnk)
  $s.TargetPath = 'powershell.exe'
  $s.Arguments = "-NoProfile -STA -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$PSCommandPath`" -Key $Key -Background"
  $s.WorkingDirectory = $root
  $s.WindowStyle = 7
  $s.Save()
  Write-Host "Đã thêm vào Startup: $startupLnk"
  Start-Process powershell.exe -WindowStyle Hidden -ArgumentList "-NoProfile -STA -ExecutionPolicy Bypass -File `"$PSCommandPath`" -Key $Key -Background"
  Write-Host "Đang chạy nền. Copy nội dung rồi bấm Ctrl+Shift+$($Key.ToUpper())."
  exit 0
}

# Chỉ 1 bản chạy cùng lúc
$mutex = New-Object System.Threading.Mutex($false, 'Local\HelpdeskNotesHotkey')
if (-not $mutex.WaitOne(0)) { Write-Host 'Phím tắt đã đang chạy.'; exit 0 }

Add-Type -AssemblyName System.Windows.Forms, System.Drawing
Add-Type -ReferencedAssemblies System.Windows.Forms -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Windows.Forms;
public class HnHotkey : NativeWindow, IDisposable {
  [DllImport("user32.dll")] static extern bool RegisterHotKey(IntPtr h, int id, uint mod, uint vk);
  [DllImport("user32.dll")] static extern bool UnregisterHotKey(IntPtr h, int id);
  public event EventHandler Pressed;
  public bool Registered;
  public HnHotkey(uint vk) {
    CreateHandle(new CreateParams());
    Registered = RegisterHotKey(Handle, 1, 0x0002 | 0x0004 | 0x4000, vk); // Ctrl + Shift, không lặp khi giữ phím
  }
  protected override void WndProc(ref Message m) {
    if (m.Msg == 0x0312 && Pressed != null) Pressed(this, EventArgs.Empty);
    base.WndProc(ref m);
  }
  public void Dispose() { UnregisterHotKey(Handle, 1); DestroyHandle(); }
}
public static class HnWin {
  delegate bool EnumProc(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc f, IntPtr l);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowText(IntPtr h, System.Text.StringBuilder s, int n);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] static extern bool IsIconic(IntPtr h);
  [DllImport("user32.dll")] static extern bool ShowWindow(IntPtr h, int c);
  [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr h);
  // Đưa cửa sổ có tiêu đề chứa `part` lên trước (cửa sổ app, hoặc cửa sổ trình duyệt đang ở tab đó)
  public static bool Focus(string part) {
    IntPtr found = IntPtr.Zero;
    EnumWindows((h, l) => {
      if (!IsWindowVisible(h)) return true;
      var sb = new System.Text.StringBuilder(512);
      GetWindowText(h, sb, 512);
      if (sb.ToString().Contains(part)) { found = h; return false; }
      return true;
    }, IntPtr.Zero);
    if (found == IntPtr.Zero) return false;
    if (IsIconic(found)) ShowWindow(found, 9);
    SetForegroundWindow(found);
    return true;
  }
}
'@

$Key = $Key.ToUpper()
if ($Key -notmatch '^[A-Z0-9]$') { throw 'Phím phải là 1 chữ cái hoặc chữ số' }
$hk = New-Object HnHotkey ([uint32][char]$Key)

$tray = New-Object System.Windows.Forms.NotifyIcon
try {
  $bmp = New-Object System.Drawing.Bitmap (Join-Path $root 'public\icons\icon-192.png')
  $tray.Icon = [System.Drawing.Icon]::FromHandle($bmp.GetHicon())
} catch { $tray.Icon = [System.Drawing.SystemIcons]::Information }
$tray.Text = "Helpdesk Notes — Ctrl+Shift+$Key tạo yêu cầu từ nội dung đã copy"
$menu = New-Object System.Windows.Forms.ContextMenuStrip
[void]$menu.Items.Add('Mở Helpdesk Notes', $null, { Start-Process $base })
[void]$menu.Items.Add('Thoát phím tắt', $null, { [System.Windows.Forms.Application]::Exit() })
$tray.ContextMenuStrip = $menu
$tray.Visible = $true

function Show-Tip([string]$text, [string]$icon = 'Info') {
  $tray.ShowBalloonTip(4000, 'Helpdesk Notes', $text, [System.Windows.Forms.ToolTipIcon]::$icon)
}

if (-not $hk.Registered) {
  Show-Tip "Ctrl+Shift+$Key đang bị ứng dụng khác dùng. Chạy lại với phím khác: npm run hotkey -- -Key J" 'Error'
  Start-Sleep -Seconds 5
  $tray.Visible = $false
  exit 1
}

$hk.add_Pressed({
  try {
    $text = [System.Windows.Forms.Clipboard]::GetText()
    if (-not $text -or -not $text.Trim()) { Show-Tip 'Chưa có nội dung — bôi đen tin nhắn và bấm Ctrl+C trước.' 'Warning'; return }
    $keyFile = Join-Path $root 'data\local.key'
    if (-not (Test-Path $keyFile)) { Show-Tip 'App chưa chạy lần nào — chạy npm start trước.' 'Warning'; return }
    $secret = (Get-Content $keyFile -Raw).Trim()
    $body = [System.Text.Encoding]::UTF8.GetBytes((@{ text = $text } | ConvertTo-Json -Compress))
    $r = Invoke-RestMethod -Method Post -Uri "$base/local/compose" -Body $body `
      -ContentType 'application/json; charset=utf-8' -Headers @{ 'X-Local-Key' = $secret } -TimeoutSec 5
    if ($r.delivered) {
      # App/tab đang mở → server đã đẩy nội dung vào đó; chỉ cần đưa cửa sổ lên trước, không mở tab mới
      if (-not [HnWin]::Focus('Helpdesk Notes')) { Show-Tip 'Đã điền form trong tab Helpdesk Notes đang mở — chuyển sang tab đó để kiểm tra và Lưu.' }
    } elseif (Test-Path 'Registry::HKEY_CURRENT_USER\Software\Classes\web+helpdesk') {
      Start-Process "web+helpdesk:$($r.id)"   # đã cài app → mở bằng app
    } else {
      Start-Process $r.url                    # chưa cài app → mở web
    }
  } catch {
    Show-Tip "Không gửi được sang app ($base). App đang chạy chưa? $($_.Exception.Message)" 'Error'
  }
})

if (-not $Background) { Write-Host "Đang chạy. Copy nội dung rồi bấm Ctrl+Shift+$Key. (Đóng cửa sổ này hoặc chuột phải biểu tượng ở khay → Thoát để dừng)" }
Show-Tip "Đã bật phím tắt Ctrl+Shift+$Key — copy tin nhắn rồi bấm để tạo yêu cầu."
[System.Windows.Forms.Application]::Run()
$tray.Visible = $false
$hk.Dispose()
$mutex.ReleaseMutex()
