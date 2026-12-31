# Fixed program. The title is data in an exact UIA Name comparison only.
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes
$element = [Windows.Automation.AutomationElement]
$scope = [Windows.Automation.TreeScope]
$type = [Windows.Automation.ControlType]
$walker = [Windows.Automation.TreeWalker]::ControlViewWalker
$target = $env:AMADEUS_GAME_TITLE
$root = $env:AMADEUS_GAME_ROOT
$session = [Diagnostics.Process]::GetCurrentProcess().SessionId
$labels = @('Download Now', 'Update Now', '立即下载', '立即更新')
$matchTitle = [Windows.Automation.PropertyCondition]::new($element::NameProperty,$target)
$matchButton = [Windows.Automation.PropertyCondition]::new($element::ControlTypeProperty,$type::Button)

function SteamProcess($number) {
    $p = [Diagnostics.Process]::GetProcessById($number)
    if ($p.SessionId -ne $session) {return $false}
    $file = $p.MainModule.FileName
    return ($file -eq ($root + '\steam.exe') -or
        ($file.StartsWith(($root + '\bin\cef\'),[StringComparison]::OrdinalIgnoreCase) -and
         [IO.Path]::GetFileName($file) -eq 'steamwebhelper.exe'))
}

function UniqueButton($row) {
    $buttons = @($row.FindAll($scope::Descendants,$matchButton) | Where-Object {
        $labels -contains $_.Current.Name
    })
    if ($buttons.Count -ne 1 -or $row.FindAll($scope::Descendants,$matchTitle).Count -ne 1) {return}
    $button = $buttons[0]
    if ($button.Current.IsEnabled -and !$button.Current.IsOffscreen -and
        (SteamProcess $button.Current.ProcessId)) {return $button}
}

# No global input or foreground switch. Navigate via Steam's own accessible control.
function Invoke-SteamButton($button) {
    if (!$button.Current.IsEnabled -or $button.Current.IsOffscreen -or
        !(SteamProcess $button.Current.ProcessId)) {exit 2}
    $pattern = $button.GetCurrentPattern([Windows.Automation.InvokePattern]::Pattern)
    if ([DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() -ge [long]$env:AMADEUS_DEADLINE_MS) {exit 2}
    $pattern.Invoke()
}

function Find-UpdateRows {
    $hits = @()
    foreach ($window in $element::RootElement.FindAll($scope::Children,[Windows.Automation.Condition]::TrueCondition)) {
        if ($window.Current.Name -ne 'Steam' -or $window.Current.IsOffscreen -or
            !(SteamProcess $window.Current.ProcessId)) {continue}
        foreach ($name in $window.FindAll($scope::Descendants,$matchTitle)) {
            if ($name.Current.IsOffscreen -or !(SteamProcess $name.Current.ProcessId)) {continue}
            $row = $name
            for ($i=0; $i -lt 6; $i++) {
                $row = $walker.GetParent($row)
                if (!$row -or $row.Current.ControlType -in @($type::Document,$type::Window,$type::List)) {break}
                if ($row.Current.ControlType -in @($type::ListItem,$type::DataItem)) {
                    if (UniqueButton $row) {$hits += $row}
                    break
                }
            }
        }
    }
    return $hits
}

$hits = @(Find-UpdateRows)
if ($hits.Count -eq 0) {
    $links = @()
    foreach ($window in $element::RootElement.FindAll($scope::Children,[Windows.Automation.Condition]::TrueCondition)) {
        if ($window.Current.Name -ne 'Steam' -or $window.Current.IsOffscreen -or
            !(SteamProcess $window.Current.ProcessId)) {continue}
        $links += @($window.FindAll($scope::Descendants,$matchButton) | Where-Object {
            $_.Current.Name -in @('Downloads','下载','View Downloads','查看下载') -and !$_.Current.IsOffscreen
        })
    }
    if ($links.Count -ne 1) {exit 2}
    Invoke-SteamButton $links[0]
    Start-Sleep -Milliseconds 750
    $hits = @(Find-UpdateRows)
}
if ($hits.Count -ne 1) {exit 2}
$button = UniqueButton $hits[0]
if (!$button) {exit 2}
Invoke-SteamButton $button
exit 0
