import sqlite3
import struct
import tempfile
import time
import unittest
from pathlib import Path
from unittest.mock import patch

import games


class GamesTest(unittest.TestCase):
    def test_catalog_uses_installed_games_across_libraries(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            apps = root / 'steamapps'
            apps.mkdir()
            extra = root / 'More Games'
            (apps / 'libraryfolders.vdf').write_text(f'"path" "{extra}"\n', encoding='utf-8')
            cache = root / 'appcache' / 'appinfo'
            cache.mkdir(parents=True)
            keys = b'appinfo\0appid\0common\0name\0type\0'
            index = payload = b''
            for app, kind, lib in [(1, b'Game', root), (2, b'Tool', root), (3, b'Game', extra)]:
                value = bytes(10) + struct.pack('<I', app) + struct.pack('<BI', 1, 4) + kind + b'\0'
                index += struct.pack('<III', app, len(payload), len(value)) + bytes(68)
                payload += bytes(20) + value
                path = lib / 'steamapps'
                (path / 'common' / str(app)).mkdir(parents=True)
                (path / f'appmanifest_{app}.acf').write_text(
                    f'"appid" "{app}"\n"name" "Title {app}"\n"installdir" "{app}"\n'
                    '"StateFlags" "258"\n"BytesDownloaded" "100"\n"BytesToDownload" "200"\n',
                    encoding='utf-8')
            header = struct.pack('<4I4I', 0x0756442a, 1, 0, 256, 3, len(index), 5, len(keys)) + bytes(12)
            shard = cache / 'appinfo_00.vdf'
            shard.write_bytes(header + index + keys + payload)
            with patch.object(games, 'registry', return_value=0):
                rows = games.catalog(root)
                self.assertEqual({row['appId'] for row in rows}, {1, 3})
                self.assertEqual(rows[0]['state'], 'updating')
                self.assertEqual(rows[0]['downloaded'], 100)
                self.assertEqual(rows[0]['total'], 200)
                (extra / 'steamapps' / 'common' / '3').rmdir()
                self.assertEqual(len(games.catalog(root)), 1)
                shard.write_bytes(b'unsupported')
                with self.assertRaises(ValueError):
                    games.catalog(root)

    def test_state(self):
        for flags, state in [(4, 'installed'), (6, 'update_required'), (512, 'update_required'),
                             (68, 'running'), (256, 'updating'), (32, 'unknown')]:
            self.assertEqual(games.state({'stateflags': str(flags)}, False), state)
        self.assertEqual(games.state({'stateflags': '4', 'buildid': '7', 'targetbuildid': '8'}, False),
                         'update_required')
        self.assertEqual(games.state({}, True), 'running')

    @patch.object(games, 'steam_process')
    @patch.object(games, 'steam_root', return_value=Path('/fake'))
    @patch.object(games, 'registry')
    def test_steam_status(self, registry, root, process):
        registry.side_effect = [0, 42, 42, 0, 42, 100]
        process.side_effect = [False, True, True]
        self.assertEqual(games.steam_status(), 'steam_starting')
        self.assertEqual(games.steam_status(), 'steam_starting')
        self.assertEqual(games.steam_status(), 'steam_login')
        self.assertEqual(games.steam_status(), 'ready')

    @patch.object(games, 'steam_status', return_value='ready')
    @patch.object(games, 'steam_root', return_value=Path('/fake'))
    @patch.object(games, 'catalog')
    @patch.object(games, 'desktop', return_value='ready')
    @patch.object(games.subprocess, 'Popen')
    def test_launch(self, start, desktop, catalog, root, steam):
        expires = time.time() + 5
        self.assertEqual(games.launch(None, expires), 'ready')
        for invalid in ('0', '42.exe', '42 & other', '42\n', '１２'):
            self.assertEqual(games.launch(invalid, expires), 'not_installed')
        catalog.return_value = []
        self.assertEqual(games.launch('42', expires), 'not_installed')
        for state in ('running', 'update_required', 'updating', 'unknown'):
            catalog.return_value = [dict(appId=42, state=state)]
            self.assertNotEqual(games.launch('42', expires), 'launch_requested')
        catalog.return_value = [dict(appId=42, state='installed')]
        self.assertEqual(games.launch('42', 0), 'unavailable')
        for blocked in ('locked', 'no_desktop'):
            desktop.return_value = blocked
            self.assertEqual(games.launch('42', expires), blocked)
        desktop.return_value = 'ready'
        steam.return_value = 'steam_login'
        self.assertEqual(games.launch('42', expires), 'steam_login')
        start.assert_not_called()
        steam.return_value = 'ready'
        self.assertEqual(games.launch('42', expires), 'launch_requested')
        self.assertEqual(start.call_args.args[0], [str(Path('/fake/steam.exe')), '-applaunch', '42'])
        self.assertEqual(start.call_args.kwargs['creationflags'], 0x08000000)

    @patch.object(games, 'launch', return_value='ready')
    def test_claim_once(self, launch):
        db = sqlite3.connect(':memory:')
        self.addCleanup(db.close)
        db.execute('CREATE TABLE job(id TEXT PRIMARY KEY, app TEXT, expires REAL, status TEXT)')
        db.execute("INSERT INTO job VALUES ('1', '42', 0, 'pending')")
        games.worker(db)
        launch.assert_not_called()
        db.execute('UPDATE job SET expires=?', (time.time()+5,))
        self.assertEqual(games.request(db, None), 'busy')
        games.worker(db)
        games.worker(db)
        launch.assert_called_once()
