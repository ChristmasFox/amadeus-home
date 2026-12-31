$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$root = Join-Path $env:LOCALAPPDATA 'Amadeus\Games'
$stage = Join-Path $root 'stage'
$script = Join-Path $root 'games.py'
$name = 'Amadeus-SteamDesktop'
$python = py -3.12 -I -c 'import sys;print(sys.executable)'
$pythonw = Join-Path (Split-Path $python) 'pythonw.exe'
if (!(Test-Path $pythonw)) { throw 'pythonw missing' }
$check = & $python -I -B "$stage\games.py" check | ConvertFrom-Json
if ($check.status -ne 'ok') { throw 'Steam inventory or adapter check failed' }
Write-Output "games=$($check.count)"
$old = Get-ScheduledTask -TaskName $name -TaskPath '\' -ErrorAction SilentlyContinue
if ($old.State -eq 'Running') { throw 'Task busy' }
$backup = Join-Path $root (Get-Date -Format 'yyyyMMdd-HHmmss-fff')
New-Item -Type Directory -Path $backup | Out-Null
if ($old) {
    $xml = Export-ScheduledTask -TaskName $name -TaskPath '\'
    $xml | Set-Content "$backup\task.xml" -Encoding Unicode
}
$files = 'download.ps1','games.py'
foreach ($file in $files) {
    if (Test-Path "$root\$file") { Copy-Item "$root\$file" $backup }
}
$action = New-ScheduledTaskAction -Execute $pythonw -Argument ('-I -B "' + $script + '" desktop') -WorkingDirectory $root
$principal = New-ScheduledTaskPrincipal -UserId ([Security.Principal.WindowsIdentity]::GetCurrent().Name) -LogonType Interactive -RunLevel Limited
$settings = New-ScheduledTaskSettingsSet -MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Seconds 20) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
function DesktopConsoles {
    Get-Process WindowsTerminal,OpenConsole,conhost -ErrorAction SilentlyContinue |
        Where-Object { $_.SessionId -gt 0 -and ($_.Name -ne 'conhost' -or $_.MainWindowHandle -ne 0) } |
        Select-Object -ExpandProperty Id
}
$before = @(DesktopConsoles)
try {
    if (Test-Path "$root\booster.py") { Move-Item "$root\booster.py" $backup }
    foreach ($file in $files) { Move-Item "$stage\$file" "$root\$file" -Force }
    Register-ScheduledTask -TaskName $name -TaskPath '\' -Action $action -Principal $principal -Settings $settings -Force | Out-Null
    $probe = & $python -I -B $script probe | ConvertFrom-Json
    if ($probe.status -notin 'ready','locked','no_desktop') { throw 'Desktop probe failed' }
    $extra = @(DesktopConsoles | Where-Object { $_ -notin $before })
    Write-Output "new_consoles=$($extra.Count)"
    Write-Output "desktop=$($probe.status)"
} catch {
    if (Test-Path "$backup\booster.py") { Copy-Item "$backup\booster.py" $root -Force }
    foreach ($file in $files) {
        if (Test-Path "$backup\$file") { Copy-Item "$backup\$file" $root -Force }
        elseif (Test-Path "$root\$file") { Remove-Item "$root\$file" }
    }
    if ($old) { Register-ScheduledTask -TaskName $name -Xml $xml -Force | Out-Null }
    else { Unregister-ScheduledTask -TaskName $name -Confirm:$false -ErrorAction SilentlyContinue }
    throw
}
