import json
import tempfile
import unittest
from pathlib import Path

from clips import notify
from clips.caption import caption


class QuietTests(unittest.TestCase):
    def test_only_failures_leave_local_queue(self):
        with tempfile.TemporaryDirectory() as root:
            state, out = Path(root)/"state", Path(root)/"out"
            for kind in notify._MESSAGES:
                event = dict(kind=kind, key=kind, day="2026-12-15")
                if kind == "upload_ok":
                    event.update(duration=12)
                if kind.startswith("day_"):
                    n = int(kind != "day_empty")
                    event.update(expected=n, verified=n)
                notify.record(state, event)
            result = notify.flush(state, outbox=out, failures_only=True)
            self.assertEqual(result, dict(queued=4, pending=0, failed=0))
            notices = [json.loads(p.read_text()) for p in out.glob("*.pending.json")]
            self.assertEqual({n["headline"] for n in notices},
                             {"录像入库失败", "原声精选剪辑失败", "日语解说版制作失败", "每日精选投递失败"})
            self.assertTrue(all(n["severity"] == "warning" for n in notices))
            self.assertEqual(notify.flush(state, outbox=out)["queued"], 0)

    def test_caption_only_counts_own_events_in_same_shot(self):
        events = [dict(id=str(i), actor="self" if i != 1 else "squad", kind="kill",
                       at=f"2026-12-15T10:00:0{i}Z") for i in range(4)]
        def text(*shots):
            return caption("2026-12-15", dict(shots=[dict(evidence=s) for s in shots]), [dict(events=events)])
        self.assertIn("3.0 秒", text("013"))
        self.assertNotIn("秒", text("01", "3"))
        self.assertNotIn("秒", text("00"))
        self.assertIn("12 月 15 日", text(""))
