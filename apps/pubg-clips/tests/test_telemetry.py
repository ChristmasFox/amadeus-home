import gzip
import hashlib
import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from clips.telemetry import TelemetryError, read_match


def character(identity, team):
    return {"accountId": identity, "teamId": team, "name": "private"}


ME = character("pilot", 1)
ALLY = character("ally", 1)
ENEMY = character("enemy", 2)
OTHER = character("stranger", 3)


def logs(match_id, start="2026-01-01T15:59:59Z", end="2026-01-01T16:15:00Z"):
    return [
        {"_T": "LogMatchDefinition", "MatchId": f"region.server.{match_id}", "_D": start},
        {"_T": "LogMatchStart", "_D": start, "characters": [
            {"character": p} for p in (ME, ALLY, ENEMY, OTHER)
        ]},
        {"_T": "LogMatchEnd", "_D": end},
    ]


def archive_match(archive, match_id, events):
    directory = archive / hashlib.sha256(match_id.encode()).hexdigest()
    directory.mkdir(parents=True, exist_ok=True)
    raw = json.dumps(events).encode()
    compressed = gzip.compress(raw)
    capture = {"archivedAt": "2026-01-01T16:20:00Z"}
    for label, data in (("raw", raw), ("gzip", compressed)):
        capture[label + "Bytes"] = len(data)
        capture[label + "Sha256"] = hashlib.sha256(data).hexdigest()
    meta = {"schema": "pubg-raw-telemetry-archive-v1", "matchId": match_id, "captures": [capture]}
    payload = directory / (capture["rawSha256"] + ".json.gz")
    payload.write_bytes(compressed)
    manifest = directory / "manifest.json"
    manifest.write_text(json.dumps(meta))
    return payload, manifest


class TelemetryTest(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)

    def test_squad_eligibility_across_respawn(self):
        events = logs("lives")
        for i, victim in enumerate([ENEMY, ME, ENEMY, ME, ENEMY, None, ENEMY, ME, ENEMY]):
            data = dict(_D=f"2026-01-01T16:00:0{i}Z")
            if victim is None:
                data.update(_T="LogPlayerCreate", character=ME)
            elif i == 1:
                data.update(_T="LogPlayerMakeGroggy", attacker=ENEMY, victim=ME)
            else:
                data.update(_T="LogPlayerKillV2", killer=ALLY if victim is ENEMY else ENEMY, victim=victim)
            events.append(data)
        archive_match(self.root, "lives", events)
        match = read_match(self.root, "lives", "pilot")
        self.assertEqual([e.get("after_death", False) for e in match["events"] if e["actor"] == "squad"],
                         [False, False, True, False, True])

    def test_link_knock_to_confirmed_kill(self):
        events = logs("paired")
        events[2:2] = [
            {"_T": "LogPlayerMakeGroggy", "_D": "2026-01-01T16:00:00Z", "attacker": ME, "victim": ENEMY},
            {"_T": "LogPlayerKillV2", "_D": "2026-01-01T16:00:05Z", "killer": ME, "victim": ENEMY},
        ]
        archive_match(self.root, "paired", events)
        knock, kill = read_match(self.root, "paired", "pilot")["events"]
        self.assertEqual(knock["id"], kill["knock_id"])
        self.assertNotIn("enemy", json.dumps(kill))

    def test_evidence_restricts_team_and_distinguishes_roles(self):
        events = logs("abc")
        events[-1]["gameResultOnFinished"] = {"results": [{"teamId": 1, "rank": 1}]}
        events[2:2] = [
            {"_T": "LogPlayerMakeGroggy", "_D": "2026-01-01T16:00:00Z", "attacker": ENEMY, "victim": ALLY},
            {"_T": "LogPlayerRevive", "_D": "2026-01-01T16:00:08Z", "reviver": ME, "victim": ALLY},
            {"_T": "LogPlayerMakeGroggy", "_D": "2026-01-01T16:01:00Z", "attacker": ALLY, "victim": ENEMY},
            {"_T": "LogPlayerKillV2", "_D": "2026-01-01T16:02:01Z", "killer": OTHER, "victim": ENEMY},
            {"_T": "LogPlayerKillV2", "_D": "2026-01-01T16:02:05Z", "killer": ME, "victim": OTHER},
            {"_T": "LogPlayerKillV2", "_D": "2026-01-01T16:02:06Z", "killer": ENEMY, "victim": ME},
            {"_T": "LogPlayerKillV2", "_D": "2026-01-01T16:18:01Z", "killer": ME, "victim": ENEMY},
        ]
        events.insert(4, events[3])
        archive_match(self.root, "abc", events)
        match = read_match(self.root, "abc", "pilot")
        self.assertNotIn("private", json.dumps(match))
        self.assertNotIn("pilot", json.dumps(match))
        evidence = match["events"]
        self.assertEqual([(x["kind"], x["actor"]) for x in evidence], [
            ("down", "squad"), ("revive", "self"), ("knock", "squad"),
            ("kill", "self"), ("death", "self"), ("win", "squad"),
        ])
        self.assertEqual(evidence[1]["target"], "squad")
        self.assertEqual(len({x["id"] for x in evidence}), 6)
        self.assertEqual(match, read_match(self.root, "abc", "pilot"))

    def test_identity_start_end_and_participant_required(self):
        valid = logs("abc")
        for invalid in [logs("wrongabc"), valid[1:], valid[:-1], valid + [valid[-1]],
                        logs("abc", end="2026-01-01T00:00:00Z"), logs("abc", start="2026-01-01")]:
            with self.subTest(), self.assertRaises(TelemetryError):
                archive_match(self.root, "abc", invalid)
                read_match(self.root, "abc", "pilot")
        archive_match(self.root, "abc", valid)
        with self.assertRaises(TelemetryError):
            read_match(self.root, "abc", "missing")

    def test_integrity_and_symlinks(self):
        for key in ("gzipBytes", "gzipSha256", "rawBytes", "rawSha256"):
            payload, manifest = archive_match(self.root, "abc", logs("abc"))
            data = json.loads(manifest.read_bytes())
            data["captures"][0][key] = "0" * 64 if "Sha" in key else 7
            if key == "rawSha256":
                payload.rename(payload.parent / ("0" * 64 + ".json.gz"))
            manifest.write_text(json.dumps(data))
            with self.subTest(key=key), self.assertRaises(TelemetryError):
                read_match(self.root, "abc", "pilot")
        payload, _ = archive_match(self.root, "abc", logs("abc"))
        payload.symlink_to(payload.rename(self.root / "elsewhere"))
        with self.assertRaises(TelemetryError):
            read_match(self.root, "abc", "pilot")

    def test_unchanged_capture_skips_reparse_but_still_verifies_compressed_bytes(self):
        payload, _ = archive_match(self.root, "recurring", logs("recurring"))
        match = read_match(self.root, "recurring", "pilot")
        match["events"].append({"id": "injected"})
        with patch("clips.telemetry._normalize", side_effect=AssertionError):
            self.assertEqual(read_match(self.root, "recurring", "pilot")["events"], [])
            payload.write_bytes(b"!" + payload.read_bytes()[1:])
            with self.assertRaises(TelemetryError):
                read_match(self.root, "recurring", "pilot")
