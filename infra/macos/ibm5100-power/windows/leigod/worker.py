"""Runs over SSH. Code and the UI worker are staged only for this invocation."""
import base64
import ctypes
import json
import os
from pathlib import Path
import subprocess as sp
import sys
import tempfile
import time
import types


def module(name, source):
    mod = types.ModuleType(name)
    mod.__file__ = name + '.py'
    sys.modules[name] = mod
    exec(compile(source, mod.__file__, 'exec'), mod.__dict__)
    return mod


def finish(status, **values):
    print(json.dumps(dict(status=status, **values)))
    raise SystemExit(0 if status in ('ready', 'accelerated', 'paused', 'selectable', 'client_running', 'client_starting', 'not_accelerated') else 1)


def run(app, action, source, runner):
    if os.environ['COMPUTERNAME'] != 'IBM-5100' or not ctypes.windll.shell32.IsUserAnAdmin():
        finish('wrong_session')
    # Serialize independent manual invocations on the Windows host.
    kernel = ctypes.windll.kernel32
    kernel.CreateMutexW.restype = ctypes.c_void_p
    mutex = kernel.CreateMutexW(None, True, 'Global\\AmadeusLeiGodAction')
    if not mutex or kernel.GetLastError() == 183:
        finish('busy')
    # The SSH worker exits after a single operation, releasing its mutex.
    exe = booster.client_path()
    if not exe:
        finish('unsupported')
    installed = games.catalog(games.steam_root())
    if not any(game['appId'] == app for game in installed):
        finish('not_installed')
    if action != 'status' and any(game['state'] == 'running' for game in installed):
        finish('game_running')
    titles = booster.catalog(exe, app)
    labels = sorted({x for group in titles.values() for x in group if x.isprintable() and len(x) <= 80})
    if not labels:
        finish('no_matching_title')
    win = Path(os.environ['SystemRoot'])
    fw = win/'Microsoft.NET/Framework64/v4.0.30319'
    refs = [fw/'System.Runtime.WindowsRuntime.dll', fw/'System.Runtime.dll']
    refs += [win/'System32/WinMetadata'/('Windows.'+n+'.winmd') for n in
             ['Foundation', 'Storage', 'Media', 'Graphics', 'Globalization']]
    with tempfile.TemporaryDirectory(prefix='AmadeusLei-', dir=os.environ['ProgramFiles']) as path:
        d = Path(path)
        (d/'Window.cs').write_text(source, encoding='utf-8-sig')
        (d/'client').write_text(str(exe), encoding='utf8')
        (d/'request').write_text('\n'.join([action, *labels]), encoding='utf8')
        sp.run([str(fw/'csc.exe'), '/nologo', '/target:winexe', '/platform:x64', '/out:inspect.exe',
                '/r:System.Drawing.dll', *['/r:'+str(r) for r in refs], 'Window.cs'], cwd=d, check=True)
        shell = str(win/'System32/WindowsPowerShell/v1.0/powershell.exe')
        def invoke(stage):
            result = sp.run([shell, '-NoProfile', '-NonInteractive', '-EncodedCommand',
                             base64.b64encode(runner.encode('utf-16le')).decode()], cwd=d,
                            env=dict(os.environ, LG_PATH=str(exe), LG_STAGE=stage), capture_output=True)
            if result.returncode == 20 and stage == 'verify' and action == 'launch':
                invoke('cold')
                return
            if result.returncode == 21:
                finish('client_starting')
            if result.returncode == 22:
                finish('unsupported')
            if result.returncode == 20:
                finish('client_not_running')
            if result.returncode:
                finish('helper_failed', stage=stage)
        invoke('verify')
        if action == 'launch':
            if (d/'pids').exists():
                finish('client_running')
            lines = (d/'result.txt').read_text(encoding='utf-8-sig').splitlines()
            finish(lines[0], focus_unchanged='focus_unchanged=True' in lines,
                   focus_intervention='focus_intervention=True' in lines)
        pids = (d/'pids').read_text().split()
        state = booster.running_state(exe, pids, titles)
        if action == 'status':
            finish(state or 'not_accelerated')
        if state == 'other_game' or (state == 'accelerated' and action != 'pause'):
            finish(state)
        if action == 'pause' and state != 'accelerated':
            finish('target_not_confirmed')
        invoke('run')
        if not (d/'result.txt').is_file():
            finish('no_desktop_result')
        lines = (d/'result.txt').read_text(encoding='utf-8-sig').splitlines()
        focus = next((line.endswith('True') for line in lines if line.startswith('focus_unchanged=')), None)
        evidence = dict(focus_unchanged=focus, focus_intervention='focus_intervention=True' in lines)
        if 'clicked' not in lines:
            finish(lines[0] if lines else 'no_result', **evidence)
        for _ in range(16):
            if action == 'start' and booster.running_state(exe, pids, titles) == 'accelerated':
                finish('accelerated', **evidence)
            if (action == 'pause' and 'pause_verified' in lines
                    and booster.running_state(exe, pids, titles) == 'not_accelerated'):
                finish('paused', **evidence)
            time.sleep(.5)
        finish('unconfirmed', **evidence)
