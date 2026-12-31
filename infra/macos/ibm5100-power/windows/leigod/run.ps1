$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$dir = $PSScriptRoot
$name = Split-Path $dir -Leaf
$user = [Security.Principal.WindowsIdentity]::GetCurrent().Name
$mode = [IO.File]::ReadAllLines((Join-Path $dir 'request'))[2]
$level = if ($mode -eq 'status') {'Limited'} else {'Highest'}
$task = New-ScheduledTaskAction -Execute (Join-Path $dir 'Launcher.exe') -WorkingDirectory $dir
$principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel $level
$settings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit (New-TimeSpan -Seconds 38) -Priority 8
Register-ScheduledTask -TaskName $name -Principal $principal -Action $task -Settings $settings | Out-Null
try {
    Start-ScheduledTask -TaskName $name
    $timer = [Diagnostics.Stopwatch]::StartNew()
    do {
        Start-Sleep -Milliseconds 250
        $info = Get-ScheduledTaskInfo -TaskName $name
        if ($info.LastRunTime.Year -gt 2000 -and (Get-ScheduledTask -TaskName $name).State -eq 'Ready') {
            exit $info.LastTaskResult
        }
    } while ($timer.ElapsedMilliseconds -lt 36000)
    Stop-ScheduledTask -TaskName $name
    exit 1
} finally {
    Unregister-ScheduledTask -TaskName $name -Confirm:$false
}
