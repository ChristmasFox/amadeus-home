import json
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

from clips import director, vision
from test_director import event, material, ready


class VisionTests(unittest.TestCase):
    def setUp(self):
        root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.home = SimpleNamespace(state=root, player_id="private-id", vision_machine="fixture")
        self.frames = self.enterContext(patch.object(vision, "_frames", side_effect=lambda *a: [b"jpg"] * a[-1]))
        self.ask = self.enterContext(patch.object(vision, "_ask"))
        self.report = ready(event("a", 15, "knock", "squad", after_death=True), event("b", 17, "kill", "squad", after_death=True))
        self.ask.return_value = dict(keep=[0, 1], score=90, confidence=80, peak=5)

    def run_edit(self, generate=True):
        reviewed = vision.apply(self.home, self.report, [material()], generate=generate)
        return director.plan(reviewed, self.report, hype=True)

    def test_grouped_and_cached_for_delivery(self):
        self.assertFalse(self.run_edit(False)["shots"])
        self.ask.side_effect = [dict(keep=[], score=40, confidence=65, peak=2), self.ask.return_value]
        edit = self.run_edit()
        self.assertEqual(edit["shots"][0]["evidence"], ["a", "b"])
        self.assertIsNotNone(edit["shots"][0]["accent_frame"])
        self.assertEqual(edit, self.run_edit(False))
        self.assertEqual(edit, self.run_edit())
        self.assertEqual([call.args[-1] for call in self.frames.call_args_list], [5, 10])
        self.assertNotIn("private", json.dumps(self.ask.call_args.args))

    def test_reject_unrelated_without_second_pass(self):
        self.ask.return_value = dict(keep=[], score=10, confidence=97, peak=0)
        self.assertFalse(self.run_edit()["shots"])
        self.ask.assert_called_once()

    def test_timeout_stays_personal_across_rechecks(self):
        self.report["matches"][0]["events"].append(event("self", 37))
        self.ask.side_effect = TimeoutError()
        self.assertEqual(self.run_edit(), director.plan([material()], self.report, hype=True))
        self.run_edit()
        self.ask.assert_called_once()

    def test_offscreen_conversion_requires_retained_knock(self):
        self.report = ready(event("k", 10), event("s", 37, "kill", knock_id="k"))
        self.ask.return_value = dict(keep=[], score=0, confidence=99, peak=0)
        edit = self.run_edit()
        self.assertEqual(edit["shots"][0]["evidence"], ["k"])
        self.assertEqual(director.coverage(edit, self.report)["kills_represented"], 1)
        self.report = ready(event("s", 37, "kill", knock_id="k"))
        self.assertEqual(self.run_edit()["shots"][0]["evidence"], ["s"])

    def test_wrong_player_untrusted_and_unready_never_upload(self):
        for m in [material(player_id="other"), material(timing_trusted=False)]:
            self.assertEqual(vision.apply(self.home, self.report, [m], generate=True), [m])
        self.report["status"] = "waiting"
        self.run_edit()
        self.ask.assert_not_called()

    def test_no_frames_or_team_evidence_while_alive_or_downed(self):
        self.report = ready(event("down", 8, "down"), event("k", 10, "kill", "squad"))
        self.assertFalse(self.run_edit()["shots"])
        self.frames.assert_not_called()
        self.ask.assert_not_called()
        stale = dict(material(), review={"k": (90, 600)})
        self.assertFalse(director.plan([stale], self.report, hype=True)["shots"])

    def test_invalid_indices_fail_closed_for_team(self):
        self.ask.return_value = dict(keep=[-1], confidence=100, score=99, peak=0)
        self.assertFalse(self.run_edit()["shots"])
