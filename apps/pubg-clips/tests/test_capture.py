import ipaddress
import json
import socket
import tempfile
import time
import unittest
from pathlib import Path

from clips import capture, capture_obs
from clips.capture_queue import Queue


class FakeObs:
    def __init__(self, path, *, dropped=False, success=True):
        self.path, self.dropped, self.success = path, dropped, success
        self.sent = []
        self.messages = [{"op": 0, "d": {"authentication": {"salt": "", "challenge": ""}}}]

    def send(self, raw):
        msg = json.loads(raw)
        self.sent.append(msg)
        if msg["op"] == 1:
            self.messages.append({"op": 2})
        else:
            self.path.write_bytes(b"closed")
            if not self.dropped:
                self.messages.append({"op": 5, "d": {
                    "eventType": "ReplayBufferSaved", "eventData": {"savedReplayPath": str(self.path)}
                }})
            self.messages.append({"op": 7, "d": {
                "requestId": msg["d"]["requestId"], "requestStatus": {"result": self.success}
            }})
        return len(raw)

    def recv(self):
        if not self.messages:
            raise TimeoutError
        return json.dumps(self.messages.pop(0))


class CaptureTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.folder = self.root / "obs"
        self.folder.mkdir()
        self.path = self.folder / "一局.mkv"
        self.start()

    def start(self):
        self.queue = Queue(self.root / "local", self.folder, "pc", {"mix": 0})
        self.addCleanup(self.queue.close)

    def test_closed_recording_with_distinct_creation_and_write_times(self):
        def save():
            with self.path.open("wb") as recording:
                recording.write(b"first frame")
                recording.flush()
                time.sleep(0.05)
                recording.write(b"last frame")
            return self.path

        self.assertTrue(self.queue.save(self.queue.press(), save))
        self.queue.scan()
        self.assertEqual(self.queue.status(), "upload")

    def test_obs_event_and_positive_response_both_required(self):
        ws = FakeObs(self.path)
        key = self.queue.press()
        self.assertEqual(self.queue.status(), "saving")
        self.assertTrue(self.queue.save(key, lambda: capture_obs.save_replay(ws, "")))
        self.assertEqual([m["op"] for m in ws.sent], [1, 6])
        self.assertEqual(ws.sent[0]["d"]["eventSubscriptions"], 64)
        self.assertEqual(ws.sent[1]["d"]["requestType"], "SaveReplayBuffer")
        row, = self.queue.outstanding()
        self.assertEqual(row["key"], key)
        self.assertIsNotNone(row["requested"])
        self.assertEqual(row["status"], "upload")

    def test_dropped_event_still_uploads_but_never_pairs(self):
        ws = FakeObs(self.path, dropped=True)
        with self.assertRaises(TimeoutError):
            self.queue.save(self.queue.press(), lambda: capture_obs.save_replay(ws, ""))
        self.queue.scan()
        self.queue.scan()
        intent, independent = self.queue.outstanding()
        self.assertEqual(intent["status"], "review")
        self.assertIsNone(independent["requested"])
        self.assertEqual(self.queue.status(), "review")

    def test_failed_save_even_if_event_arrives(self):
        with self.assertRaises(ValueError):
            capture_obs.save_replay(FakeObs(self.path, success=False), "")

    def test_double_tap_does_not_request_twice(self):
        first, second = self.queue.press(), self.queue.press()
        self.assertFalse(self.queue.save(second, lambda: self.fail("duplicate OBS request")))
        self.assertTrue(self.queue.save(first, lambda: capture_obs.save_replay(FakeObs(self.path), "")))
        self.assertEqual(self.queue.status(), "review")

    def test_other_file_breaks_pairing(self):
        def simultaneous():
            (self.folder / "another.mkv").write_bytes(b"other")
            return capture_obs.save_replay(FakeObs(self.path), "")

        self.assertFalse(self.queue.save(self.queue.press(), simultaneous))
        self.queue.scan()
        self.queue.scan()
        self.assertEqual([r["status"] for r in self.queue.outstanding()], ["review", "upload", "upload"])

    def test_restart_preserves_pending_and_adds_three_missed_replays_once(self):
        key = self.queue.press()
        self.assertTrue(self.queue.save(key, lambda: capture_obs.save_replay(FakeObs(self.path), "")))
        self.queue.close()
        for i in range(3):
            (self.folder / f"missed-{i}.mkv").write_bytes(b"replay")
        self.start()
        for _ in range(3):
            self.queue.scan()
        first, *recovered = self.queue.outstanding()
        self.assertEqual(first["key"], key)
        self.assertEqual(len(recovered), 3)
        self.assertTrue(all(row["status"] == "upload" and row["requested"] is None for row in recovered))

    def test_restart_never_assumes_orphan_intent_succeeded(self):
        key = self.queue.press()
        self.queue.close()
        self.start()
        self.assertEqual(self.queue.status(), "review")
        self.queue.resolve(key)
        self.assertEqual(self.queue.outstanding()[0]["status"], "cancel")

    def test_scan_tracks_mutation_and_fails_closed_when_missing(self):
        self.path.write_bytes(b"first")
        self.queue.scan()
        self.assertEqual(self.queue.status(), "scanning")
        self.path.write_bytes(b"still writing")
        self.queue.scan()
        self.assertFalse(self.queue.outstanding())
        self.queue.scan()
        self.assertEqual(len(self.queue.outstanding()), 1)
        self.path.write_bytes(b"another")
        self.queue.scan()
        self.queue.scan()
        self.assertEqual(len(self.queue.outstanding()), 2)
        self.folder.rename(self.root / "gone")
        with self.assertRaises(OSError):
            self.queue.scan()
        self.assertEqual(self.queue.status(), "scanning")

    def test_unc_and_route_rejections(self):
        host = str(ipaddress.IPv4Address(bytes([10, 1, 2, 3])))
        config = {"host": host, "port": 4455, "drop": "upload", "replies": "read", "tracks": {}}
        capture.validate(config)
        path = capture.share(host, "upload")
        self.assertTrue(path.is_absolute())
        self.assertEqual(path.drive.split(chr(92))[-2:], [host, "upload"])
        for bad in [{"host": "untrusted"}, {"drop": ".."}, {"drop": "READ"},
                    {"host": str(ipaddress.IPv4Address(socket.INADDR_LOOPBACK))},
                    {"tracks": {"mix": 0, "game": 0}}]:
            with self.assertRaises(ValueError):
                capture.validate(config | bad)
