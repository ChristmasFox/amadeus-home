$ErrorActionPreference='Stop'
$ProgressPreference='SilentlyContinue'
$d=Get-Location
$name=Split-Path $d.Path -Leaf
$user=[Security.Principal.WindowsIdentity]::GetCurrent().Name
$clients=@(Get-Process -Name leigod -IncludeUserName -ErrorAction SilentlyContinue | Where-Object {
    $_.UserName -eq $user -and $_.SessionId -gt 0 -and $_.Path -eq $env:LG_PATH
})
if (!$clients.Count -and $env:LG_STAGE -eq 'cold') {
 if (Get-Process leigod,leigod_launcher -ErrorAction SilentlyContinue) {exit 21}
 $launcher=Join-Path (Split-Path $env:LG_PATH) 'leigod_launcher.exe'
 # Keep the verified files locked through startup. Refuse unknown builds.
 $locks=@()
 foreach($file in @($launcher,$env:LG_PATH)){
  $locks+=[IO.File]::Open($file,'Open','Read','Read')
  $sig=Get-AuthenticodeSignature -LiteralPath $file
  if ($sig.Status -ne 'Valid' -or $sig.SignerCertificate.GetNameInfo(0,0) -ne '雷神（武汉）网络技术有限公司'){throw 'publisher'}
 }
 if ((Get-FileHash -LiteralPath $launcher).Hash -ne 'EF8F7BA8EC0B5C241826650ED76CA2A6E97CFA9EF64453945A770432C985B1DF' -or
     (Get-FileHash -LiteralPath $env:LG_PATH).Hash -ne 'E1F34E1D7587E7A00DFDD67747EB3ACE8F9CDDBB952966B497FD71B1162C0D8A'){exit 22}
 [IO.File]::WriteAllText((Join-Path $d.Path 'launcher'),$launcher)
} elseif (!$clients.Count) {exit 20}
elseif ($env:LG_STAGE -eq 'cold') {exit 21}
$sig=Get-AuthenticodeSignature -LiteralPath $env:LG_PATH
if ($sig.Status -ne 'Valid' -or $sig.SignerCertificate.GetNameInfo(0,0) -ne '雷神（武汉）网络技术有限公司'){throw 'publisher_mismatch'}
if ($env:LG_STAGE -eq "verify") { $clients.Id | Set-Content -Encoding Ascii pids; exit 0 }
if (!$launcher -and (Compare-Object @($clients.Id | Sort-Object) @(Get-Content pids | ForEach-Object {[int]$_} | Sort-Object))) {throw "client_changed"}
$a=New-ScheduledTaskAction -Execute (Join-Path $d.Path 'inspect.exe') -WorkingDirectory $d.Path
$pr=New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Highest
$s=New-ScheduledTaskSettingsSet -ExecutionTimeLimit (New-TimeSpan -Minutes 1) -Priority 8
Register-ScheduledTask -TaskName $name -Principal $pr -Action $a -Settings $s | Out-Null
try {
 Start-ScheduledTask -TaskName $name
 for($i=0;$i -lt 80;$i++){
  Start-Sleep -Milliseconds 300
  if ((Test-Path result.txt) -and (Get-ScheduledTask -TaskName $name).State -ne 'Running'){break}
 }
 if((Get-ScheduledTask -TaskName $name).State -eq 'Running'){Stop-ScheduledTask -TaskName $name}
 (Get-ScheduledTaskInfo -TaskName $name).LastTaskResult
} finally {Unregister-ScheduledTask -TaskName $name -Confirm:$false}
