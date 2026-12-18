import io
import json
import subprocess
import unittest
from contextlib import redirect_stdout
from unittest.mock import patch

from test_capture import FakeObs

from clips import capture, capture_obs


class Status(FakeObs):
    def __init__(self, active):
        super().__init__(None)
        self.active = active

    def send(self, raw):
        data = json.loads(raw)
        if data["op"] == 1:
            return super().send(raw)
        self.sent.append(data)
        self.messages.append({"op": 7, "d": {
            "requestId": data["d"]["requestId"], "requestStatus": {"result": True},
            "responseData": {"outputActive": self.active},
        }})
        return len(raw)


class Diagnostics(unittest.TestCase):
    def test_status_cannot_save_or_toggle_replay(self):
        for output in (True, False):
            ws = Status(output)
            self.assertIs(capture_obs.active(ws, ""), output)
            self.assertEqual([m["d"].get("requestType") for m in ws.sent], [None, "GetReplayBufferStatus"])

    def check(self):
        output = io.StringIO()
        config = {"host": "machine", "drop": "ClipsDrop", "replies": "ClipsReplies", "port": 4455}
        with redirect_stdout(output):
            passed = capture.diagnose(config, "fake-password")
        self.assertNotIn("fake-password", output.getvalue())
        self.assertNotIn("machine", output.getvalue())
        return passed, output.getvalue()

    @patch("clips.capture.check_route", side_effect=subprocess.TimeoutExpired("powershell", 1))
    @patch("clips.capture.socket.create_connection")
    @patch("clips.capture.capture_obs.running", return_value=True)
    def test_non_lan_route_stops_all_share_probes(self, _obs, tcp, _route):
        with patch("clips.capture.os.scandir") as visit:
            ok, report = self.check()
            self.assertFalse(ok)
            self.assertIn("网卡", report)
            visit.assert_not_called()
            tcp.assert_not_called()

    @patch("clips.capture.check_route")
    @patch("clips.capture.socket.create_connection")
    @patch("clips.capture.capture_obs.running", return_value=True)
    def test_distinguishes_port_failure_and_share_access(self, _obs, tcp, _route):
        with patch("clips.capture.os.scandir") as visit:
            tcp.side_effect = OSError()
            ok, report = self.check()
            self.assertFalse(ok)
            self.assertIn("445", report)
            visit.assert_not_called()
            tcp.side_effect = None
            visit.side_effect = PermissionError()
            ok, report = self.check()
            self.assertFalse(ok)
            self.assertIn("权限", report)
            visit.side_effect = None
            self.assertTrue(self.check()[0])
            _obs.return_value = False
            ok, report = self.check()
            self.assertFalse(ok)
            self.assertIn("未启动", report)


class ShareTarget(unittest.TestCase):
    @patch("clips.capture.check_route")
    @patch("clips.capture.socket.getaddrinfo")
    def test_name_must_resolve_only_to_lan_target(self, lookup, route):
        cfg = {"host": "target"}
        capture.check_target(cfg)
        lookup.assert_not_called()
        cfg["smb_name"] = "storage.local"
        lookup.return_value = [(None, None, None, None, ("target", 445))]
        capture.check_target(cfg)
        route.assert_called_with("target")
        lookup.return_value.append((None, None, None, None, ("other", 445)))
        with self.assertRaises(OSError):
            capture.check_target(cfg)
        for name in ("../bad.local", "public.example", "bad.local/share", None):
            with self.assertRaises(ValueError):
                capture.smb_server({"smb_name": name})
