import json
from pathlib import Path
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch
import wave

from clips import composer, director, telemetry
from test_director import event, material, ready
from test_telemetry import logs, ME, ENEMY


class ArrangementTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.home = SimpleNamespace(state=Path(tmp.name), vision_machine="host")
        self.plan = dict(root=3, mode="minor", band="rock", bpm=152, chords=list(range(7))+[0],
                         a=list(range(8))*2, b=list(range(7,-1,-1))*2, kick=[0,3,8,11], leads=[8])
        self.report = ready(event("a", 10))
        self.edit = director.plan([material()], self.report, hype=True)

    def get(self):
        return composer.arrangement(self.home, self.report, self.edit, True)

    @patch("clips.vision._ask")
    def test_locked_by_day_and_varied_on_following_day(self, ask):
        ask.return_value = self.plan
        first = self.get()
        self.edit["frames"] += 30
        self.assertEqual(first, self.get())
        ask.assert_called_once()
        self.assertNotIn("match_id", json.dumps(ask.call_args.args))
        self.assertEqual(first["lead"], {"a": 8})
        self.report["day"] = "2026-03-02"
        ask.return_value = {**self.plan, "a": list(range(3,11))*2}
        second = self.get()
        for key in ("bpm", "band", "kick", "a"):
            self.assertNotEqual(first[key], second[key])
        self.assertEqual(composer.performance(second, self.edit)["frames"], self.edit["frames"]*800)

    @patch("clips.vision._ask")
    def test_reject_bad_or_repeated_or_offline(self, ask):
        ask.return_value = {**self.plan, "a": [False]*16}
        self.assertIsNone(self.get())
        ask.side_effect = TimeoutError()
        self.assertIsNone(self.get())
        ask.side_effect = None
        ask.return_value = self.plan
        self.assertIsNotNone(self.get())
        self.report["day"] = "2026-03-02"
        self.assertIsNone(self.get())

    @patch("clips.composer.perform", side_effect=OSError())
    def test_fallback_keeps_frame_count(self, _):
        edit = dict(self.edit, bpm=156)
        path, name = composer.soundtrack(self.home.state, self.plan, edit, "overdrive-1")
        self.assertEqual(name, "overdrive-1")
        with wave.open(str(path)) as reader:
            self.assertEqual(reader.getnframes(), edit["frames"]*800)

    def test_pre_roll_from_throw_and_gunfire(self):
        rows = logs("case")
        for sec, kind in [(2, "LogPlayerUseThrowable"), (8, "LogPlayerAttack"),
                          (9, "LogPlayerAttack"), (10, "LogPlayerMakeGroggy")]:
            rows.append(dict(_T=kind, _D=f"2026-01-01T16:00:{sec:02}Z", attacker=ME, victim=ENEMY))
        point, = telemetry._normalize(rows, "case", "pilot")["events"]
        self.assertEqual((point["throw_ms"], point["attack_ms"]), (8000, 2000))
        report = ready(event("a", 30, throw_ms=8000, attack_ms=2000))
        shot, = director.plan([material(direction={"a": 3})], report, hype=True)["shots"]
        self.assertLessEqual(shot["in_frame"], 20*60)

    @patch("clips.vision._ask")
    def test_reserved_score_bypasses_generation(self, ask):
        root = self.home.state / "arrangements"
        root.mkdir()
        pin = root / (self.report["day"] + ".wav")
        with wave.open(str(pin), "wb") as track:
            track.setparams((2, 2, 24000, 0, "NONE", ""))
            track.writeframes(bytes(4*24000*10))
        spec = self.get()
        self.assertEqual(spec["band"], "encore")
        ask.assert_not_called()
        edit = dict(self.edit, frames=690)
        path, name = composer.soundtrack(root, spec, edit, "relay-1", pin)
        self.assertEqual(name, "reserved")
        with wave.open(str(path)) as reader:
            self.assertEqual(reader.getnframes(), 690*800)
