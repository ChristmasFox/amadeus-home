import fcntl
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from test_render import recording

from clips import director, jobs, mobile, render, source
from clips.home import Home


class MobileCopy(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        root = Path(folder.name)
        self.home = Home(*(root / d for d in ("state", "inbox", "library", "exports", "archive")),
                         None, "pilot")
        self.home.state.mkdir()
        self.home.exports.mkdir()
        self.day = "2026-04-09"
        self.src = recording(root)
        self.edit = director.plan([self.src], overrides={"shots": [
            {"sha256": self.src["sha256"], "in_frame": 2, "out_frame": 112}
        ]})

    def publish(self):
        return jobs.publish(self.home.state, self.home.exports, self.day, self.edit,
                            mix={"version": 1}, current=lambda: True,
                            render=lambda path: render.render(self.edit, [self.src], path))

    def test_movie_copy_shares_fps_audio_and_requires_selected_version(self):
        with self.assertRaisesRegex(ValueError, "stale_approval"):
            mobile.prepare(self.home, self.day, "0" * 64)
        version = self.publish()
        before = source.digest(Path(version["path"]))
        with self.assertRaisesRegex(ValueError, "stale_approval"):
            mobile.prepare(self.home, self.day, version["id"], kind="voice")
        with (self.home.state / "render.lock").open("a") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            self.assertEqual(mobile.prepare(self.home, self.day, version["id"])["status"], "busy")
        result = mobile.prepare(self.home, self.day, version["id"])
        self.assertEqual(result["status"], "prepared")
        self.assertLess(result["bytes"], 15 << 20)
        self.assertEqual(result["frames"], 110)
        self.assertEqual(result["sha256"], source.digest(Path(result["path"])))
        self.assertEqual(before, source.digest(Path(version["path"])))
        with patch.object(mobile, "_encode", side_effect=AssertionError):
            self.assertEqual(mobile.prepare(self.home, self.day, version["id"])["status"], "reused")
        Path(result["path"]).write_bytes(b"damage")
        with self.assertRaisesRegex(ValueError, "changed_mobile"):
            mobile.prepare(self.home, self.day, version["id"])

    def test_never_truncate_or_take_arbitrary_input(self):
        with self.assertRaisesRegex(ValueError, "budget_too_small"):
            mobile.bitrate(240 * 60, 15)
        self.assertEqual(mobile.bitrate(1800, 15), 3490)
        for budget in (0, 512, True):
            with self.assertRaises(ValueError):
                mobile.bitrate(1800, budget)
        with self.assertRaises(ValueError):
            mobile.prepare(self.home, self.day, "a" * 64, kind="draft")
