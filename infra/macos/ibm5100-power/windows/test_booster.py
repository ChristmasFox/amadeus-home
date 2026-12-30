import os
from pathlib import Path
import shutil
import struct
import subprocess
import tempfile
import time
import unittest
from unittest.mock import patch

import booster


class Booster(unittest.TestCase):
    def test_titles_only_for_matching_app(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            cache = root / 'appcache' / 'appinfo'
            cache.mkdir(parents=True)
            keys = b'appinfo\0name_localized\0schinese\0'
            value = (bytes(10) + struct.pack('<I', 42) + struct.pack('<BIBI', 0, 1, 1, 2)
                     + '星际'.encode() + b'\0\x08')
            header = struct.pack('<4I4I', 0x0756442a, 1, 0, 256, 1, 80, 3, len(keys)) + bytes(12)
            index = struct.pack('<III', 42, 0, len(value)) + bytes(68)
            (cache / 'appinfo_00.vdf').write_bytes(header + index + keys + bytes(20) + value)
            self.assertEqual(list(booster.titles(root, 42, 'Orbit')), ['Orbit', '星际'])
            self.assertEqual(list(booster.titles(root, 43, 'Moon')), ['Moon'])

    def test_registration_requires_verified_path(self):
        with tempfile.TemporaryDirectory() as temp:
            exe = Path(temp) / 'leigod.exe'
            exe.touch()
            self.assertTrue(booster.installed(exe, temp, ''))
            self.assertTrue(booster.installed(exe, '', f'"{exe}",0'))
            self.assertFalse(booster.installed(exe, '', f'"{exe}.bak",0'))
            self.assertFalse(booster.installed(exe, temp + '-other', str(exe)))
            self.assertFalse(booster.installed(exe, '', ''))

    @patch.object(booster, 'client_path', return_value=Path('leigod.exe'))
    @patch.object(booster, 'inspect_client')
    @patch.object(booster, 'start_client')
    def test_safe_cold_start_and_read_only(self, start, inspect, client):
        end = time.time() + 5
        inspect.return_value = 'absent'
        self.assertEqual(booster.run('boost_status', 42, 'Orbit', end), 'not_accelerated')
        self.assertFalse(inspect.call_args.args[2])
        self.assertEqual(booster.run('boost', 42, 'Orbit', 0), 'unavailable')
        start.assert_not_called()
        self.assertEqual(booster.run('boost', 42, 'Orbit', end), 'client_starting')
        inspect.return_value = 'loading'
        self.assertEqual(booster.run('boost_status', 42, 'Orbit', end), 'client_starting')
        self.assertEqual(booster.run('boost', 42, 'Orbit', end), 'client_starting')
        inspect.return_value = 'unrecognized'
        self.assertEqual(booster.run('boost', 42, 'Orbit', end), 'unavailable')
        start.assert_called_once_with(client.return_value)

    @unittest.skipUnless(shutil.which('pwsh') or os.name == 'nt', 'PowerShell not installed')
    def test_policy_requires_exact_ui_evidence(self):
        checks = """
$startCard = @{buttons=@('button'); stop=$false; active=$false}
$activeCard = @{buttons=@(); stop=$true; active=$true}
Decide @('开始加速') @($startCard)
Decide @('加速中','停止加速') @($activeCard)
Decide @('加速中','停止加速') @($startCard)
Decide @('加速中','停止加速') @()
Decide @('停止加速') @($activeCard)
Decide @('正在加速') @($startCard)
Decide @('开始加速','恢复计时') @($startCard)
Decide @('开始加速','选择区服') @($startCard)
Decide @('开始加速') @($startCard, $startCard)
Decide @('开始加速') @()
"""
        script = ('$ErrorActionPreference = "Stop"\n' + booster.POLICY + '\nfunction ParseOnly {\n'
                  + booster.UI + '\n}\n' + checks)
        encoded = booster.base64.b64encode(script.encode('utf-16le')).decode('ascii')
        result = subprocess.run([shutil.which('pwsh') or 'powershell.exe', '-NoProfile', '-NonInteractive',
                                 '-EncodedCommand', encoded], capture_output=True, check=True, timeout=10,
                                creationflags=0x08000000 if os.name == 'nt' else 0)
        self.assertEqual(result.stdout.decode('ascii').splitlines(), [
            'not_accelerated', 'accelerated', 'needs_attention', 'other_game', 'needs_attention',
            'boost_requested', 'needs_attention', 'needs_attention', 'unsupported', 'unsupported',
        ])


class Sessions(unittest.TestCase):
    def test_catalog_exact_steam_link(self):
        with tempfile.TemporaryDirectory() as root:
            exe = Path(root) / 'leigod.exe'
            folder = exe.parent / 'resources' / 'static'
            folder.mkdir(parents=True)
            rows = [dict(id=i, title='星际', client_launch_config_v11={'Steam': f'steam://rungameid/{i}'})
                    for i in (12, 123)]
            (folder / ('a'*32)).write_bytes(booster.gzip.compress(booster.json.dumps({'game_list': rows}).encode()))
            self.assertEqual(booster.catalog(exe, 12), {'12': {'星际'}})

    def test_latest_verified_event(self):
        prefix = '[7][2026-10-01 10:00:00.120] [debug] '
        event = prefix + 'notify [accelerating-status-change] ' + booster.json.dumps(
            dict(id='42', status='running', option=dict(game_id=42, game_name='星际')))
        live = {'7': '2026-10-01 09:00:00'}
        games = {'42': {'星际'}}
        self.assertEqual(booster.session_state([event], live, games), 'accelerated')
        self.assertEqual(booster.session_state([event], live, {}), 'other_game')
        self.assertIsNone(booster.session_state([event], {'7': '2026-10-01 11:00:00'}, games))
        self.assertIsNone(booster.session_state([event], {'8': live['7']}, games))
        for newer in ('ipc handle stop-acc with []', 'notify [accelerating-status-change] {}'):
            self.assertEqual(booster.session_state([event, prefix + newer], live, games), 'needs_attention')

    @patch.object(booster, 'client_path', return_value=Path('leigod.exe'))
    @patch.object(booster, 'inspect_client', return_value='pids:7')
    @patch.object(booster, 'running_state', return_value='accelerated')
    @patch.object(booster, 'start_client')
    def test_verified_session_never_restarted(self, start, state, inspect, client):
        self.assertEqual(booster.run('boost', 12, 'Orbit', time.time()+5), 'accelerated')
        start.assert_not_called()
        self.assertFalse(inspect.call_args.args[2])
