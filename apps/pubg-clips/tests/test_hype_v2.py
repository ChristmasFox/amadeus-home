import unittest
from unittest.mock import patch

import numpy as np
from clips import director, visual
from test_director import material, event, ready, B


class HypeTests(unittest.TestCase):
    def test_overlap_death_delayed_and_return(self):
        report = ready(event("a", 6, "kill"), event("b", 32), event("dead", 34, "death"),
                       event("late", 36, "kill", knock_id="b"), event("return", 75, "kill"))
        sources = [material(), material(B, requested_at="2026-03-01T12:01:30Z")]
        edit = director.plan(sources, report, hype=True)
        self.assertEqual([k for s in edit["shots"] for k in s["evidence"]], ["a","b","late","return"])
        self.assertEqual(director.coverage(edit, report)["events"]["kill"]["included"], 3)
        self.assertEqual(edit, director.plan(sources[::-1], report, hype=True))
        spans = [(director._origin(next(x for x in sources if x["sha256"] == s["sha256"])) + s["in_frame"],
                  s["out_frame"] - s["in_frame"]) for s in edit["shots"]]
        for (a, length), (b, _) in zip(spans, spans[1:]):
            self.assertLessEqual(a + length, b)

    def test_dense_day_compresses_before_dropping(self):
        for count in (1, 8, 20, 50):
            report = ready(*(event(str(n), 4 + n * 5, "kill") for n in range(count)))
            src = material(duration=260, requested_at="2026-03-01T12:04:20Z")
            edit = director.plan([src], report, hype=True)
            audit = director.coverage(edit, report)["events"]["kill"]
            self.assertEqual(audit["included"] + audit["time_budget"], count)
            if count <= 20:
                self.assertEqual(audit["included"], count)
            self.assertLessEqual(edit["frames"], 120 * 60)
            if count == 1:
                self.assertLess(edit["frames"], 15 * 60)

    def test_long_wait_removed_and_win_held(self):
        report = ready(event("a", 5), event("b", 35, "kill", knock_id="a"),
                       event("c", 39, "win", actor="squad"))
        edit = director.plan([material()], report, hype=True)
        self.assertEqual(len(edit["shots"]), 2)
        self.assertLess(edit["frames"], 30 * 60)
        self.assertGreaterEqual(edit["frames"] - edit["shots"][-1]["event_frames"][-1], 240)

    def test_visual_clock_requires_distinct_sequence(self):
        frames = np.random.default_rng(2).uniform(0, 255, (40, 100))
        self.assertEqual(visual._align(frames[11:31], frames), 200)
        self.assertIsNone(visual._align(frames[:20], np.tile(frames[:20], (2,1))))
        self.assertIsNone(visual._align(np.zeros((20,100)), frames))
        with patch("clips.visual._strip", side_effect=[frames[11:31], frames]):
            bad = material(B, timing_trusted=False, clock_offset_ms=None)
            original, fixed = visual.recover_clocks([material(), bad])
            self.assertTrue(fixed["visual_alignment"])
            self.assertEqual(fixed["clock_offset_ms"], 200)
            self.assertFalse(bad["timing_trusted"])
