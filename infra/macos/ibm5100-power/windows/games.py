"""Steam inventory over SSH and a short-lived interactive desktop worker."""
import base64
import ctypes
import importlib.util
import json
import os
from pathlib import Path
import re
import sqlite3
import struct
import subprocess
import sys
import time
import uuid
from contextlib import closing

TASK = 'Amadeus-SteamDesktop'
DB = Path(__file__).with_name('request.sqlite3')
APP_ID = re.compile(r'[1-9][0-9]{0,9}')
FIELD = re.compile(r'^\s*"(\w+)"\s+"((?:\\.|[^"\\])*)"\s*$', re.MULTILINE)


def registry(key, value):
    import winreg
    try:
        with winreg.OpenKey(winreg.HKEY_CURRENT_USER, r'Software\Valve\Steam' + key) as handle:
            return winreg.QueryValueEx(handle, value)[0]
    except FileNotFoundError:
        return None


def steam_root():
    root = Path(registry('', 'SteamPath') or '')
    if not root.is_absolute() or not (root / 'steam.exe').is_file():
        raise FileNotFoundError('Steam unavailable')
    return root.resolve()


def fields(path):
    if path.stat().st_size > 4_000_000:
        raise ValueError('oversize manifest')
    for key, value in FIELD.findall(path.read_text('utf-8-sig')):
        yield key.lower(), value.replace(r'\\', '\\').replace(r'\"', '"')


def number(data, key):
    raw = data.get(key, '')
    if re.fullmatch(r'[0-9]{1,16}', raw):
        return int(raw)


def state(data, running):
    flags = number(data, 'stateflags')
    if running or (flags is not None and flags & 64):
        return 'running'
    if flags is None:
        return 'unknown'
    if flags & 512:
        return 'update_required'
    if flags & (256 | (1 << 20) | (1 << 21) | (1 << 22)):
        return 'updating'
    if flags & 2 or (number(data, 'targetbuildid') or 0) > (number(data, 'buildid') or 0):
        return 'update_required'
    return 'installed' if flags == 4 else 'unknown'


def game(path):
    data = dict(fields(path))
    app = data.get('appid', '')
    name = data.get('name', '')
    directory = data.get('installdir', '')
    if not APP_ID.fullmatch(app) or int(app) > 4294967295 or path.name != f'appmanifest_{app}.acf':
        return
    if not 1 <= len(name) <= 160 or not name.isprintable():
        return
    if not directory or directory in ('.', '..') or re.search(r'[:/\\]', directory):
        return
    location = path.parent / 'common' / directory
    if not location.is_dir():
        return
    running = registry('\\Apps\\' + app, 'Running') == 1
    item = dict(appId=int(app), name=name, state=state(data, running))
    for key, field in [('buildid', 'buildId'), ('bytesdownloaded', 'downloaded'), ('bytestodownload', 'total')]:
        if (value := number(data, key)) is not None:
            item[field] = value
    return item, location


def game_ids(root):
    # Steam appinfo v42 shards: index, shared key strings, then binary KeyValues records.
    ids = set()
    for shard in (root / 'appcache' / 'appinfo').glob('appinfo_*.vdf'):
        if shard.stat().st_size > 16_000_000:
            continue
        blob = shard.read_bytes()
        if len(blob) < 44 or blob[:4] != b'\x2aDV\x07':
            continue
        count, index_size, _, keys_size = struct.unpack_from('<4I', blob, 16)
        keys_start = 44 + index_size
        base = keys_start + keys_size
        if index_size < count * 80 or base > len(blob):
            continue
        keys = blob[keys_start:base].split(b'\0')
        if b'type' not in keys:
            continue
        field = struct.pack('<BI', 1, keys.index(b'type'))
        for i in range(count):
            app, offset, size = struct.unpack_from('<3I', blob, 44 + 80 * i)
            start = base + offset + 20
            record = blob[start:start + min(size, 1024)]
            if record[10:14] != struct.pack('<I', app):
                continue
            _, found, value = record.partition(field)
            if found and value.split(b'\0', 1)[0].lower() in (b'game', b'demo'):
                ids.add(app)
    if not ids:
        raise ValueError('Steam game metadata unavailable')
    return ids


def installations(root):
    allowed = game_ids(root)
    libraries = {root}
    for key, path in fields(root / 'steamapps' / 'libraryfolders.vdf'):
        if key == 'path' and Path(path).is_absolute() and not path.startswith(('\\\\', '//')):
            libraries.add(Path(path))
    for library in sorted(libraries):
        for path in sorted((library / 'steamapps').glob('appmanifest_*.acf')):
            try:
                item = game(path)
            except (OSError, ValueError):
                continue
            if item and item[0]['appId'] in allowed:
                yield item


def catalog(root):
    return list({row['appId']: row for row, _ in installations(root)}.values())


def process_image(pid):
    from ctypes import wintypes
    kernel = ctypes.windll.kernel32
    kernel.OpenProcess.restype = wintypes.HANDLE
    handle = kernel.OpenProcess(0x1000, False, pid)
    if not handle:
        return None
    try:
        path = ctypes.create_unicode_buffer(32768)
        size = wintypes.DWORD(len(path))
        if kernel.QueryFullProcessImageNameW(wintypes.HANDLE(handle), 0, path, ctypes.byref(size)):
            return Path(path.value).resolve()
    finally:
        kernel.CloseHandle(wintypes.HANDLE(handle))


def steam_process(pid, root):
    return process_image(pid) == (root / 'steam.exe').resolve()


def steam_status():
    pid = registry(r'\ActiveProcess', 'pid')
    if not pid or not steam_process(pid, steam_root()):
        return 'steam_starting'
    return 'ready' if registry(r'\ActiveProcess', 'ActiveUser') else 'steam_login'


def desktop():
    from ctypes import wintypes
    kernel = ctypes.windll.kernel32
    session = wintypes.DWORD()
    if not kernel.ProcessIdToSessionId(os.getpid(), ctypes.byref(session)):
        return 'no_desktop'
    if not session.value or session.value != kernel.WTSGetActiveConsoleSessionId():
        return 'no_desktop'
    user = ctypes.windll.user32
    user.OpenInputDesktop.restype = wintypes.HANDLE
    handle = user.OpenInputDesktop(0, False, 1)
    if not handle:
        return 'locked'
    try:
        name = ctypes.create_unicode_buffer(256)
        size = wintypes.DWORD()
        ok = user.GetUserObjectInformationW(wintypes.HANDLE(handle), 2, name, ctypes.sizeof(name), ctypes.byref(size))
        return 'ready' if ok and name.value.lower() == 'default' else 'locked'
    finally:
        user.CloseDesktop(wintypes.HANDLE(handle))


def launch(app, expires):
    if app is None:
        return desktop()
    if not APP_ID.fullmatch(app):
        return 'not_installed'
    root = steam_root()
    item = next((g for g in catalog(root) if str(g['appId']) == app), None)
    if not item:
        return 'not_installed'
    if item['state'] != 'installed':
        return 'unavailable' if item['state'] == 'unknown' else item['state']
    status = desktop()
    if status != 'ready':
        return status
    steam = steam_status()
    if steam != 'ready':
        return steam
    if time.time() >= expires:
        return 'unavailable'
    subprocess.Popen([str(root / 'steam.exe'), '-applaunch', app], cwd=root, creationflags=0x08000000,
                     stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    return 'launch_requested'


def window_pid(hwnd):
    from ctypes import wintypes
    user = ctypes.windll.user32
    handle = wintypes.HWND(hwnd)
    user.GetWindow.restype = wintypes.HWND
    if user.IsWindowVisible(handle) and not user.GetWindow(handle, 4):  # GW_OWNER
        pid = wintypes.DWORD()
        if user.GetWindowThreadProcessId(handle, ctypes.byref(pid)):
            return pid.value


def desktop_windows():
    from ctypes import wintypes
    windows = []
    callback = ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)

    @callback
    def collect(hwnd, _):
        windows.append(hwnd)
        return True

    if not ctypes.windll.user32.EnumWindows(collect, 0):
        raise ctypes.WinError()
    return windows


def post_close(hwnd):
    from ctypes import wintypes
    return ctypes.windll.user32.PostMessageW(wintypes.HWND(hwnd), 0x0010, 0, 0)  # WM_CLOSE


def close_game(app, expires):
    installed = list(installations(steam_root()))
    folders = {folder for row, folder in installed if str(row['appId']) == app}
    if not folders:
        return 'not_installed'
    if len(folders) != 1:
        return 'ambiguous'
    folder, = folders
    location = folder.resolve(strict=True)
    if (location.parent != folder.parent.resolve(strict=True) or folder.is_symlink()
            or getattr(folder, 'is_junction', lambda: False)()
            or any(other.resolve() == location and str(row['appId']) != app for row, other in installed)):
        return 'ambiguous'
    if registry('\\Apps\\' + app, 'Running') != 1:
        return 'not_running'
    matches = []
    for hwnd in desktop_windows():
        pid = window_pid(hwnd)
        image = process_image(pid) if pid else None
        if image and image.is_relative_to(location):
            matches.append((hwnd, pid, image))
    if not matches:
        return 'no_window'
    if len(matches) != 1:
        return 'ambiguous'
    hwnd, pid, image = matches[0]
    if registry('\\Apps\\' + app, 'Running') != 1:
        return 'not_running'
    if process_image(pid) != image or window_pid(hwnd) != pid:
        return 'no_window'
    if desktop() != 'ready' or time.time() >= expires:
        return 'unavailable'
    return 'close_requested' if post_close(hwnd) else 'no_window'


def booster():
    spec = importlib.util.spec_from_file_location('booster', Path(__file__).with_name('booster.py'))
    module = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = module
    spec.loader.exec_module(module)
    return module


def update_game(app, expires):
    root = steam_root()
    entries = [item for item, _ in installations(root)]
    matches = [g for g in entries if g['appId'] == int(app)]
    if not matches:
        return 'not_installed'
    if len(matches) != 1:
        return 'manual_update'
    game = matches[0]
    if game['state'] != 'update_required':
        return {'installed': 'no_update_pending', 'updating': 'updating',
                'running': 'game_running'}.get(game['state'], 'unavailable')
    title = game['name']
    if sum(g['name'].casefold() == title.casefold() for g in entries) != 1:
        return 'manual_update'
    status = steam_status()
    if status != 'ready':
        return status
    script = Path(__file__).with_name('download.ps1').read_text(encoding='utf-8')
    encoded = base64.b64encode(script.encode('utf-16le')).decode('ascii')
    shell = Path(os.environ['SystemRoot']) / 'System32/WindowsPowerShell/v1.0/powershell.exe'
    remaining = expires - time.time()
    if remaining <= 0:
        return 'unavailable'
    try:
        result = subprocess.run([str(shell), '-NoLogo', '-NoProfile', '-NonInteractive',
                                 '-EncodedCommand', encoded], cwd=shell.parent,
                                env=dict(os.environ, AMADEUS_GAME_TITLE=title, AMADEUS_GAME_ROOT=str(root),
                                         AMADEUS_DEADLINE_MS=str(int(expires * 1000))),
                                creationflags=0x08000000, stdin=subprocess.DEVNULL,
                                stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=remaining)
    except subprocess.TimeoutExpired:
        return 'unavailable'
    return {0: 'update_requested', 2: 'manual_update'}.get(result.returncode, 'unavailable')


def perform(job, expires):
    # Old rows contain a decimal app ID for launch or NULL for a desktop probe.
    if job is None or APP_ID.fullmatch(job):
        return launch(job, expires)
    action, _, app = job.partition(':')
    if action not in ('boost', 'boost_status', 'close', 'update') or not APP_ID.fullmatch(app):
        return 'unavailable'
    status = desktop()
    if status != 'ready':
        return status
    if time.time() >= expires:
        return 'unavailable'
    if action == 'update':
        return update_game(app, expires)
    if action == 'close':
        return close_game(app, expires)
    root = steam_root()
    game = next((g for g in catalog(root) if str(g['appId']) == app), None)
    if not game:
        return 'not_installed'
    return booster().run(action, int(app), game['name'], expires, root)


def worker(db):
    with db:
        row = db.execute("UPDATE job SET status='claimed' WHERE status='pending' AND expires>? "
                         "RETURNING id, app, expires", (time.time(),)).fetchone()
    if row:
        request, app, expires = row
        try:
            status = perform(app, expires)
        except Exception:
            status = 'unavailable'
        with db:
            db.execute('UPDATE job SET status=? WHERE id=?', (status, request))


def request(db, app):
    request_id = uuid.uuid4().hex
    with db:
        db.execute('CREATE TABLE IF NOT EXISTS job (id TEXT PRIMARY KEY, app TEXT, expires REAL, status TEXT)')
        db.execute('DELETE FROM job WHERE expires <= ?', (time.time(),))
        if db.execute('SELECT 1 FROM job').fetchone():
            return 'busy'
        db.execute("INSERT INTO job VALUES (?, ?, ?, 'pending')", (request_id, app, time.time() + 8))
    try:
        deadline = time.monotonic() + 9
        task = Path(os.environ['SystemRoot']) / 'System32' / 'schtasks.exe'
        subprocess.run([str(task), '/run', '/tn', TASK], creationflags=0x08000000,
                       stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                       check=True, timeout=3)
        row = None
        while time.monotonic() < deadline:
            row = db.execute('SELECT status FROM job WHERE id=?', (request_id,)).fetchone()
            if row and row[0] not in ('pending', 'claimed'):
                return row[0]
            time.sleep(.1)
        return 'no_desktop' if row == ('pending',) else 'unavailable'
    finally:
        with db:
            db.execute('DELETE FROM job WHERE id=?', (request_id,))


def main(args):
    if args == ['check']:
        if not Path(__file__).with_name('download.ps1').is_file() or not callable(booster().run):
            return dict(status='unsupported')
        return dict(status='ok', count=len(catalog(steam_root())))
    if args == ['steam']:
        return dict(status=steam_status())
    if args == ['list']:
        return dict(status='ok', games=catalog(steam_root()))
    with closing(sqlite3.connect(DB, timeout=1)) as db:
        if args == ['desktop']:
            worker(db)
            return
        if args == ['probe']:
            return dict(status=request(db, None))
        if len(args) == 2 and APP_ID.fullmatch(args[1]) and int(args[1]) <= 4294967295:
            action, app = args
            if action == 'launch':
                return dict(status=request(db, app))
            if action in ('boost', 'boost_status', 'close', 'update'):
                return dict(status=request(db, f'{action}:{app}'))
    return dict(status='unavailable')


if __name__ == '__main__':
    try:
        result = main(sys.argv[1:])
    except Exception:
        result = dict(status='unavailable')
    if sys.stdout and result is not None:
        print(json.dumps(result, separators=(',', ':')))
