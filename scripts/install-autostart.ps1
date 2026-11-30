# Tạo shortcut trong thư mục Startup để app tự chạy ẩn khi đăng nhập Windows.
#   powershell -ExecutionPolicy Bypass -File scripts\install-autostart.ps1           → chỉ chạy app
#   powershell -ExecutionPolicy Bypass -File scripts\install-autostart.ps1 -Public   → chạy app + mở link public (Cloudflare)
param([switch]$Public)
$root = Split-Path -Parent $PSScriptRoot
$vbs = Join-Path $root 'scripts\start-hidden.vbs'
New-Item -ItemType Directory -Force (Join-Path $root 'data') | Out-Null
$lines = @(
  'Set sh = CreateObject("WScript.Shell")',
  "sh.CurrentDirectory = `"$root`"",
  'sh.Run "cmd /c npm start > data\server.log 2>&1", 0, False'
)
if ($Public) {
  $lines += 'WScript.Sleep 8000'
  $lines += 'sh.Run "powershell -NoProfile -ExecutionPolicy Bypass -File scripts\public-tunnel.ps1 > data\tunnel.log 2>&1", 0, False'
}
$lines | Set-Content -Encoding ASCII $vbs

$startup = [Environment]::GetFolderPath('Startup')
$lnk = Join-Path $startup 'Helpdesk Notes.lnk'
$ws = New-Object -ComObject WScript.Shell
$s = $ws.CreateShortcut($lnk)
$s.TargetPath = 'wscript.exe'
$s.Arguments = "`"$vbs`""
$s.WorkingDirectory = $root
$s.Save()
Write-Host "Đã tạo: $lnk"
if ($Public) { Write-Host 'Link public mới mỗi lần khởi động: xem trong app → Thống kê → Truy cập từ thiết bị khác.' }
Write-Host "Gỡ: xoá file shortcut đó."
