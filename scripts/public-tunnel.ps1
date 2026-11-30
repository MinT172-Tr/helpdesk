# Mở link public HTTPS cho app bằng Cloudflare Quick Tunnel (miễn phí, không cần tài khoản).
# - Link dạng https://xxxx.trycloudflare.com, ĐỔI mỗi lần chạy lại script.
# - Máy này phải bật và đang chạy app (npm start) thì link mới dùng được.
# Chạy: npm run public   (hoặc: powershell -ExecutionPolicy Bypass -File scripts\public-tunnel.ps1)
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$exe = Join-Path $root 'tools\cloudflared.exe'
$urlFile = Join-Path $root 'data\public-url.txt'
$port = if ($env:PORT) { $env:PORT } else { 5080 }

if (-not (Test-Path $exe)) {
  Write-Host 'Đang tải cloudflared (bản chính thức từ github.com/cloudflare/cloudflared)...'
  New-Item -ItemType Directory -Force (Split-Path $exe) | Out-Null
  [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
  Invoke-WebRequest 'https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-windows-amd64.exe' -OutFile $exe -UseBasicParsing
}

New-Item -ItemType Directory -Force (Split-Path $urlFile) | Out-Null
Remove-Item $urlFile -ErrorAction SilentlyContinue
Write-Host "Mở tunnel tới http://localhost:$port ..."
$ErrorActionPreference = 'Continue'
& $exe tunnel --no-autoupdate --url "http://localhost:$port" 2>&1 | ForEach-Object {
  $line = "$_"
  if ($line -match 'https://[a-z0-9-]+\.trycloudflare\.com') {
    $Matches[0] | Set-Content -Encoding UTF8 $urlFile
    Write-Host ""
    Write-Host ">>> Link public: $($Matches[0])" -ForegroundColor Green
    Write-Host ""
  } elseif ($line -match 'ERR|error') {
    Write-Host $line
  }
}
Remove-Item $urlFile -ErrorAction SilentlyContinue
