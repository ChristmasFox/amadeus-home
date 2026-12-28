$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$root = Join-Path $env:LOCALAPPDATA 'Amadeus\Games'
$script = Join-Path $root 'games.py'
$name = 'Amadeus-SteamDesktop'
$python = py -3.12 -I -c 'import sys;print(sys.executable)'
$pythonw = Join-Path (Split-Path $python) 'pythonw.exe'
if (!(Test-Path $pythonw)) { throw 'pythonw missing' }
$check = & $python -I "$script.new" list | ConvertFrom-Json
if ($check.status -ne 'ok') { throw 'Steam inventory failed' }
Write-Output "games=$($check.games.Count)"
$old = Get-ScheduledTask -TaskName $name -TaskPath '\' -ErrorAction SilentlyContinue
$backup = Join-Path $root (Get-Date -Format 'yyyyMMdd-HHmmss-fff')
if ($old -or (Test-Path $script)) {
    New-Item -Type Directory -Path $backup | Out-Null
    if ($old) { Export-ScheduledTask -TaskName $name -TaskPath '\' | Set-Content "$backup\task.xml" -Encoding Unicode }
    if (Test-Path $script) { Copy-Item $script $backup }
}
Move-Item "$script.new" $script -Force
$action = New-ScheduledTaskAction -Execute $pythonw -Argument ('-I "' + $script + '" desktop') -WorkingDirectory $root
$principal = New-ScheduledTaskPrincipal -UserId ([Security.Principal.WindowsIdentity]::GetCurrent().Name) -LogonType Interactive -RunLevel Limited
$settings = New-ScheduledTaskSettingsSet -MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Seconds 20) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
Register-ScheduledTask -TaskName $name -TaskPath '\' -Action $action -Principal $principal -Settings $settings -Force | Out-Null
