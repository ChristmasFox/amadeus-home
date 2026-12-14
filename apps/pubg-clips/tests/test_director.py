import json
import unittest

from clips.director import plan, validate


A, B, C = [digit * 64 for digit in 'abc']


def material(digest=A, **fields):
    return {"device_id": "local", "capture_id": digest[0], "sha256": digest,
            "path": "/private/recording.mkv", "duration": 60.0,
            "tracks": {"mix": 0, "game": 1, "mic": 2, "chat": 3}, "speech": [],
            "requested_at": "2026-03-01T12:01:00Z", "timing_trusted": True,
            "clock_offset_ms": 0, "clock_uncertainty_ms": 15, **fields}


def pick(digest=A, start=0, end=450, **options):
    return {"sha256": digest, "in_frame": start, "out_frame": end, **options}


class ManualTests(unittest.TestCase):
    def test_edits_work_with_no_match_or_trusted_time(self):
        sources = [material(requested_at=None), material(B, timing_trusted=False)]
        lock = {"shots": [pick(B, 100, 200, role="hook"), pick(A, 321, 700, accent_frame=326)]}
        edit = plan(sources, overrides=lock)
        self.assertEqual([s["sha256"] for s in edit["shots"]], [B, A])
        self.assertEqual([s["at_frame"] for s in edit["shots"]], [0, 100])
        self.assertEqual(edit["frames"], 479)
        self.assertEqual(edit["shots"][1]["accent_frame"], 105)
        self.assertEqual(edit["shots"][1]["evidence"], [])
        self.assertNotIn("/private", json.dumps(edit))
        validate(json.loads(json.dumps(edit)), sources)
        self.assertEqual(plan([material(C), *sources], overrides=lock), edit)
        self.assertNotEqual(edit["revision"], plan(sources, overrides={"shots": lock["shots"][::-1]})["revision"])

    def test_rejects_unsafe_or_stale_edit_instructions(self):
        for changes in ({"shots": []}, {"shots": [pick(B)]}, {"shots": [pick(end=3601)]},
                        {"shots": [pick(start=-1)]}, {"shots": [pick(start=10, end=10)]},
                        {"shots": [pick(start=False)]}, {"shots": [pick(end=2.5)]},
                        {"shots": [pick(role="glitch")]}, {"shots": [pick(accent_frame=450)]},
                        {"shots": [pick(filter="custom")]}, {"exec": "run"},
                        {"shots": [pick(), pick(start=449, end=451)]},
                        {"shots": [pick()], "exclude": [A]}):
            with self.subTest(changes=changes), self.assertRaises(ValueError):
                plan([material()], overrides=changes)

    def test_adjacent_intervals_are_disjoint_and_capped_at_four_minutes(self):
        sources = [material(duration=241)]
        cuts = [pick(start=30, end=14400), pick(end=30)]
        self.assertEqual(plan(sources, overrides={"shots": cuts})["frames"], 14400)
        with self.assertRaises(ValueError):
            plan(sources, overrides={"shots": cuts + [pick(start=14400, end=14401)]})

    def test_revalidates_stored_timeline_before_render(self):
        edit = plan([material()], overrides={"shots": [pick()]})
        for delta in ({"at_frame": 1}, {"evidence": ["fake"]}, {"path": "external"}, {"out_frame": 440}):
            with self.subTest(delta=delta), self.assertRaises(ValueError):
                validate(dict(edit, shots=[edit["shots"][0] | delta]), [material()])
        for source in (material(duration=1), material(B), material(capture_id="new")):
            with self.assertRaises(ValueError):
                validate(edit, [source])

    def test_undefined_beat_grids_fail(self):
        for kwargs in ({"bpm": 0}, {"bpm": float("nan")}, {"beat_offset": float("inf")}):
            with self.assertRaises(ValueError):
                plan([material()], overrides={"shots": [pick()]}, **kwargs)
