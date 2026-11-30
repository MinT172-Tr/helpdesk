# Tạo shortcut trong thư mục Startup để app tự chạy ẩn khi đăng nhập Windows.
$root = Split-Path -Parent $PSScriptRoot
$vbs = Join-Path $root 'scripts\start-hidden.vbs'
@"
Set sh = CreateObject("WScript.Shell")
sh.CurrentDirectory = "$root"
sh.Run "cmd /c npm start > data\server.log 2>&1", 0, False
"@ | Set-Content -Encoding ASCII $vbs

$startup = [Environment]::GetFolderPath('Startup')
$lnk = Join-Path $startup 'Helpdesk Notes.lnk'
$ws = New-Object -ComObject WScript.Shell
$s = $ws.CreateShortcut($lnk)
$s.TargetPath = 'wscript.exe'
$s.Arguments = "`"$vbs`""
$s.WorkingDirectory = $root
$s.Save()
Write-Host "Đã tạo: $lnk"
Write-Host "Gỡ: xoá file shortcut đó."
