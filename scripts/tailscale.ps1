# Mở app qua Tailscale với link CỐ ĐỊNH dạng https://<tên-máy>.<tailnet>.ts.net
#   (mặc định) Serve  : chỉ các thiết bị đã đăng nhập Tailscale trong tailnet của bạn mới vào được — an toàn nhất.
#   -Funnel           : mở ra internet công khai (ai có link cũng vào được trang đăng nhập).
#   -Off              : tắt chia sẻ.
# Chạy: npm run tailscale  |  npm run tailscale -- -Funnel  |  npm run tailscale -- -Off
# Cấu hình chạy nền trong dịch vụ Tailscale, tự bật lại khi khởi động máy — chỉ cần chạy 1 lần.
param([switch]$Funnel, [switch]$Off)
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$urlFile = Join-Path $root 'data\tailscale-url.json'
$port = if ($env:PORT) { $env:PORT } else { 5080 }

$ts = (Get-Command tailscale -ErrorAction SilentlyContinue).Source
if (-not $ts) { $ts = Join-Path $env:ProgramFiles 'Tailscale\tailscale.exe' }
if (-not (Test-Path $ts)) { Write-Host 'Chưa cài Tailscale: https://tailscale.com/download' -ForegroundColor Red; exit 1 }

function Invoke-Ts([string[]]$tsArgs) {
  $out = Join-Path $env:TEMP 'hn-ts-out.txt'; $err = Join-Path $env:TEMP 'hn-ts-err.txt'
  $p = Start-Process -FilePath $ts -ArgumentList $tsArgs -NoNewWindow -PassThru -RedirectStandardOutput $out -RedirectStandardError $err
  # Khi tailnet chưa bật Serve/Funnel, lệnh sẽ chờ vô hạn kèm link bật → dừng sau 30 giây và in link đó
  if (-not $p.WaitForExit(30000)) { $p.Kill() }
  return ((Get-Content $out, $err -Raw -ErrorAction SilentlyContinue) -join "`n")
}

if ($Off) {
  Invoke-Ts @('serve', 'reset') | Out-Null
  Remove-Item $urlFile -ErrorAction SilentlyContinue
  Write-Host 'Đã tắt chia sẻ qua Tailscale.'
  exit 0
}

$self = (& $ts status --json | ConvertFrom-Json).Self
if (-not $self -or -not $self.Online) { Write-Host 'Tailscale chưa đăng nhập / chưa kết nối. Mở Tailscale và đăng nhập trước.' -ForegroundColor Red; exit 1 }

$mode = if ($Funnel) { 'funnel' } else { 'serve' }
Invoke-Ts @('serve', 'reset') | Out-Null   # chuyển Serve <-> Funnel sạch sẽ
$text = Invoke-Ts @($mode, '--bg', '--yes', "$port")
if ($text -match 'https://login\.tailscale\.com/\S+') {
  Write-Host ''
  Write-Host "Tailnet chưa bật tính năng $mode. Mở link sau, bấm Enable, rồi chạy lại lệnh này:" -ForegroundColor Yellow
  Write-Host "  $($Matches[0])" -ForegroundColor Yellow
  exit 2
}

$url = 'https://' + $self.DNSName.TrimEnd('.')
New-Item -ItemType Directory -Force (Split-Path $urlFile) | Out-Null
@{ url = $url; mode = $mode } | ConvertTo-Json -Compress | Set-Content -Encoding UTF8 $urlFile
Write-Host ''
Write-Host ">>> Link cố định ($mode): $url" -ForegroundColor Green
if ($mode -eq 'serve') { Write-Host '    Thiết bị khác cần cài Tailscale và đăng nhập cùng tài khoản/tailnet.' }
else { Write-Host '    Link mở công khai trên internet — vẫn cần đăng nhập easyhrm để dùng.' }
