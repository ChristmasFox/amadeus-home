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

    def test_signed_update_only_once_and_same_app_continuation(self):
        self.post('/v1/update/42', signed='/v1/launch/42', code=403)
        self.post('/v1/update/0', code=400)
        self.run.assert_not_called()
        self.run.return_value.returncode = 0
        self.run.return_value.stdout = b'{"status":"update_requested"}'
        self.assertEqual(self.post('/v1/update/42')['status'], 'update_requested')
        self.assertEqual(self.run.call_args.args[0], power.SSH + [power.GAMES + ' update 42'])
        self.assertEqual(self.post('/v1/update/42')['status'], 'duplicate')
        self.assertEqual(self.post('/v1/update/42', 'b')['status'], 'busy')
        self.assertEqual(self.post('/v1/launch/43', 'c')['status'], 'busy')
        self.assertEqual(self.run.call_count, 1)
        self.run.return_value.stdout = b'{"status":"launch_requested"}'
        self.assertEqual(self.post('/v1/launch/42', 'd')['status'], 'launch_requested')
        self.assertFalse(power.compatible('/v1/boost/42', '/v1/update/42', 'manual_update'))
        self.assertTrue(power.compatible('/v1/boost/42', '/v1/update/42', 'update_requested'))
        self.wake.assert_not_called()
        self.shutdown.assert_not_called()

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

    def test_preparation_steps_are_distinct_and_scoped_to_one_game(self):
        self.wake.return_value = 'already_online'
        self.assertEqual(self.post('/v1/wake')['status'], 'already_online')
        self.run.return_value.returncode = 0
        self.run.return_value.stdout = b'{"status":"not_accelerated"}'
        self.assertEqual(self.post('/v1/boost_status/7', 'b')['status'], 'not_accelerated')
        self.assertEqual(self.run.call_args.args[0][-2:], ['7', 'status'])
        self.assertNotIn('--allow-time', self.run.call_args.args[0])
        self.run.return_value.stdout = b'{"status":"boost_requested"}'
        self.assertEqual(self.post('/v1/boost/7', 'c')['status'], 'boost_requested')
        self.assertEqual(self.post('/v1/boost/7', 'c')['status'], 'duplicate')
        self.assertEqual(self.post('/v1/boost/7', 'd')['status'], 'busy')
        self.assertEqual(self.post('/v1/launch/8', 'e')['status'], 'busy')
        self.run.return_value.stdout = b'{"status":"launch_requested"}'
        self.assertEqual(self.post('/v1/launch/7', 'f')['status'], 'launch_requested')
        self.assertEqual(self.run.call_count, 3)

    def test_each_boost_request_maps_to_one_operation(self):
        self.run.return_value.returncode = 0
        for action, op, state, expected in [
            ('boost', 'start', 'accelerated', 'accelerated'),
            ('boost', 'start', 'other_game', 'other_game'),
            ('boost', 'start', 'reset_unconfirmed', 'unconfirmed'),
            ('boost', 'start', 'detail_requested', 'needs_attention'),
            ('boost', 'start', 'ambiguous_game', 'needs_attention'),
            ('boost', 'start', 'unconfirmed', 'unconfirmed'),
            ('boost_open', 'open', 'detail_requested', 'ready'),
            ('boost_open', 'open', 'client_not_running', 'needs_attention'),
            ('boost_pause', 'pause', 'paused', 'paused'),
            ('boost_exit', 'exit', 'booster_exited', 'booster_exited'),
            ('boost_exit', 'exit', 'pause_required', 'pause_required'),
            ('boost_exit', 'exit', 'paused', 'needs_attention'),
            ('boost_status', 'status', 'client_not_running', 'not_accelerated'),
            ('boost_status', 'status', 'status_unavailable', 'needs_attention'),
        ]:
            with self.subTest(action=action, state=state):
                self.run.reset_mock()
                self.run.return_value.stdout = json.dumps({'status': state}).encode()
                self.assertEqual(power.game_request(action, 7), expected)
                self.run.assert_called_once()
                tail = ['7', op] + (['--allow-time'] if op == 'start' else [])
                self.assertEqual(self.run.call_args.args[0][-len(tail):], tail)

    def test_independent_exit_after_matching_actions(self):
        self.run.return_value.returncode = 0
        for action in ('boost', 'launch', 'close', 'update'):
            self.post('/v1/' + action + '/0', code=400)
        self.run.assert_not_called()
        self.run.return_value.stdout = b'{"status":"close_requested"}'
        self.assertEqual(self.post('/v1/close/7')['status'], 'close_requested')
        self.assertEqual(self.post('/v1/boost_pause/8', 'b')['status'], 'busy')
        self.run.return_value.stdout = b'{"status":"paused"}'
        self.assertEqual(self.post('/v1/boost_pause/7', 'c')['status'], 'paused')
        self.run.return_value.stdout = b'{"status":"booster_exited"}'
        self.assertEqual(self.post('/v1/boost_exit/8', 'd')['status'], 'busy')
        self.assertEqual(self.post('/v1/boost_exit/7', 'e')['status'], 'booster_exited')
        self.assertEqual(self.post('/v1/boost_exit/7', 'e')['status'], 'duplicate')
        self.assertEqual(self.run.call_count, 3)

    def test_current_client_reads_and_open_never_authorize_start(self):
        self.run.return_value.returncode = 0
        for action, result in [('boost_status', 'not_accelerated'), ('boost_open', 'client_running')]:
            self.run.return_value.stdout = json.dumps({'status': result}).encode()
            self.assertEqual(self.post('/v1/' + action + '/0')['status'], result)
            self.assertNotIn('--allow-time', self.run.call_args.args[0])
        self.assertTrue(power.compatible('/v1/boost_pause/0', '/v1/close/7', 'close_requested'))
        self.assertFalse(power.compatible('/v1/boost_pause/0', '/v1/close/7', 'ambiguous'))
        self.assertTrue(power.compatible('/v1/boost_open/7', '/v1/update/7', 'updating'))
        self.assertTrue(power.compatible('/v1/launch/7', '/v1/boost_open/7', 'ready'))
        self.assertFalse(power.compatible('/v1/launch/7', '/v1/boost_open/7', 'unconfirmed'))

    def test_exit_without_game_does_not_charge_time(self):
        self.run.return_value.returncode = 0
        self.run.return_value.stdout = b'{"status":"already_paused"}'
        self.assertEqual(self.post('/v1/boost_pause/0')['status'], 'already_paused')
        self.run.return_value.stdout = b'{"status":"paused_exit_unconfirmed"}'
        self.assertEqual(self.post('/v1/boost_exit/0', 'b')['status'], 'paused_exit_unconfirmed')
        self.assertEqual(self.run.call_args.args[0][-2:], ['0', 'exit'])

    def test_only_unsubmitted_boost_can_continue(self):
        self.run.return_value.returncode = 0
        self.run.return_value.stdout = b'{"status":"client_starting"}'
        self.assertEqual(self.post('/v1/boost/7')['status'], 'client_starting')
        self.assertEqual(self.post('/v1/boost/8', 'b')['status'], 'busy')
        self.run.return_value.stdout = b'{"status":"accelerated"}'
        self.assertEqual(self.post('/v1/boost/7', 'c')['status'], 'accelerated')
        self.assertEqual(self.post('/v1/boost/7', 'd')['status'], 'busy')
        self.run.return_value.stdout = b'{"status":"launch_requested"}'
        self.assertEqual(self.post('/v1/launch/7', 'e')['status'], 'launch_requested')

    def test_close_is_explicit_and_uses_no_process_or_shell_input(self):
        self.post('/v1/close/42', signed='/v1/launch/42', code=403)
        for action in ['boost', 'close', 'boost_status']:
            self.post('/v1/' + action + '/42%20/x', code=400)
        self.run.assert_not_called()
        self.run.return_value.returncode = 0
        self.run.return_value.stdout = b'{"status":"close_requested"}'
        self.assertEqual(self.post('/v1/close/42')['status'], 'close_requested')
        self.assertEqual(self.run.call_args.args[0], power.SSH + [power.GAMES + ' close 42'])
        self.shutdown.assert_not_called()
        self.assertEqual(self.post('/v1/boost_status/42')['status'], 'needs_attention')

    def test_timeout_does_not_retry(self):
        self.run.side_effect = subprocess.TimeoutExpired('test', 1)
        self.assertEqual(self.post('/v1/games')['status'], 'unavailable')
        self.assertEqual(self.post('/v1/launch/42')['status'], 'unavailable')
        self.assertEqual(self.post('/v1/launch/42')['status'], 'duplicate')
        self.assertEqual(self.run.call_count, 2)


if __name__ == '__main__':
    unittest.main()
