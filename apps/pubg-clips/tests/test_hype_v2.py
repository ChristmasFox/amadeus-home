import unittest
from unittest.mock import patch

import numpy as np
from clips import director, visual
from test_director import material, event, ready, B


class HypeTests(unittest.TestCase):
    def test_revives_neither_create_nor_extend_highlights(self):
        help_events = [event("help", 12, "revive", target="squad"),
                       event("saved", 26, "revive", "squad", target="self")]
        self.assertFalse(director.plan([material()], ready(*help_events), hype=True)["shots"])
        kill = event("fight", 20, "kill")
        self.assertEqual(director.plan([material()], ready(kill, *help_events), hype=True),
                         director.plan([material()], ready(kill), hype=True))

    def test_bracketed_clock_and_previous_lobby_wipe(self):
        bad = material(B, timing_trusted=False, clock_offset_ms=1650, clock_uncertainty_ms=1600)
        before = material(requested_at="2026-03-01T11:30:00Z", clock_offset_ms=-1100,
                          clock_uncertainty_ms=1500)
        after = dict(before, sha256="c"*64, requested_at="2026-03-01T12:30:00Z")
        for ref in (before, dict(after, device_id="other"), dict(after, clock_offset_ms=-1600)):
            self.assertFalse(visual.recover_clocks([bad, before, ref])[0]["timing_trusted"])
        fixed = visual.recover_clocks([bad, before, after])[0]
        self.assertEqual(fixed["clock_uncertainty_ms"], 1600)
        report = ready(event("first", 23), event("second", 28), event("third", 35),
                       *(event(str(i), 38, "kill") for i in range(4)))
        dead = dict(event("dead", 0, "death"), at="2026-03-01T11:57:00Z")
        report["matches"].append(dict(match_id="old", start="2026-03-01T11:40:00Z",
                                      end="2026-03-01T12:04:00Z", events=[dead]))
        report.update(expected=2, verified=2)
        shot, = director.plan([fixed], report, hype=True)["shots"]
        self.assertEqual(len(shot["evidence"]), 7)
        self.assertLess(shot["in_frame"], 16 * 60)
        self.assertGreater(shot["out_frame"], 40 * 60)
        report["matches"][1]["events"].append(event("back", 2, "respawn"))
        self.assertFalse(director.plan([fixed], report, hype=True)["shots"])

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
            self.assertLessEqual(edit["frames"], director.MAX_FRAMES)
            if count == 50:
                self.assertGreater(edit["frames"], 120 * 60)
            if count == 1:
                self.assertLess(edit["frames"], 15 * 60)

    def test_short_finish_without_win(self):
        report = ready(event("a", 5), event("b", 35, "kill", knock_id="a"),
                       event("c", 39, "win", actor="squad"))
        edit = director.plan([material()], report, hype=True)
        self.assertEqual(len(edit["shots"]), 2)
        self.assertLess(edit["frames"], 30 * 60)
        self.assertEqual(edit["shots"][-1]["evidence"], ["b"])
        self.assertLess(edit["frames"] - edit["shots"][-1]["event_frames"][-1], 120)
        self.assertFalse(director.plan([material()], ready(event("c", 39, "win", actor="squad")), hype=True)["shots"])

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

    def test_borderline_clock_requires_two_consistent_independent_samples(self):
        bad = material(B, timing_trusted=False, clock_offset_ms=-1445, clock_uncertainty_ms=1711)
        ref = material(requested_at="2026-03-01T12:20:00Z", clock_offset_ms=-809)
        other = dict(ref, sha256="c"*64, clock_offset_ms=-1191)
        for refs in ([ref], [ref, ref], [ref, dict(other, device_id="elsewhere")],
                     [ref, dict(other, clock_offset_ms=1000)]):
            self.assertFalse(visual.recover_clocks([bad, *refs])[0]["timing_trusted"])
        fixed = visual.recover_clocks([bad, ref, other])[0]
        self.assertTrue(fixed["corroborated_clock"])
        self.assertEqual(fixed["clock_uncertainty_ms"], 1711)
        edit = director.plan([fixed], ready(event("solo", 50)), hype=True)
        self.assertEqual(edit["shots"][0]["evidence"], ["solo"])
        self.assertFalse(bad["timing_trusted"])

    def test_off_camera_conversion_keeps_knock_and_never_invents_kill_frame(self):
        from clips.caption import brief
        report = ready(event("solo", 6), event("hit", 48), event("end", 76, "kill", knock_id="hit"))
        edit = director.plan([material()], report, hype=True)
        self.assertEqual([i for s in edit["shots"] for i in s["evidence"]], ["solo", "hit"])
        audit = director.coverage(edit, report)
        self.assertEqual(audit["events"]["kill"]["included"], 0)
        self.assertEqual(audit["kill_via_knock_only"], 1)
        self.assertEqual(audit["kills_represented"], 1)
        data = brief("2026-03-01", edit, report["matches"], None, 1, [])
        self.assertIn("28.0 秒后", str(data))
        self.assertNotIn("28.0 秒后", str(data["剪辑顺序"][0]))
        both = ready(event("hit", 12), event("end", 20, "kill", knock_id="hit"))
        full = director.plan([material()], both, hype=True)
        self.assertEqual(director.coverage(full, both)["kill_via_knock_only"], 0)
