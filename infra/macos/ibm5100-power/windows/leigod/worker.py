"""Session-zero SSH worker. Only the temporary GUI launcher runs on the desktop."""
import ctypes
import json
import os
from pathlib import Path
import subprocess as sp
import tempfile
import types

# Link encodes the index in this caller-supplied list as exit code 100 + index.
RESULTS = (
    'client_not_running', 'client_starting', 'client_running', 'accelerated', 'other_game',
    'not_accelerated', 'paused', 'game_running', 'detail_requested', 'ambiguous_game',
    'reset_unconfirmed', 'no_matching_title', 'target_not_confirmed', 'locked', 'needs_attention',
    'obstructed', 'unsupported', 'unconfirmed', 'unsafe_or_changed', 'status_unavailable',
    'already_paused', 'pause_required', 'booster_exited', 'paused_exit_unconfirmed',
)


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
    if not raw or (raw.startswith('"') and raw.count('"') < 2):
        return None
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


def finish(status):
    print(json.dumps(dict(status=status)))
    raise SystemExit(0 if status in ('accelerated', 'paused', 'detail_requested', 'client_running',
                                    'client_starting', 'not_accelerated', 'already_paused', 'booster_exited') else 1)


def check_game(app, action, entries):
    if app and sum(game['appId'] == app for game in entries) != 1:
        finish('not_installed')
    if action in ('start', 'pause', 'exit') and any(game['appId'] == app and game['state'] == 'running' for game in entries):
        finish('game_running')


def invoke(directory, app, action, exe, files, runner):
    system = Path(os.environ['SystemRoot'])
    compiler = system / 'Microsoft.NET/Framework64/v4.0.30319/csc.exe'
    shell = system / 'System32/WindowsPowerShell/v1.0/powershell.exe'
    for name in ('Launcher.cs', 'Window.cs', 'control.ps1'):
        encoding = 'utf-8-sig' if name.endswith('.ps1') else 'utf8'
        (directory / name).write_bytes(files[name].encode(encoding))
    (directory / 'run.ps1').write_text(runner, encoding='utf-8-sig')
    mode, target = ('open', 0) if action == 'launch' else (action, app)
    request = [str(exe), str(target), mode, ','.join(RESULTS)]
    (directory / 'request').write_text('\n'.join(request), encoding='utf8')
    options = dict(cwd=directory, creationflags=sp.CREATE_NO_WINDOW, stdin=sp.DEVNULL,
                   stdout=sp.DEVNULL, stderr=sp.DEVNULL)
    sp.run([str(compiler), '/nologo', '/target:winexe', '/platform:x64', 'Launcher.cs'],
           check=True, timeout=8, **options)
    result = sp.run([str(shell), '-NoProfile', '-NonInteractive', '-File', 'run.ps1'],
                    timeout=46, **options)
    code = result.returncode
    if action == 'status' and code >> 24 == 0x4c:
        code &= 255  # Link attaches two local diagnostics to read-only replies.
    index = code - 100
    return RESULTS[index] if 0 <= index < len(RESULTS) else 'unconfirmed'


def run(app, action, files, runner, source):
    if os.environ['COMPUTERNAME'] != 'IBM-5100' or not ctypes.windll.shell32.IsUserAnAdmin():
        finish('wrong_session')
    minimum = 0 if action in ('open', 'status', 'pause', 'exit') else 1
    if type(app) is not int or not minimum <= app < 2**32 or action not in ('launch', 'status', 'open', 'start', 'pause', 'exit'):
        finish('unsupported')
    kernel = ctypes.windll.kernel32
    kernel.CreateMutexW.restype = ctypes.c_void_p
    mutex = kernel.CreateMutexW(None, True, 'Global\\AmadeusLeiGodAction')
    if not mutex or kernel.GetLastError() == 183:
        finish('busy')
    # The one-shot SSH process owns the mutex until it exits.
    games = types.ModuleType('games')
    games.__file__ = 'games.py'
    exec(compile(source, games.__file__, 'exec'), games.__dict__)
    try:
        if app:
            check_game(app, action, [game for game, _ in games.installations(games.steam_root())])
        exe = client_path()
        if not exe or exe.name.lower() != 'leigod.exe':
            finish('unsupported')
        with tempfile.TemporaryDirectory(prefix='AmadeusLei-', dir=os.environ['ProgramFiles']) as path:
            result = invoke(Path(path), app, action, exe, files, runner)
    except (OSError, ValueError, sp.SubprocessError):
        finish('unconfirmed')
    finish(result)
