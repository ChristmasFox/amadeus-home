import json
import os
import tempfile
import unittest
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from unittest.mock import patch

from clips.notify import flush, record


class NotificationTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.state = Path(temp.name) / "state"
        self.outbox = Path(temp.name) / "outbox"
        self.event = {"key": "pubg-sync:private", "kind": "upload_ok", "duration": 8.125}

    def test_owner_script_queues_only_safe_facts_once(self):
        self.assertTrue(record(self.state, self.event))
        self.assertFalse(record(self.state, self.event))
        self.assertFalse(self.outbox.exists())
        with ThreadPoolExecutor(max_workers=2) as pool:
            results = list(pool.map(lambda _: flush(self.state, outbox=self.outbox), range(2)))
        self.assertEqual(sorted(r["queued"] for r in results), [0, 1])
        path, = self.outbox.glob("*.pending.json")
        event = json.loads(path.read_text())
        self.assertEqual(event["type"], "owner_notification")
        self.assertEqual(event["source"], "media")
        self.assertTrue(event["eventKey"].startswith("pubg-clips:"))
        self.assertNotIn("private", path.read_text())
        self.assertTrue(any(f["value"] == 8.125 for f in event["facts"]))
        self.assertFalse(record(self.state, self.event))

    def test_adapter_returns_zero_on_error_retry_in_order(self):
        record(self.state, {"kind": "upload_failed", "key": "error", "reason": "/secret/path"})
        record(self.state, self.event)
        self.outbox.touch()
        self.assertEqual(flush(self.state, outbox=self.outbox),
                         {"queued": 0, "failed": 1, "pending": 2})
        self.outbox.unlink()
        self.assertEqual(flush(self.state, outbox=self.outbox),
                         {"queued": 2, "failed": 0, "pending": 0})
        self.assertNotIn("secret", "".join(p.read_text() for p in self.outbox.iterdir()))

    def test_existing_marker_covers_crash_after_enqueue(self):
        for suffix in ("gateway-owned.pending", "sent"):
            with self.subTest(suffix=suffix):
                event = dict(self.event, key=suffix)
                record(self.state, event)
                flush(self.state, outbox=self.outbox)
                path, = self.outbox.glob("*.pending.json")
                marker = path.with_name(path.name.replace("pending", suffix))
                path.rename(marker)
                restored = self.state / suffix
                record(restored, event)
                self.assertEqual(flush(restored, outbox=self.outbox)["pending"], 0)
                self.assertEqual(list(self.outbox.iterdir()), [marker])
                marker.unlink()

    def test_wrong_marker_is_not_an_ack(self):
        record(self.state, self.event)
        flush(self.state, outbox=self.outbox)
        path, = self.outbox.glob("*.pending.json")
        path.write_text('{"eventKey":"wrong"}')
        restored = self.state / "restore"
        record(restored, self.event)
        self.assertEqual(flush(restored, outbox=self.outbox)["pending"], 1)

    def test_reject_unsafe_destinations_and_offline_remote(self):
        record(self.state, self.event)
        for path, machine in ((Path("outbox"), None), (Path("/"), None),
                              (self.outbox, "--options"), (self.outbox, "fixture")):
            with self.assertRaises(ValueError):
                flush(self.state, outbox=path, machine=machine)
        with patch.dict(os.environ, PATH=""):
            result = flush(self.state, outbox=self.outbox / "notifications", machine="fixture")
        self.assertEqual(result["pending"], 1)
        self.assertFalse(self.outbox.exists())

    def test_lifecycle_messages(self):
        for kind in ("day_waiting", "day_ready", "day_corrected", "day_empty", "edit_started",
                     "edit_skipped", "edit_ready", "edit_failed", "voice_started", "voice_ready", "voice_failed"):
            event = {"kind": kind, "key": kind, "day": "2026-01-30"}
            if kind == "day_empty":
                event.update(expected=0, verified=0)
            elif kind.startswith("day_"):
                event.update(expected=3, verified=2 if kind == "day_waiting" else 3)
            elif kind == "edit_skipped":
                event.update(reason="no_footage")
            record(self.state, event)
        self.assertEqual(flush(self.state, outbox=self.outbox)["queued"], 11)
        events = [json.loads(p.read_text()) for p in self.outbox.glob("*.pending.json")]
        self.assertEqual(sum(e["source"] == "pubg-sync" for e in events), 4)
        self.assertTrue(all("2026-01-30" in json.dumps(e) for e in events))
        self.assertEqual(len({e["headline"] for e in events}), 11)
        self.assertTrue(any("尚未收到录像" in e["summary"] for e in events))

    def test_reject_forgery_before_recording(self):
        day = {"kind": "day_ready", "key": "x", "day": "2026-01-30", "expected": 3, "verified": 3}
        for event in (dict(self.event, source="codex"), dict(self.event, kind="unknown"),
                      dict(self.event, duration=-1), dict(self.event, duration=float("nan")),
                      dict(day, day="2026-02-29"), dict(day, verified=2), dict(day, verified=True),
                      dict(day, count=-1), dict(day, key=""), dict(day, kind="day_empty"),
                      dict(day, expected=0, verified=0)):
            with self.assertRaises(ValueError):
                record(self.state, event)
        self.assertEqual(flush(self.state, outbox=self.outbox)["pending"], 0)
