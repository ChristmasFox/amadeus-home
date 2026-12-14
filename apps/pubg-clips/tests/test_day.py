import json
import sqlite3
import tempfile
import unittest
from datetime import UTC, datetime, timedelta
from pathlib import Path
from unittest.mock import patch

from test_telemetry import archive_match, logs

from clips import day

DAY = "2026-01-01"
MIDNIGHT = datetime(2026, 1, 1, 16, tzinfo=UTC)
FIRST = MIDNIGHT + timedelta(minutes=20)
SECOND = FIRST + timedelta(hours=1)
NOW = SECOND + timedelta(minutes=1)
AT = int(MIDNIGHT.timestamp()) * 1000


def snapshot(path, checked, rows=(), *, source=None, check=None):
    timestamp = checked.isoformat()
    ids = [mid for mid, _, _, account in rows if account == "pilot"]
    data = {
        "key": "team:home", "checkedAt": timestamp,
        "coverage": {"status": "OK", "freshness": "fresh", "complete": True,
                     "sourceUnavailable": False, "failedMatchIds": []},
        "source": {"syncInvoked": True, "playerApiCalls": 1},
        "failedMatchIds": [], "discoveredMatchIds": [row[0] for row in rows],
        "playerChecks": [{"accountId": "pilot", "found": True, "truncated": False,
                          "coverageStart": (checked - timedelta(days=5)).isoformat(),
                          "coverageEnd": timestamp, "matchIds": ids, **(check or {})}],
        **(source or {}),
    }
    with sqlite3.connect(path) as db:
        db.executescript("""
            CREATE TABLE IF NOT EXISTS matches(match_id text, timestamp_ms integer, match_type text);
            CREATE TABLE IF NOT EXISTS match_players(match_id text, account_id text);
            CREATE TABLE IF NOT EXISTS sync_state(state_key text, checked_at text, state_json text);
            DELETE FROM matches;
            DELETE FROM match_players;
            DELETE FROM sync_state;
        """)
        for mid, at, mode, account in rows:
            db.execute("INSERT INTO matches VALUES(?,?,?)", (mid, at, mode))
            db.execute("INSERT INTO match_players VALUES(?,?)", (mid, account))
        db.execute("INSERT INTO sync_state VALUES(?,?,?)", ("team:home", timestamp, json.dumps(data)))


class DayTest(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)
        self.state = self.root / "private"
        self.db = self.root / "feed.sqlite"
        self.archive = self.root / "raw"
        self.args = (self.state, self.db, self.archive, DAY, "pilot")
        self.rows = [("abc", AT - 1000, "competitive", "pilot")]

    def observe(self, now=NOW):
        return day.observe(*self.args, now=now)

    def test_calendar_boundaries_and_all_modes_even_without_captures(self):
        rows = self.rows + [
            ("old", AT - 86400001, "competitive", "pilot"),
            ("first", AT - 86400000, "normal", "pilot"),
            ("tomorrow", AT, "normal", "pilot"),
            ("unrelated", AT - 20000, "normal", "ally"),
        ]
        archive_match(self.archive, "abc", logs("abc"))
        snapshot(self.db, FIRST, rows)
        self.assertEqual(self.observe()["status"], "waiting")
        snapshot(self.db, SECOND, rows)
        result = self.observe()
        self.assertEqual((result["expected"], result["verified"], result["status"]), (2, 1, "waiting"))
        archive_match(self.archive, "first", logs("first", "2025-12-31T16:00:00Z", "2025-12-31T16:20:00Z"))
        complete = self.observe()
        self.assertEqual([m["match_id"] for m in complete["matches"]], ["first", "abc"])
        self.assertEqual(complete["status"], "ready")
        self.assertEqual(complete, day.stored(self.state, DAY, "pilot", now=NOW))
        self.assertIsNone(day.stored(self.state, DAY, "ally", now=NOW))
        self.assertEqual(self.observe()["revision"], complete["revision"])

    def test_team_success_alone_does_not_cover_a_player(self):
        archive_match(self.archive, "abc", logs("abc"))
        for at in (FIRST, SECOND):
            snapshot(self.db, at, self.rows, source={"playerChecks": []})
            result = self.observe()
            self.assertEqual((result["status"], result["verified"], result["reason"]),
                             ("waiting", 1, "coverage_unknown"))

    def test_distinct_empty_requires_two_successes_and_expires(self):
        snapshot(self.db, FIRST)
        for _ in range(3):
            self.assertEqual(self.observe()["status"], "waiting")
        snapshot(self.db, SECOND)
        result = self.observe()
        self.assertEqual((result["status"], result["expected"]), ("empty", 0))
        later = NOW + timedelta(hours=2)
        self.assertEqual(day.stored(self.state, DAY, "pilot", now=later)["status"], "waiting")
        self.assertEqual(self.observe(later)["status"], "waiting")

    def test_invalid_coverage_and_failed_call_reset_consensus(self):
        for extra in [
            {"check": {"found": False}}, {"check": {"truncated": True}},
            {"check": {"coverageStart": MIDNIGHT.isoformat()}},
            {"check": {"coverageEnd": (MIDNIGHT - timedelta(seconds=1)).isoformat()}},
            {"check": {"matchIds": ["unresolved"]}}, {"source": {"source": {}}},
            {"source": {"failedMatchIds": ["x"]}}, {"source": {"coverage": {}}},
        ]:
            with self.subTest(extra=extra), tempfile.TemporaryDirectory() as state:
                for at, options in [(FIRST, {}), (SECOND, extra), (NOW, {})]:
                    snapshot(self.db, at, **options)
                    result = day.observe(Path(state), *self.args[1:], now=NOW)
                    self.assertEqual(result["status"], "waiting")

    def test_collector_recovers_after_restart_and_older_snapshot_does_not_roll_back(self):
        previous = self.root / "old.sqlite"
        snapshot(previous, FIRST)
        for stamp in (FIRST, SECOND):
            snapshot(self.db, stamp)
            day.collect(self.state, self.db, DAY, "pilot", now=NOW)
        self.db.unlink()
        self.assertEqual(day.verify(self.state, self.archive, DAY, "pilot", now=NOW)["status"], "empty")
        self.assertEqual(day.observe(self.state, previous, self.archive, DAY, "pilot", now=NOW)["status"], "empty")

    def test_late_game_and_storage_corruption(self):
        for at in (FIRST, SECOND):
            snapshot(self.db, at)
            empty = self.observe()
        payload, _ = archive_match(self.archive, "abc", logs("abc"))
        snapshot(self.db, NOW, self.rows)
        self.assertEqual(self.observe()["status"], "waiting")
        later = NOW + timedelta(hours=1)
        snapshot(self.db, later, self.rows)
        verified = self.observe(later)
        self.assertEqual(verified["status"], "ready")
        self.assertNotEqual(verified["revision"], empty["revision"])
        data = payload.read_bytes()
        payload.write_bytes(data[::-1])
        self.assertEqual(self.observe(later)["status"], "waiting")
        payload.write_bytes(data)
        self.assertEqual(self.observe(later)["revision"], verified["revision"])
        self.db.write_text("broken")
        self.assertEqual(self.observe(later)["status"], "waiting")

    def test_known_matches_cannot_disappear_into_an_empty_day(self):
        snapshot(self.db, FIRST, self.rows)
        self.observe()
        for stamp in (SECOND, NOW):
            snapshot(self.db, stamp)
            result = self.observe()
            self.assertEqual((result["status"], result["expected"]), ("waiting", 1))

    def test_old_player_window_or_conflicting_same_source_does_not_count(self):
        snapshot(self.db, FIRST)
        self.observe()
        snapshot(self.db, SECOND, check={"coverageEnd": FIRST.isoformat()})
        self.assertEqual(self.observe()["status"], "waiting")
        snapshot(self.db, SECOND)
        self.assertEqual(self.observe()["reason"], "source_conflict")

    def test_in_progress_match_needs_two_checks_after_end(self):
        archive_match(self.archive, "abc", logs("abc", end="2026-01-01T16:45:00Z"))
        for stamp in (FIRST, SECOND):
            snapshot(self.db, stamp, self.rows)
            self.assertEqual(self.observe()["status"], "waiting")
        snapshot(self.db, NOW, self.rows)
        self.assertEqual(self.observe()["status"], "ready")

    def test_future_or_pre_boundary_or_wrong_start(self):
        for stamp in (MIDNIGHT - timedelta(minutes=1), SECOND):
            snapshot(self.db, stamp)
            self.assertEqual(self.observe()["status"], "waiting")
        snapshot(self.db, NOW + timedelta(minutes=1))
        self.assertEqual(self.observe()["status"], "waiting")
        for stamp in (NOW + timedelta(minutes=5), NOW + timedelta(minutes=6)):
            snapshot(self.db, stamp, self.rows)
            archive_match(self.archive, "abc", logs("abc", start="2026-01-01T14:00:00Z"))
            self.assertEqual(self.observe(NOW + timedelta(minutes=10))["verified"], 0)

    def test_new_snapshot_can_arrive_while_match_is_decoding(self):
        archive_match(self.archive, "abc", logs("abc"))
        for checked in (FIRST, SECOND):
            snapshot(self.db, checked, self.rows)
            day.collect(self.state, self.db, DAY, "pilot", now=checked)
        read = day.read_match

        def collect_before_return(*args):
            snapshot(self.db, NOW, self.rows + [("late", AT - 20000, "normal", "pilot")])
            day.collect(self.state, self.db, DAY, "pilot", now=NOW)
            return read(*args)

        with patch.object(day, "read_match", side_effect=collect_before_return):
            result = day.verify(self.state, self.archive, DAY, "pilot", now=NOW)
        self.assertEqual((result["status"], result["reason"]), ("waiting", "source_changed"))
        self.assertIsNone(day.stored(self.state, DAY, "pilot", now=NOW))

    def test_identical_rechecks_do_not_wake_the_monitor(self):
        archive_match(self.archive, "abc", logs("abc"))
        for checked in (FIRST, SECOND):
            snapshot(self.db, checked, self.rows)
            self.observe()
        ledger = self.state / "calendar.sqlite"
        before = ledger.stat().st_mtime_ns
        self.assertEqual(self.observe()["status"], "ready")
        self.assertEqual(ledger.stat().st_mtime_ns, before)
