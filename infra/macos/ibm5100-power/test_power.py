import hmac
import io
import json
import os
from pathlib import Path
import sqlite3
import subprocess
import tempfile
import time
import unittest
from unittest.mock import patch

import power


class Connection:
    def __init__(self, request):
        self.input = io.BytesIO(request)
        self.output = io.BytesIO()

    def makefile(self, *args, **kwargs):
        return self.input

    def settimeout(self, timeout):
        pass

    def sendall(self, data):
        self.output.write(data)


class SignedRoutes(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        for name, value in [('ROOT', Path(temp.name)), ('KEY', os.urandom(32)), ('MAC', bytes(6))]:
            p = patch.object(power, name, value, create=True)
            p.start()
            self.addCleanup(p.stop)
        db = sqlite3.connect(power.ROOT / 'audit.sqlite3')
        self.addCleanup(db.close)
        db.execute('CREATE TABLE requests (id TEXT PRIMARY KEY, created INTEGER, path TEXT, result TEXT)')
        self.db = db
        for name in ['wake', 'shutdown', 'subprocess.run']:
            p = patch('power.' + name)
            setattr(self, name.split('.')[-1], p.start())
            self.addCleanup(p.stop)

    def post(self, path, rid='a', signed=None, code=200):
        stamp = int(time.time())
        message = f'{stamp}\n{rid * 64}\n{signed or path}'.encode()
        signature = hmac.digest(power.KEY, message, 'sha256').hex()
        request = Connection((f'POST {path} HTTP/1.0\r\nContent-Length: 0\r\nX-Timestamp: {stamp}\r\n'
                              f'X-Request-Id: {rid * 64}\r\nX-Signature: {signature}\r\n\r\n').encode())
        power.Handler(request, ('local', 0), None)
        header, body = request.output.getvalue().split(b'\r\n\r\n')
        self.assertEqual(int(header.split()[1]), code)
        return json.loads(body)

    def test_only_signed_numeric_app_ids(self):
        self.post('/v1/launch/42', signed='/v1/launch/43', code=403)
        self.post('/v1/games', signed='/v1/wake', code=403)
        for invalid in ['0', '012', '1&whoami', '2/3', '4?x', '4294967296', '-1', '']:
            self.post('/v1/launch/' + invalid, code=400)
        self.run.assert_not_called()
        self.shutdown.assert_not_called()
        self.wake.assert_not_called()

    def test_read_then_launch_and_deduplicate(self):
        game = {'appId': 42, 'name': 'Example', 'state': 'updating', 'total': 500, 'downloaded': 123}
        self.run.return_value.returncode = 0
        self.run.return_value.stdout = json.dumps({'status': 'ok', 'games': [dict(game, path='private')]})
        self.assertEqual(self.post('/v1/games'), {'status': 'ok', 'games': [game]})
        self.assertEqual(self.run.call_args.args[0], power.SSH + [power.GAMES + ' list'])
        self.assertEqual(self.db.execute('SELECT count(*) FROM requests').fetchone(), (0,))
        self.run.return_value.stdout = b'{"status":"launch_requested"}'
        self.assertEqual(self.post('/v1/launch/42')['status'], 'launch_requested')
        self.assertEqual(self.run.call_args.args[0], power.SSH + [power.GAMES + ' launch 42'])
        self.assertEqual(self.post('/v1/launch/43')['status'], 'duplicate')
        self.assertEqual(self.post('/v1/shutdown', 'b')['status'], 'busy')
        self.assertEqual(self.run.call_count, 2)
        self.shutdown.assert_not_called()

    def test_steam_probe_does_not_launch_or_leak_user(self):
        self.run.return_value.returncode = 0
        self.run.return_value.stdout = b'{"status":"steam_login","user":"private"}'
        self.assertEqual(self.post('/v1/steam'), {'status': 'steam_login'})
        self.assertEqual(self.run.call_args.args[0], power.SSH + [power.GAMES + ' steam'])
        self.assertEqual(self.db.execute('SELECT count(*) FROM requests').fetchone(), (0,))

    def test_timeout_does_not_retry(self):
        self.run.side_effect = subprocess.TimeoutExpired('test', 1)
        self.assertEqual(self.post('/v1/games')['status'], 'unavailable')
        self.assertEqual(self.post('/v1/launch/42')['status'], 'unavailable')
        self.assertEqual(self.post('/v1/launch/42')['status'], 'duplicate')
        self.assertEqual(self.run.call_count, 2)


if __name__ == '__main__':
    unittest.main()
