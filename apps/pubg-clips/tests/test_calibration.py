import json
import tempfile
import time
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

from clips import capture_queue as queue, director, ingest_wire, notify, vision


class Calibration(unittest.TestCase):
    def test_smb_probe_queries_closed_file_and_cleans_up_on_failure(self):
        with tempfile.TemporaryDirectory() as tmp:
            drop = Path(tmp)
            with patch("os.fstat", side_effect=OSError(50, "unsupported")):
                queue._sample(drop)
            self.assertEqual(list(drop.iterdir()), [])
            with patch.object(Path, "stat", side_effect=OSError(59, "network")):
                with self.assertRaises(OSError):
                    queue._sample(drop)
            self.assertEqual(list(drop.iterdir()), [])

    def test_fastest_consistent_samples_only(self):
        burst = [(.004, 62), (.012, 65), (.008, 66), (1., 1024)]
        self.assertEqual(queue._best(burst), (62, 51))
        self.assertIsNone(queue._best(burst[1:]))
        self.assertIsNone(queue._best(burst[:2] + [(.005, 300)]))
        self.assertIsNone(queue._best([(.01, 3100)] * 5))

    def test_age_step_conflicts_and_backlog(self):
        sample = time.monotonic(), time.time(), 62, 51
        now = ingest_wire.utc()
        old = dict(clock_offset_ms=2200, clock_uncertainty_ms=100)
        self.assertEqual(queue._calibrated(sample, now, {})["clock_offset_ms"], 62)
        self.assertEqual(queue._calibrated(sample, now, old), old)
        self.assertFalse(queue._calibrated(sample, "2020-01-01T00:00:00Z", {}))
        for dt, dw in [(160, 160), (0, 1)]:
            stale = sample[0]-dt, sample[1]-dw, 62, 51
            self.assertFalse(queue._calibrated(stale, now, {}))

    def test_warning_is_private_deduplicated_and_requires_footage(self):
        with tempfile.TemporaryDirectory() as tmp:
            event = dict(kind="edit_skipped", day="2026-12-28", key="once", reason="no_trusted_shots")
            self.assertEqual(notify.record_many(Path(tmp), [event, event]), 1)
            self.assertIn("warning", json.loads(notify._presentation(event)[1]))
            event["reason"] = "no_footage"
            self.assertIn("info", json.loads(notify._presentation(event)[1]))

    def test_two_isolated_notices_agree_and_replay_offline(self):
        date = "2026-12-28"
        events = [dict(at=f"{date}T10:00:{s}Z", actor="self", kind="knock") for s in (10, 35)]
        report = dict(status="ready", day=date, matches=[dict(start=date+"T10:00:00Z", events=events)])
        item = dict(duration=60, requested_at=date+"T10:01:00Z", timing_trusted=False,
                    sha256="abc", clock_offset_ms=2198, clock_uncertainty_ms=1633)
        for result in ([3000,3000], [None,2000], [1000,3000], [3500,3500], [TimeoutError()]):
            with tempfile.TemporaryDirectory() as tmp, patch.object(vision, "_hud_offset", side_effect=result):
                home = SimpleNamespace(state=Path(tmp), player_id="me", vision_machine="local")
                out, = vision.align_hud(home, report, [item], generate=True)
                self.assertEqual([out], vision.align_hud(home, report, [item]))
                self.assertIsNone(director._origin(out))
                self.assertEqual(director._origin(out, wide=True) is not None, result == [3000,3000])
                self.assertFalse(out["timing_trusted"])
