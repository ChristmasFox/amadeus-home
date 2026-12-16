import json
import tempfile
import unittest
from pathlib import Path

from clips import notify
from unittest.mock import patch
import subprocess

from clips.caption import brief, generate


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

    def test_only_selected_events_and_no_account_ids(self):
        events = [dict(id=f"secret{i}", actor="self" if i != 1 else "squad", kind="kill",
                       at=f"2026-12-15T10:00:0{i}Z") for i in range(4)]
        def cut(*shots):
            rows = [dict(evidence=[f"secret{i}" for i in s], event_frames=[60*int(i) for i in s],
                         role="rise", at_frame=0, in_frame=0, out_frame=240) for s in shots]
            return brief("2026-12-15", dict(frames=240, shots=rows), [dict(events=events)],
                         "private-file", 5, ["recent"]*6)
        data = cut("013")
        selected = data["剪辑顺序"][0]["入选事件"]
        self.assertEqual(len(selected), 3)
        self.assertEqual(selected[-1]["距上次个人淘汰秒数"], 3)
        self.assertEqual(selected[1]["当事人"], "squad")
        self.assertNotIn("距上次个人淘汰秒数", str(cut("01", "3")))
        self.assertNotIn("secret", str(data))
        self.assertNotIn("private-file", str(data))
        self.assertEqual(len(data["近期短评"]), 5)

    @patch("clips.caption.subprocess.run")
    def test_generated_or_video_only(self, run):
        def get():
            return generate({"近期短评": ["之前的评语"]}, Path(__file__), "fixture")
        for text in ["之前的评语", "NO_REPLY", "看看这个 https://example.org", "", "长"*101]:
            run.return_value.stdout = json.dumps(dict(text=text))
            self.assertEqual(get(), "")
        run.return_value.stdout = json.dumps(dict(text="新的短评内容"))
        self.assertEqual(get(), "新的短评内容")
        run.side_effect = subprocess.TimeoutExpired("mock", 1)
        self.assertEqual(get(), "")
