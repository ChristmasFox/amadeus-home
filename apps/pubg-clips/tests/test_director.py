import json
import unittest

from clips.director import cues, plan, validate, validate_cues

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


def event(uid, second, kind="knock", actor="self", **fields):
    return {"id": uid, "kind": kind, "actor": actor,
            "at": f"2026-03-01T12:{second // 60:02}:{second % 60:02}Z", **fields}


def ready(*events):
    return {"status": "ready", "day": "2026-03-01", "expected": 1, "verified": 1,
            "matches": [{"match_id": "m", "start": "2026-03-01T11:58:00Z",
                         "end": "2026-03-01T12:05:00Z", "events": list(events)}]}


class AutomaticTests(unittest.TestCase):
    def test_hype_finishes_on_the_strongest_match_and_preserves_action(self):
        report = ready(event("one", 19), event("two", 23, "kill"))
        report["matches"][0]["end"] = "2026-03-01T12:01:30Z"
        report["matches"].append(dict(match_id="next", start="2026-03-01T12:02:00Z",
                                      end="2026-03-01T12:04:00Z", events=[event("three", 155)]))
        report.update(expected=2, verified=2)
        materials = [material(), material(B, requested_at="2026-03-01T12:03:00Z")]
        normal = plan(materials, report)
        edit = plan(materials, report, hype=True)
        self.assertEqual(edit["template"], "hype-v2")
        self.assertLess(edit["frames"], normal["frames"])
        first, last = edit["shots"]
        self.assertEqual(first["evidence"], ["three"])
        self.assertEqual(last["role"], "climax")
        self.assertEqual(last["evidence"], ["one", "two"])
        self.assertEqual(last["at_frame"] % 25, 0)
        self.assertEqual(last["event_frames"][1] - last["event_frames"][0], 240)
        self.assertGreaterEqual(edit["frames"] - last["event_frames"][-1], 60)
        validate(edit, materials)
        manual = plan(materials, report, overrides={"shots": [pick()]}, hype=True)
        self.assertEqual(manual["template"], "manual")


    def test_wide_clock_requires_unique_match_and_context_without_precise_cues(self):
        data = ready(event("1", 30, "kill"))
        src = material(clock_uncertainty_ms=1601)
        edit = plan([src], data)
        shot, = edit["shots"]
        self.assertLess(shot["in_frame"], 21 * 60)
        self.assertGreater(shot["out_frame"], 36 * 60)
        self.assertIsNone(shot["accent_frame"])
        self.assertEqual(cues(edit, data, [src]), [])
        for report in (ready(event("1", 58)), ready(event("1", 2)), ready(event("1", 30, "death"))):
            self.assertFalse(plan([src], report)["shots"])
        self.assertFalse(plan([dict(src, clock_offset_ms=1400)], data)["shots"])
        other = dict(data["matches"][0], match_id="next", start="2026-03-01T12:01:01Z")
        both = dict(data, expected=2, verified=2, matches=[*data["matches"], other])
        self.assertFalse(plan([src], both)["shots"])

    def test_chooses_one_save_with_context_and_an_uninterrupted_reaction(self):
        data = ready(event("1", 31), event("2", 35, "kill"))
        early = material(B, requested_at="2026-03-01T12:00:36Z")
        full = material()
        edit = plan([early, full], data)
        self.assertEqual(edit["template"], "single")
        shot, = edit["shots"]
        self.assertEqual(shot["sha256"], A)
        self.assertEqual(shot["evidence"], ["1", "2"])
        self.assertLessEqual(shot["in_frame"], 25 * 60)
        self.assertGreaterEqual(shot["out_frame"], 39 * 60)
        self.assertEqual(shot["confidence"], "clock")
        self.assertIsNone(shot["accent_frame"])
        self.assertEqual(edit["revision"], plan([full], data)["revision"])
        self.assertEqual(edit, plan([full, early], data))
        self.assertEqual(edit["rejected"][0]["reason"], "overlap")

    def test_guesses_and_mismatching_accounts_do_not_get_an_edit(self):
        data = ready(event("1", 30))
        for changes in ({"spectator": True}, {"timing_trusted": False}, {"requested_at": None},
                        {"clock_uncertainty_ms": 2300}, {"match_id": "wrong"}, {"player_id": "wrong"},
                        {"duration": 0.3}, {"requested_at": "2026-03-01T12:01:00"}):
            with self.subTest(changes=changes):
                edit = plan([material(**changes)], data, player_id="owner")
                self.assertEqual(edit["shots"], [])
                self.assertTrue(edit["rejected"])
        for report in (None, dict(data, status="waiting"), dict(data, day="2026-03-02"),
                       ready(event("1", 30, actor="squad")), ready(event("1", 30, "win", "squad")),
                       ready(event("0", 1, "death"), event("1", 40, "revive", "squad", target="self"),
                             event("2", 51, "win", "squad"))):
            with self.subTest(report=report):
                self.assertFalse(plan([material(duration=39)], report)["shots"])
        self.assertFalse(plan([material()], data, overrides={"exclude": [A]})["shots"])

    def test_ambiguous_match_stays_out_even_with_a_hint(self):
        data = ready(event("1", 10))
        data["matches"][0]["end"] = "2026-03-01T12:00:29Z"
        data.update(expected=2, verified=2)
        data["matches"].append({"match_id": "n", "start": "2026-03-01T12:00:36Z",
                                "end": "2026-03-01T12:09:00Z", "events": [event("2", 45)]})
        edit = plan([material(match_id="m")], data)
        self.assertFalse(edit["shots"])
        self.assertEqual(edit["rejected"][0]["reason"], "ambiguous_match")

    def test_cross_midnight_belongs_to_day_of_start(self):
        data = ready(event("1", 30))
        data["matches"][0].update(start="2026-03-01T15:59:00Z", end="2026-03-01T16:09:00Z")
        data["matches"][0]["events"][0]["at"] = "2026-03-01T16:00:30Z"
        shot, = plan([material(requested_at="2026-03-02T00:01:00+08:00")], data)["shots"]
        self.assertEqual(shot["evidence"], ["1"])

    def test_speech_takes_priority_over_the_grid(self):
        speech = [[600, 1410], [1880, 2433]]
        edit = plan([material(speech=speech)], ready(event("1", 30)), beat_offset=0.1)
        shot, = edit["shots"]
        self.assertLess(shot["in_frame"], 600)
        self.assertGreater(shot["out_frame"], 2433)
        self.assertNotEqual((edit["frames"] - 6) % 25, 0)

    def test_two_anchors_calibrate_corrected_clock_and_beat_with_phase(self):
        data = ready(event("1", 25), event("2", 30, "kill"))
        anchors = [{"event_id": "1", "frame": 1485}, {"event_id": "2", "frame": 1785}]
        source = material(clock_offset_ms=500)
        edit = plan([source], data, overrides={"anchors": {A: anchors}}, beat_offset=0.1)
        shot, = edit["shots"]
        self.assertEqual(shot["confidence"], "anchored")
        self.assertEqual(shot["source_offset_frames"], 15)
        self.assertEqual(shot["accent_frame"] + shot["in_frame"], 1785)
        self.assertEqual((shot["accent_frame"] - 6) % 25, 0)
        self.assertEqual((edit["frames"] - 6) % 25, 0)
        one, = plan([source], data, overrides={"anchors": {A: anchors[:1]}})["shots"]
        self.assertIsNone(one["accent_frame"])
        anchors[0]["frame"] -= 40
        self.assertFalse(plan([source], data, overrides={"anchors": {A: anchors}})["shots"])
        with self.assertRaises(ValueError):
            plan([source], data, overrides={"anchors": {A: [dict(anchors[0], event_id="missing")]}})

    def test_callback_splits_opening_without_reusing_any_frames(self):
        data = ready(event("a", 23, "down"), event("b", 28, "death"),
                     event("c", 85, "down"), event("d", 92, "revive", "squad", target="self"))
        first = data["matches"][0]
        data["matches"] = [dict(first, events=first["events"][:2], end="2026-03-01T12:00:54Z"),
                           dict(first, match_id="n", events=first["events"][2:], start="2026-03-01T12:01:03Z")]
        data.update(expected=2, verified=2)
        sources = [material(requested_at="2026-03-01T12:00:52Z"), material(B, duration=51,
                   requested_at="2026-03-01T12:02:00Z")]
        edit = plan(sources, data)
        self.assertEqual(edit["template"], "callback")
        hook, setup, payoff = edit["shots"]
        self.assertEqual([s["role"] for s in edit["shots"]], ["hook", "setup", "payoff"])
        self.assertEqual(hook["sha256"], payoff["sha256"])
        self.assertEqual(hook["out_frame"], payoff["in_frame"])
        self.assertEqual(setup["evidence"], ["a", "b"])
        self.assertEqual(payoff["evidence"], ["c", "d"])
        self.assertEqual([s["at_frame"] % 25 for s in edit["shots"]], [0, 0, 0])
        validate(edit, sources)
        shifted = plan(sources, data, beat_offset=0.1)
        self.assertEqual([s["at_frame"] % 25 for s in shifted["shots"]], [0, 6, 6])
        sources[-1]["speech"] = [[600, 800]]
        self.assertEqual(plan(sources, data)["template"], "build")

    def test_manual_outro_is_explicit_and_does_not_invent_dialogue(self):
        sources = [material(), material(B, timing_trusted=False)]
        edit = plan(sources, ready(event("1", 26)), overrides={"outro": pick(B, 490, 620)})
        self.assertEqual(edit["shots"][-1]["role"], "outro")
        self.assertEqual(edit["shots"][-1]["evidence"], [])
        self.assertEqual(edit["shots"][-1]["in_frame"], 490)
        self.assertEqual(edit["shots"][-1]["out_frame"], 620)


class CueTests(unittest.TestCase):
    def test_fits_only_after_evidence_and_within_a_quiet_window(self):
        data = ready(event("rescue", 30, "revive", "squad", target="self"))
        sources = [material(speech=[[1800, 1940]])]
        edit = plan(sources, data)
        cue, = cues(edit, data, sources)
        shot, = edit["shots"]
        self.assertEqual(cue["evidence"], ["rescue"])
        self.assertGreater(cue["start"] * 60 + shot["in_frame"], 1940)
        self.assertLess(cue["end"] * 60, edit["frames"])
        self.assertIn("队友", cue["zh"])
        self.assertNotIn("rescue", cue["ja"])
        self.assertNotIn("rescue", cue["zh"])
        validate_cues(edit, data, sources, [dict(cue, start=cue["start"] + 0.1, zh="队友救回了你。")])

    def test_stale_or_untrusted_evidence_never_yields_a_line(self):
        data = ready(event("one", 25))
        sources = [material()]
        edit = plan(sources, data)
        self.assertTrue(cues(edit, data, sources))
        for report in (dict(data, status="waiting"), ready(), ready(event("one", 35)),
                       ready(event("one", 25, actor="squad"))):
            self.assertEqual(cues(edit, report, sources), [])
        for changes in ({"speech": None}, {"speech": [[1480, 2200]]}, {"tracks": {"mix": 0}},
                        {"timing_trusted": False}, {"spectator": True}):
            self.assertEqual(cues(edit, data, [material(**changes)]), [])
        manual = plan(sources, overrides={"shots": [pick(end=3200)]})
        self.assertEqual(cues(manual, data, sources), [])

    def test_rescuer_and_rescued_are_distinct_and_unknown_targets_do_not_get_a_line(self):
        sources = [material()]
        data = ready(event("1", 25, "revive", "self", target="squad"))
        own, = cues(plan(sources, data), data, sources)
        self.assertEqual(own["zh"], "队友重新站了起来。")
        for target in ("self", "other", None):
            data = ready(event("1", 25, "revive", "self", target=target))
            self.assertEqual(cues(plan(sources, data), data, sources), [])

    def test_caption_rewrites_must_keep_the_gap_and_evidence(self):
        sources, data = [material()], ready(event("one", 25))
        edit = plan(sources, data)
        cue, = cues(edit, data, sources)
        for bad in ([dict(cue, start=0)], [dict(cue, end=300)], [dict(cue, evidence=["fake"])],
                    [dict(cue, evidence=[])], [cue, cue], [dict(cue, audio_path="fake")]):
            with self.subTest(bad=bad), self.assertRaises(ValueError):
                validate_cues(edit, data, sources, bad)
