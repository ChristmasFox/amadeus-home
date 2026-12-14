import json
import sqlite3
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from clips import jobs, notify

DAY = "2026-04-09"
EDIT = {
    "revision": "e" * 64, "frames": 60, "fps": 60, "version": 1, "bpm": 144, "beat_offset": 0,
    "template": "single", "shots": [
        {"sha256": "a" * 64, "at_frame": 0, "in_frame": 30, "out_frame": 90,
         "role": "hook", "accent_frame": None, "evidence": ["event"], "event_frames": [45]},
    ], "rejected": [],
}
MIX = {"music": "local-1", "gain_db": -7}
CLIP = b"synthetic test data"


def write_clip(path):
    path.write_bytes(CLIP)
    path.with_suffix(".srt").write_text("caption")
    return {"duration": 1.0}


class JobsTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.state = self.root / "state"
        self.exports = self.root / "exports"
        self.state.mkdir(mode=0o700)
        self.exports.mkdir(mode=0o700)
        self.events = []
        recorder = patch.object(notify, "record", side_effect=lambda state, event: self.events.append(event))
        recorder.start()
        self.addCleanup(recorder.stop)

    def submit(self, *, day=DAY, edit=EDIT, mix=MIX, render=write_clip, current=lambda: True, **kwargs):
        return jobs.publish(self.state, self.exports, day, edit, mix=mix, render=render, current=current,
                            **kwargs)

    def active(self, **kwargs):
        return jobs.latest(self.exports, DAY, **kwargs)

    def messages(self):
        return [event["kind"] for event in self.events]

    def test_only_material_changes_trigger_rerender(self):
        self.assertIsNone(self.active())
        original = self.submit()
        self.assertEqual(original["status"], "published")
        self.assertEqual(self.active()["metrics"]["duration"], 1)
        self.assertEqual(self.active()["path"], original["path"])
        self.assertEqual(Path(original["path"]).with_suffix(".srt").read_text(), "caption")
        additions = dict(EDIT, revision="f" * 64, rejected=["irrelevant"])
        repeated = self.submit(edit=additions, mix=dict(reversed(MIX.items())), render=None)
        self.assertEqual(repeated["status"], "reused")
        self.assertEqual(self.messages(), ["edit_started", "edit_ready"])
        self.assertEqual(repeated["id"], original["id"])
        edited = dict(EDIT, shots=[dict(EDIT["shots"][0], accent_frame=42)])
        recut = self.submit(edit=edited)
        rebalance = self.submit(edit=edited, mix=dict(MIX, gain_db=-3))
        self.assertEqual(len({original["id"], recut["id"], rebalance["id"]}), 3)
        self.assertEqual(self.active()["id"], rebalance["id"])
        self.assertEqual(Path(original["path"]).read_bytes(), CLIP)
        self.assertEqual(jobs.version(self.exports, DAY, recut["id"])["edit"], edited)
        jobs.rollback(self.state, self.exports, DAY, original["id"])
        self.assertEqual(self.active()["id"], original["id"])

    def test_voice_attached_to_locked_original_and_silent_draft(self):
        draft = self.submit(kind="draft")
        self.assertEqual(self.messages(), [])
        self.assertIsNone(self.active())
        original = self.submit()
        self.assertNotEqual(original["id"], draft["id"])
        voice = self.submit(kind="voice", parent=original["id"])
        self.assertEqual(self.active(kind="voice")["parent"], original["id"])
        self.assertEqual(self.active()["id"], original["id"])
        self.assertEqual(self.messages(), ["edit_started", "edit_ready", "voice_started", "voice_ready"])
        changed = dict(EDIT, shots=[dict(EDIT["shots"][0], out_frame=100)])
        with self.assertRaises(ValueError):
            self.submit(kind="voice", parent=original["id"], edit=changed)
        self.submit(mix={"music": "second"})
        self.assertIsNone(self.active(kind="voice"))
        self.assertEqual(jobs.version(self.exports, DAY, voice["id"], kind="voice")["parent"], original["id"])
        self.assertEqual(self.submit(kind="voice", parent=original["id"])["status"], "superseded")
        with self.assertRaises(ValueError):
            jobs.rollback(self.state, self.exports, DAY, voice["id"], kind="voice")
        jobs.rollback(self.state, self.exports, DAY, original["id"])
        self.assertEqual(self.active(kind="voice")["id"], voice["id"])

    def test_failure_preserves_current_and_retries_with_unique_keys(self):
        def fail(path):
            path.write_bytes(b"partial")
            raise RuntimeError("private data")

        before = self.submit()
        for _ in range(2):
            result = self.submit(render=fail, mix={"music": "new"})
            self.assertEqual(result["status"], "failed")
            self.assertNotIn("private", json.dumps(result))
            self.assertEqual(self.active()["id"], before["id"])
            self.assertIsNone(jobs.version(self.exports, DAY, result["id"]))
        retry = self.submit(mix={"music": "new"})
        self.assertEqual(retry["status"], "published")
        self.assertEqual(retry["id"], result["id"])
        self.assertEqual(self.messages(), ["edit_started", "edit_ready", "edit_started", "edit_failed",
                                           "edit_started", "edit_failed", "edit_started", "edit_ready"])
        self.assertEqual(len({e["key"] for e in self.events}), len(self.events))
        self.assertNotIn("private", json.dumps(self.events))

    def test_new_intent_wins_and_unrelated_day_observes_busy_lock(self):
        prior = self.submit(mix={"music": "old"})

        def interleave(path):
            for day in (DAY, "2026-04-10"):
                newer = self.submit(day=day, mix={"music": "next"})
                self.assertEqual(newer["status"], "busy")
            return write_clip(path)

        self.assertEqual(self.submit(render=interleave)["status"], "superseded")
        self.assertEqual(self.active()["id"], prior["id"])
        self.assertEqual(self.messages(), ["edit_started", "edit_ready", "edit_started"])
        self.assertEqual(self.submit(mix={"music": "next"})["status"], "published")
        self.assertEqual(self.active()["mix"], {"music": "next"})

    def test_a_second_process_can_register_intent_during_render(self):
        written = []
        code = """
import sys, json
from pathlib import Path
from clips import jobs
result = jobs.publish(Path(sys.argv[1]), Path(sys.argv[2]), sys.argv[3], json.loads(sys.argv[4]),
                      mix={"music": "second"}, render=None, current=lambda: True)
print(result["status"])
"""
        def competing(path):
            written.append(subprocess.check_output([sys.executable, "-c", code, str(self.state),
                                                   str(self.exports), DAY, json.dumps(EDIT)],
                                                  cwd=Path(__file__).resolve().parents[1], timeout=10))
            return write_clip(path)

        old = self.submit(render=competing)
        self.assertEqual(written, [b"busy\n"])
        self.assertEqual(old["status"], "superseded")
        self.assertIsNone(self.active())
        self.assertEqual(self.submit(mix={"music": "second"})["status"], "published")

    def test_stale_source_before_and_during_render(self):
        self.assertEqual(self.submit(current=lambda: False)["status"], "superseded")
        self.assertEqual(self.messages(), [])
        eligible = True

        def stale(path):
            nonlocal eligible
            eligible = False
            return write_clip(path)

        late = self.submit(render=stale, current=lambda: eligible)
        self.assertEqual(late["status"], "superseded")
        with self.assertRaises(ValueError):
            jobs.rollback(self.state, self.exports, DAY, late["id"])
        self.assertIsNone(self.active())
        self.assertEqual(self.messages(), ["edit_started"])

    def test_reject_unsafe_paths_and_missing_outputs(self):
        for opts in ({"day": "../2026-04-09"}, {"kind": "other"}, {"kind": "voice"},
                     {"parent": "b" * 64}, {"mix": {}}, {"edit": dict(EDIT, shots=[])}):
            with self.assertRaises(ValueError):
                self.submit(**opts)
        with self.assertRaises(ValueError):
            jobs.version(self.exports, DAY, "../../outside")
        with self.assertRaises(ValueError):
            jobs.publish(self.state, self.root, DAY, EDIT, mix=MIX, render=write_clip, current=lambda: True)
        self.assertEqual(self.submit(render=lambda path: {"duration": 1})["status"], "failed")

        def silent(path):
            write_clip(path)
            return {"duration": 0}

        self.assertEqual(self.submit(render=silent)["status"], "failed")
        self.assertIsNone(self.active())
        source = self.root / "source"
        source.write_bytes(b"private")

        def symlink(path):
            path.symlink_to(source)
            return {"duration": 1}

        self.assertEqual(self.submit(render=symlink)["status"], "failed")
        self.assertEqual(source.read_bytes(), b"private")
        self.assertIsNone(self.active())

    def test_same_size_damage_and_lost_caption_do_not_get_republished(self):
        for name in ("movie.mp4", "movie.srt"):
            with self.subTest(name=name):
                old = self.submit(mix={"music": name})
                after = self.submit(mix={"music": name + "-revised"})
                path = Path(old["path"]).with_name(name)
                if name.endswith(".mp4"):
                    path.write_bytes(b"x" * len(CLIP))
                else:
                    path.unlink()
                self.assertEqual(self.submit(mix={"music": name})["status"], "failed")
                self.assertEqual(self.active()["id"], after["id"])
                with self.assertRaises(ValueError):
                    jobs.rollback(self.state, self.exports, DAY, old["id"])

    def test_previously_published_edition_can_be_read_during_other_render(self):
        before = self.submit()

        def concurrent(path):
            cached = self.submit(render=None)
            self.assertEqual(cached["status"], "reused")
            self.assertEqual(cached["id"], before["id"])
            return write_clip(path)

        self.assertEqual(self.submit(day="2026-04-10", render=concurrent)["status"], "published")

    def test_crash_after_checked_artifact_before_switch_reuses_the_artifact(self):
        before = self.submit(mix={"music": "before"})
        code = """
import os, sys, json
from pathlib import Path
from clips import jobs
done = False
def produce(path):
    global done
    path.write_bytes(b"checked")
    done = True
    return {"duration": 1.0}
def current():
    if done:
        os._exit(21)
    return True
jobs.publish(Path(sys.argv[1]), Path(sys.argv[2]), sys.argv[3], json.loads(sys.argv[4]),
             mix=json.loads(sys.argv[5]), render=produce, current=current)
"""
        process = subprocess.run([sys.executable, "-c", code, str(self.state), str(self.exports), DAY,
                                  json.dumps(EDIT), json.dumps(MIX)], cwd=Path(__file__).resolve().parents[1],
                                 timeout=10, check=False)
        self.assertEqual(process.returncode, 21)
        self.assertEqual(self.active()["id"], before["id"])
        self.assertEqual(self.submit(render=None)["status"], "published")
        self.assertEqual(Path(self.active()["path"]).read_bytes(), b"checked")

    def test_outbox_unavailable_does_not_block_publication(self):
        with patch.object(notify, "record", side_effect=sqlite3.OperationalError):
            self.assertEqual(self.submit()["status"], "published")
        jobs.replay(self.state)
        jobs.replay(self.state)
        self.assertEqual(self.messages(), ["edit_started", "edit_ready"])

    def test_process_exit_during_render_leaves_current_recoverable(self):
        original = self.submit(mix={"music": "previous"})
        code = """
import os, sys, json
from pathlib import Path
from clips import jobs
def stop(path):
    path.write_bytes(b"unfinished")
    os._exit(19)
jobs.publish(Path(sys.argv[1]), Path(sys.argv[2]), sys.argv[3], json.loads(sys.argv[4]),
             mix=json.loads(sys.argv[5]), render=stop, current=lambda: True)
"""
        process = subprocess.run([sys.executable, "-c", code, str(self.state), str(self.exports), DAY,
                                  json.dumps(EDIT), json.dumps(MIX)], cwd=Path(__file__).resolve().parents[1],
                                 timeout=10, check=False)
        self.assertEqual(process.returncode, 19)
        self.assertEqual(self.active()["id"], original["id"])
        self.assertEqual(self.submit()["status"], "published")
        self.assertEqual(Path(self.active()["path"]).read_bytes(), CLIP)

    def test_foreground_watch_retries_with_backoff_and_deduplicates_alerts(self):
        def failing_render(_):
            raise ValueError("render_failed")

        with patch.object(jobs, "time", return_value=1000):
            self.assertEqual(self.submit(render=failing_render, automatic=True)["status"], "failed")
            self.assertEqual(self.submit(automatic=True)["status"], "cooldown")
        with patch.object(jobs, "time", return_value=1601):
            self.assertEqual(self.submit(render=failing_render, automatic=True)["status"], "failed")
        with patch.object(jobs, "time", return_value=2202):
            self.assertEqual(self.submit(automatic=True)["status"], "cooldown")
        self.assertEqual(len({event["key"] for event in self.events}), 2)
        self.assertEqual(self.submit()["status"], "published")
        self.assertEqual(self.submit(automatic=True)["status"], "reused")

    def test_selected_event_correction_cannot_reuse_stale_narration_evidence(self):
        before = self.submit()
        corrected = dict(EDIT, shots=[dict(EDIT["shots"][0], evidence=["correction"])])
        after = self.submit(edit=corrected)
        self.assertNotEqual(before["id"], after["id"])
        self.assertEqual(self.active()["edit"]["shots"][0]["evidence"], ["correction"])
