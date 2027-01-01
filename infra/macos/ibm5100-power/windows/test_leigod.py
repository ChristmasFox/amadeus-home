import contextlib
import hashlib
import importlib.util
import io
import json
import shutil
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch

import leigod


spec = importlib.util.spec_from_file_location("worker", leigod.BUNDLE / "worker.py")
worker = importlib.util.module_from_spec(spec)
spec.loader.exec_module(worker)


class CLI(unittest.TestCase):
    def test_reject_implicit_time_and_invalid_app(self):
        with patch.object(leigod.subprocess, 'check_output') as host, contextlib.redirect_stderr(io.StringIO()):
            for args in (['10', 'start'], ['10', 'open', '--allow-time'], ['10', 'start', '--allow'],
                         ['10', 'status', '--allow-time'], ['0', 'start', '--allow-time'], ['0', 'launch'], ['-1'], ['9000000000']):
                with patch('sys.argv', ['leigod.py', *args]), self.assertRaises(SystemExit):
                    leigod.main()
            host.assert_not_called()

    def test_wrong_host(self):
        with patch('sys.argv', ['leigod.py', '42']), patch.object(
                leigod.subprocess, 'check_output', return_value=b'other'), self.assertRaises(SystemExit):
            leigod.main()

    def test_payload_and_default_read_only(self):
        for args, op in [([], 'status'), (['inspect'], 'status'), (['open'], 'open'),
                         (['start', '--allow-time'], 'start'), (['pause'], 'pause'), (['exit'], 'exit')]:
            with patch('sys.argv', ['leigod.py', '42', *args]), patch.object(
                    leigod.subprocess, 'check_output', return_value=b'IBM-5100'), patch.object(
                    leigod, 'engine', return_value={}), patch.object(leigod.subprocess, 'run') as run:
                leigod.main()
                run.assert_called_once()
                data = run.call_args.kwargs['input']
                self.assertIn(f"run(*[42, '{op}'".encode(), data)
                compile(data, 'worker', 'exec')

    def test_engine_refuses_partial_or_modified_sources(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            hashes = {name: hashlib.sha256(name.encode()).hexdigest() for name in leigod.ENGINE}
            with patch.object(leigod, 'ENGINE', hashes):
                with self.assertRaises(FileNotFoundError):
                    leigod.engine(root)
                for name in hashes:
                    (root / name).write_bytes(name.encode())
                self.assertEqual(leigod.engine(root), {name: name for name in hashes})
                (root / 'Window.cs').write_text('changed')
                with self.assertRaises(ValueError):
                    leigod.engine(root)


class Worker(unittest.TestCase):
    def test_registration_requires_verified_path(self):
        with tempfile.TemporaryDirectory() as temp:
            exe = Path(temp) / 'leigod.exe'
            exe.touch()
            self.assertTrue(worker.installed(exe, temp, ''))
            self.assertTrue(worker.installed(exe, '', f'"{exe}",0'))
            self.assertFalse(worker.installed(exe, '', f'"{exe}.bak",0'))
            self.assertFalse(worker.installed(exe, temp + '-other', str(exe)))
            self.assertFalse(worker.installed(exe, '', ''))

    def test_only_target_game_blocks_disruptive_operations(self):
        game = {'appId': 42, 'state': 'installed'}
        running = {'appId': 7, 'state': 'running'}
        worker.check_game(42, 'status', [game, running])
        worker.check_game(42, 'start', [game, running])
        worker.check_game(42, 'open', [dict(game, state='running')])
        worker.check_game(0, 'exit', [])
        worker.check_game(0, 'pause', [game])
        worker.check_game(0, 'status', [game, running])
        worker.check_game(0, 'open', [])
        for operation, entries, expected in [
            ('status', [], 'not_installed'), ('start', [game, game], 'not_installed'),
            *((op, [dict(game, state='running')], 'game_running') for op in ['start', 'pause', 'exit']),
        ]:
            with contextlib.redirect_stdout(io.StringIO()) as out, self.assertRaises(SystemExit):
                worker.check_game(42, operation, entries)
            self.assertEqual(json.loads(out.getvalue()), {'status': expected})

    @unittest.skipUnless(shutil.which('pwsh'), 'PowerShell required')
    def test_completion_between_polls_never_returns_running_or_starts_twice(self):
        script = (leigod.BUNDLE / 'run.ps1').read_text()
        # Isolate the task lifecycle. Never register a task or launch a client.
        mock = """
$ErrorActionPreference = 'Stop'
$name = 'mock'
$script:polls = 0
function Start-ScheduledTask { Write-Output 'start' }
function Start-Sleep { if ($script:polls -gt 4) {throw 'stuck'} }
function Get-ScheduledTask {
    $script:polls++
    return @{State='Ready'}
}
function Get-ScheduledTaskInfo {
    $code = if ($script:polls -lt 2) {0x41301} else {103}
    return @{LastRunTime=[datetime]::Now; LastTaskResult=$code}
}
function Stop-ScheduledTask { throw 'timeout' }
function Unregister-ScheduledTask { Write-Output 'cleanup' }
"""
        result = subprocess.run([shutil.which('pwsh'), '-NoProfile', '-NonInteractive', '-Command',
                                 mock + script[script.index('try {'):]], capture_output=True, timeout=8)
        self.assertEqual(result.stdout.splitlines(), [b'start', b'cleanup'])
        self.assertEqual(result.returncode, 103)

    @patch.dict(worker.os.environ, SystemRoot='/Windows')
    @patch.object(subprocess, 'CREATE_NO_WINDOW', 0x08000000, create=True)
    @patch.object(subprocess, 'run')
    def test_one_gui_launch_bounded_exit_status_and_no_console(self, run):
        files = {'Launcher.cs': '', 'control.ps1': '', 'Window.cs': ''}
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            for op, result, expected in [('start', 'accelerated', 'accelerated'),
                                         ('launch', 'client_running', 'client_running'),
                                         ('open', 'detail_requested', 'detail_requested'),
                                         ('status', 0x4c9a9667, 'accelerated'),
                                         ('exit', 0x4c9a9667, 'unconfirmed'),
                                         ('exit', 'booster_exited', 'booster_exited'),
                                         ('pause', 'paused', 'paused'), ('start', 99, 'unconfirmed'),
                                         ('start', 0, 'unconfirmed'), ('start', 999, 'unconfirmed')]:
                run.reset_mock()
                run.return_value.returncode = result if isinstance(result, int) else 100 + worker.RESULTS.index(result)
                self.assertEqual(worker.invoke(root, 42, op, 'client.exe', files, ''), expected)
                request = (root / 'request').read_text().splitlines()
                self.assertEqual(request[1:3], ['0', 'open'] if op == 'launch' else ['42', op])
                self.assertEqual(request[3].split(','), list(worker.RESULTS))
                self.assertEqual(run.call_count, 2)
                self.assertIn('/target:winexe', run.call_args_list[0].args[0])
                for call in run.call_args_list:
                    self.assertEqual(call.kwargs['creationflags'], 0x08000000)
                    for stream in ['stdin', 'stdout', 'stderr']:
                        self.assertEqual(call.kwargs[stream], subprocess.DEVNULL)
