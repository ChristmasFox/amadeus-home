"""Bounded, non-interactive LeiGod adapter for the signed-in Windows desktop."""
import base64
import gzip
import re
import json
import os
from pathlib import Path
import struct
import subprocess
import time


def titles(root, app_id, name):
    """Read Steam v42 name_localized strings only from this game's own record."""
    yield name
    for file in (root / 'appcache' / 'appinfo').glob('appinfo_*.vdf'):
        if file.stat().st_size > 16_000_000:
            continue
        data = file.read_bytes()
        if len(data) < 44 or data[:4] != b'\x2aDV\x07':
            continue
        count, index_size, _, keys_size = struct.unpack_from('<4I', data, 16)
        base = 44 + index_size + keys_size
        if count * 80 > index_size or base > len(data):
            continue
        keys = data[44 + index_size:base].split(b'\0')
        if b'name_localized' not in keys:
            continue
        marker = struct.pack('<BI', 0, keys.index(b'name_localized'))
        for i in range(count):
            app, offset, size = struct.unpack_from('<3I', data, 44 + i * 80)
            if app != app_id:
                continue
            start = base + offset + 20
            record = data[start:start + min(size, 65536)]
            if record[10:14] != struct.pack('<I', app_id):
                continue
            _, found, remaining = record.partition(marker)
            while found and remaining[:1] == b'\x01' and len(remaining) > 5:
                key, = struct.unpack_from('<I', remaining, 1)
                value, sep, remaining = remaining[5:].partition(b'\0')
                if not sep or key >= len(keys):
                    break
                if keys[key] in (b'schinese', b'tchinese', b'english'):
                    text = value.decode('utf8')
                    if text.isprintable() and 0 < len(text) <= 160:
                        yield text
            return


def installed(exe, folder, icon):
    if not exe.is_file():
        return False
    if folder:
        directory = Path(folder.strip('"'))
        return directory.is_absolute() and bool(directory.name) and exe.resolve().is_relative_to(directory.resolve())
    path, sep, index = icon.rpartition(',')
    if sep and index.strip().lstrip('-').isdigit():
        icon = path
    location = Path(icon.strip().strip('"'))
    return location.is_absolute() and location.resolve() == exe.resolve()


def client_path():
    import winreg
    def value(key, field):
        try:
            return winreg.QueryValueEx(key, field)[0]
        except FileNotFoundError:
            return ''

    # Never execute the URL handler's arguments, only an installed machine-wide binary.
    handler = winreg.QueryValue(winreg.HKEY_CLASSES_ROOT, r'leigod\shell\open\command')
    raw = handler.strip()
    candidate = Path(raw.split('"')[1] if raw.startswith('"') else raw.split()[0])
    if not candidate.is_absolute() or not candidate.drive.endswith(':') or candidate.name.lower() != 'leigod.exe':
        return None
    for view in (winreg.KEY_WOW64_32KEY, winreg.KEY_WOW64_64KEY):
        key = r'SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall'
        with winreg.OpenKey(winreg.HKEY_LOCAL_MACHINE, key, 0, winreg.KEY_READ | view) as apps:
            for index in range(winreg.QueryInfoKey(apps)[0]):
                try:
                    with winreg.OpenKey(apps, winreg.EnumKey(apps, index)) as entry:
                        if winreg.QueryValueEx(entry, 'DisplayName')[0] != '雷神加速器':
                            continue
                        if installed(candidate, value(entry, 'InstallLocation'), value(entry, 'DisplayIcon')):
                            return candidate.resolve()
                except OSError:
                    continue


# Use exact accessibility labels only within the installed client's own visible game card.
POLICY = r"""
function Decide($labels, $cards) {
    if ($labels -contains '正在加速') { return 'boost_requested' }
    if ($labels -contains '加速失败' -or
        $labels -contains '登录' -or $labels -contains '恢复计时' -or
        $labels -contains '选择区服' -or $labels -contains '确认支付') { return 'needs_attention' }
    $stops = @($labels | Where-Object { $_ -eq '停止加速' })
    $active = @($labels | Where-Object { $_ -eq '加速中' -or $_ -eq '加速成功' })
    if ($cards.Count -ne 1) {
        if (!$cards.Count -and $active.Count -and $stops.Count) { return 'other_game' }
        return 'unsupported'
    }
    $card = $cards[0]
    if ($active.Count -or $stops.Count) {
        if ($active.Count -eq 1 -and $stops.Count -eq 1 -and $card.active -and $card.stop -and !$card.buttons.Count) {
            return 'accelerated'
        }
        return 'needs_attention'
    }
    if ($card.buttons.Count -eq 1) { return 'not_accelerated' }
    return 'unsupported'
}
"""

UI = r"""
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$q = [Console]::ReadLine() | ConvertFrom-Json
$clients = @(Get-Process -Name leigod -ErrorAction SilentlyContinue | Where-Object {
    $_.SessionId -eq (Get-Process -Id $PID).SessionId
})
if (!$clients.Count) { return 'absent' }
if ($q.scan) { return 'pids:' + ($clients.Id -join ',') }
if (@($clients | Where-Object { $_.Path -ne $q.exe }).Count) { return 'needs_attention' }
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
$element = [System.Windows.Automation.AutomationElement]
$scope = [System.Windows.Automation.TreeScope]
$all = [System.Windows.Automation.Condition]::TrueCondition
$windows = @($element::RootElement.FindAll($scope::Children, $all) | Where-Object {
    $clients.Id -contains $_.Current.ProcessId -and !$_.Current.IsOffscreen
})
if (!$windows.Count) { return 'loading' }
if ($windows.Count -ne 1) { return 'needs_attention' }
$window = $windows[0]
function Snapshot {
    $cards = @()
    $labels = @()
    $nodes = $window.FindAll($scope::Descendants, $all)
    if (!$nodes.Count) { return 'loading' }
    foreach ($node in $nodes) {
        $v = $node.Current
        if ($v.IsOffscreen -or $v.ProcessId -ne $window.Current.ProcessId) { continue }
        $labels += $v.Name.Trim()
        if ($v.ControlType.ProgrammaticName -notin 'ControlType.Group','ControlType.ListItem','ControlType.DataItem','ControlType.Pane') { continue }
        $children = @($node.FindAll($scope::Children, $all) | Where-Object {
            !$_.Current.IsOffscreen -and $_.Current.ProcessId -eq $v.ProcessId
        })
        $texts = @($children | Where-Object { $_.Current.ControlType.ProgrammaticName -eq 'ControlType.Text' } |
            ForEach-Object { $_.Current.Name.Trim() })
        if ($v.Name.Trim() -notin $q.titles -and !@($texts | Where-Object { $_ -in $q.titles }).Count) { continue }
        $buttons = @($children | Where-Object { $_.Current.ControlType.ProgrammaticName -eq 'ControlType.Button' -and $_.Current.IsEnabled })
        $start = @($buttons | Where-Object { $_.Current.Name.Trim() -in '开始加速','一键加速' })
        $stop = @($buttons | Where-Object { $_.Current.Name.Trim() -eq '停止加速' })
        if (!$start.Count -and !$stop.Count) { continue }
        $cards += @{buttons=$start; stop=($stop.Count -eq 1); active=($texts -contains '加速中' -or $texts -contains '加速成功')}
    }
    $status = Decide $labels $cards
    if ($status -ne 'not_accelerated' -or !$q.start) { return $status }
    $button = $cards[0].buttons[0]
    if (!$button.Current.IsEnabled -or $button.Current.IsOffscreen -or $button.Current.Name.Trim() -notin '开始加速','一键加速') {
        return 'needs_attention'
    }
    $pattern = $button.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern)
    if ([DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() -ge $q.deadline) { return 'unavailable' }
    $pattern.Invoke()
    return 'boost_requested'
}
Snapshot
"""

RESULTS = {'accelerated', 'not_accelerated', 'boost_requested', 'other_game',
           'needs_attention', 'unsupported', 'unavailable'}


def catalog(exe, app_id):
    # LeiGod ships multiple catalogs (regions and client generations).
    matches = {}
    for file in (exe.parent / 'resources' / 'static').glob('?' * 32):
        if not re.fullmatch('[a-f0-9]{32}', file.name) or file.stat().st_size > 8_000_000:
            continue
        try:
            with gzip.open(file) as stream:
                data = stream.read(32_000_001)
            if len(data) > 32_000_000:
                continue
            for game in json.loads(data)['game_list']:
                config = game.get('client_launch_config_v11')
                if not isinstance(config, dict) or config.get('Steam') != f'steam://rungameid/{app_id}':
                    continue
                if type(game.get('id')) is int and isinstance(game.get('title'), str) and game['title'].strip():
                    matches.setdefault(str(game['id']), set()).add(game['title'])
        except (OSError, EOFError, ValueError, KeyError, TypeError, AttributeError):
            continue
    return matches


def session_state(lines, processes, games):
    state = None
    for line in lines:
        match = re.match(r'^\[(\d+)\]\[([\d :-]+\.\d+)\] \[\w+\] +(.+)$', line)
        if not match:
            continue
        pid, stamp, event = match.groups()
        if pid not in processes or stamp < processes[pid]:
            continue
        if event.startswith(('ipc handle stop-acc with ', 'ipc handle start-acc with ')):
            state = 'needs_attention'
        prefix = 'notify [accelerating-status-change] '
        if not event.startswith(prefix):
            continue
        state = 'needs_attention'
        try:
            item = json.loads(event[len(prefix):])
            if item['status'] == 'normal':
                state = 'not_accelerated'
            if item['status'] == 'running':
                key = item['id']
                option = item['option']
                if str(option['game_id']) == key:
                    state = 'accelerated' if option['game_name'] in games.get(key, ()) else 'other_game'
        except (ValueError, TypeError, KeyError):
            pass
    return state


def running_state(exe, pids, games):
    # A normal desktop helper cannot read elevated Electron processes via Get-Process.Path.
    import ctypes as c
    from ctypes import wintypes as w
    kernel = c.windll.kernel32
    kernel.OpenProcess.restype = w.HANDLE
    processes = {}
    for pid in pids:
        handle = w.HANDLE(kernel.OpenProcess(0x1000, False, int(pid)))
        if not handle:
            continue
        try:
            path = c.create_unicode_buffer(32768)
            size = w.DWORD(len(path))
            times = [c.c_ulonglong() for _ in range(4)]
            if (kernel.QueryFullProcessImageNameW(handle, 0, path, c.byref(size))
                    and Path(path.value).resolve() == exe
                    and kernel.GetProcessTimes(handle, *(c.byref(t) for t in times))):
                born = times[0].value / 10_000_000 - 11644473600
                processes[pid] = time.strftime('%Y-%m-%d %H:%M:%S', time.localtime(born))
        finally:
            kernel.CloseHandle(handle)
    if not processes:
        return 'needs_attention'
    directory = exe.parent / 'resources' / 'llogs'
    # Never forward log content. Only accept today's events from this session.
    file = directory / time.strftime('main-%Y-%m-%d.log')
    if file.is_file():
        with file.open('rb') as stream:
            stream.seek(max(0, file.stat().st_size - 2_000_000))
            return session_state((line.decode('utf8', 'replace') for line in stream), processes, games)
    return None


def inspect_client(exe, names, start, expires, scan=False):
    powershell = Path(os.environ['SystemRoot']) / 'System32/WindowsPowerShell/v1.0/powershell.exe'
    encoded = base64.b64encode((POLICY + UI).encode('utf-16le')).decode('ascii')
    payload = json.dumps(dict(exe=str(exe), titles=names, start=start, scan=scan, deadline=int(expires * 1000)))
    result = subprocess.run([str(powershell), '-NoProfile', '-NonInteractive', '-EncodedCommand', encoded],
                            input=(payload + '\n').encode('ascii'), stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                            timeout=max(.01, expires - time.time()), creationflags=0x08000000, check=True)
    return result.stdout.decode('ascii').strip()


def start_client(exe):
    info = subprocess.STARTUPINFO()
    info.dwFlags = subprocess.STARTF_USESHOWWINDOW
    info.wShowWindow = 4  # SW_SHOWNOACTIVATE
    subprocess.Popen([str(exe)], cwd=exe.parent, startupinfo=info, creationflags=0x08000000,
                     stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)


def run(action, app_id, game_name, expires, root=None):
    if action not in ('boost_status', 'boost') or time.time() >= expires:
        return 'unavailable'
    try:
        exe = client_path()
        if not exe:
            return 'unsupported'
        names = list(titles(root, app_id, game_name)) if root else [game_name]
        start = action == 'boost'
        status = inspect_client(exe, names, False, expires, scan=True)
        if status.startswith('pids:'):
            games = catalog(exe, app_id)
            state = running_state(exe, status[5:].split(','), games)
            if state:
                return state
            names.extend(title for group in games.values() for title in group)
            status = inspect_client(exe, names, start, expires)
        if status == 'absent':
            if not start:
                return 'not_accelerated'
            if time.time() >= expires:
                return 'unavailable'
            try:
                start_client(exe)
            except OSError as exc:
                if getattr(exc, 'winerror', None) != 740:
                    raise
                # Let Windows handle the signed-in user's consent. Never elevate the helper.
                if time.time() >= expires:
                    return 'unavailable'
                try:
                    os.startfile(str(exe), 'open', cwd=str(exe.parent), show_cmd=4)
                except OSError:
                    return 'needs_attention'
            return 'client_starting'
        if status == 'loading':
            return 'client_starting'
        return status if status in RESULTS else 'unavailable'
    except (OSError, ValueError, subprocess.SubprocessError):
        return 'unavailable'
