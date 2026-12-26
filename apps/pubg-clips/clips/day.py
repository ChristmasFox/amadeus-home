"""Collect player coverage from immutable snapshots and recheck local archives."""

import hashlib
import json
import sqlite3
from contextlib import closing, contextmanager
from dataclasses import asdict, dataclass, replace
from datetime import UTC, date, datetime, time, timedelta
from pathlib import Path
from zoneinfo import ZoneInfo

from .telemetry import TelemetryError, instant, read_match

SHANGHAI = ZoneInfo("Asia/Shanghai")
MAX_AGE = timedelta(hours=2)


def automatic_days(state: Path, now: datetime) -> list[str]:
    yesterday = (now.astimezone(SHANGHAI).date() - timedelta(days=1)).isoformat()
    work = state / "automation"
    if any((work / f"{yesterday}.{suffix}").exists() for suffix in ("sent", "sending")):
        return []
    return [yesterday]


@dataclass(frozen=True)
class Check:
    checked_at: str | None
    roster: dict[str, int]
    reason: str | None
    origin: str = ""
    coverage_start: str | None = None
    coverage_end: str | None = None


def now_utc(now: datetime | None) -> datetime:
    if now is None:
        return datetime.now(UTC)
    if now.tzinfo is None:
        raise ValueError("timezone_required")
    return now.astimezone(UTC)


def window(day: str) -> tuple[datetime, datetime]:
    start = date.fromisoformat(day)
    if start.isoformat() != day:
        raise ValueError("invalid_day")
    begin = datetime.combine(start, time(), SHANGHAI)
    return begin.astimezone(UTC), (begin + timedelta(days=1)).astimezone(UTC)


def _coverage(data, key, checked, player_id, matches, roster, begin, end) -> Check:
    checked_at = checked.isoformat()
    origin = hashlib.sha256(key.encode()).hexdigest()
    source = data["source"]
    coverage = data["coverage"]
    if (data["key"] != key or instant(data["checkedAt"]) != checked
            or data.get("error") or source.get("error")
            or source["syncInvoked"] is not True
            or type(source["playerApiCalls"]) is not int or source["playerApiCalls"] < 1
            or instant(coverage.get("checkedAt", checked_at)) != checked
            or coverage["status"] != "OK" or coverage["freshness"] != "fresh"
            or coverage["complete"] is not True or coverage["sourceUnavailable"] is not False
            or data["failedMatchIds"] != [] or coverage["failedMatchIds"] != []):
        return Check(checked_at, roster, "source_failed", origin)
    checks = [item for item in data.get("playerChecks", []) if item["accountId"] == player_id]
    if len(checks) != 1:
        return Check(checked_at, roster, "coverage_unknown", origin)
    player = checks[0]
    if player["found"] is not True or player["truncated"] is not False:
        return Check(checked_at, roster, "coverage_partial", origin)
    start, stop = instant(player["coverageStart"]), instant(player["coverageEnd"])
    ids = player["matchIds"]
    if (not isinstance(ids, list) or not isinstance(data["discoveredMatchIds"], list)
            or not set(roster) <= set(ids) <= matches.keys()
            or not set(ids) <= set(data["discoveredMatchIds"])):
        return Check(checked_at, roster, "roster_incomplete", origin)
    covered = start <= begin < end <= stop <= checked and checked - stop <= MAX_AGE
    reason = None if covered else "coverage_partial"
    return Check(checked_at, roster, reason, origin, start.isoformat(), stop.isoformat())


def _snapshot(path: Path, day: str, player_id: str, now: datetime) -> Check:
    begin, end = window(day)
    roster = {}
    checked_at = None
    try:
        uri = path.resolve().as_uri() + "?mode=ro&immutable=1"
        with closing(sqlite3.connect(uri, uri=True)) as db:
            rows = db.execute("""
                SELECT m.match_id, m.timestamp_ms FROM matches m
                JOIN match_players p ON p.match_id=m.match_id WHERE p.account_id=?
            """, (player_id,))
            matches = dict(rows)
            if any(not isinstance(mid, str) or type(ms) is not int for mid, ms in matches.items()):
                return Check(None, {}, "snapshot_invalid")
            first, last = begin.timestamp() * 1000, end.timestamp() * 1000
            roster = {k: ms for k, ms in matches.items() if first <= ms < last}
            states = db.execute("SELECT state_key,checked_at,state_json FROM sync_state").fetchmany(2)
        if len(states) != 1:
            return Check(None, roster, "coverage_unknown")
        key, stamp, payload = states[0]
        checked = instant(stamp)
        if checked > now:
            return Check(None, roster, "source_future")
        checked_at = checked.isoformat()
        return _coverage(json.loads(payload), key, checked, player_id, matches, roster, begin, end)
    except (sqlite3.Error, OSError, TypeError, KeyError, AttributeError, ValueError,
            OverflowError, RecursionError):
        return Check(checked_at, roster, "snapshot_invalid")


@contextmanager
def _ledger(state: Path, day: str, player_id: str):
    window(day)
    if not player_id.strip():
        raise ValueError("player_required")
    state.mkdir(mode=0o700, parents=True, exist_ok=True)
    with closing(sqlite3.connect(state / "calendar.sqlite", timeout=30)) as db, db:
        db.execute("""CREATE TABLE IF NOT EXISTS days(
            day TEXT, player TEXT, checks TEXT NOT NULL, result TEXT,
            PRIMARY KEY(day, player))""")
        db.execute("BEGIN IMMEDIATE")
        row = db.execute("SELECT checks, result FROM days WHERE day=? AND player=?",
                         (day, player_id)).fetchone()
        checks = [Check(**obs) for obs in json.loads(row[0])] if row else []
        result = json.loads(row[1]) if row and row[1] else None
        yield db, checks, result


def _merge(checks: list[Check], incoming: Check) -> list[Check]:
    if not incoming.checked_at:
        return [incoming]
    previous = {obs.checked_at: obs for obs in checks if obs.checked_at}
    old = previous.get(incoming.checked_at)
    if old and old != incoming:
        incoming = Check(incoming.checked_at, old.roster | incoming.roster, "source_conflict")
    previous[incoming.checked_at] = incoming
    ordered = sorted(previous.values(), key=lambda c: instant(c.checked_at))
    known = {}
    for index, check in enumerate(ordered):
        if not known.keys() <= check.roster.keys():
            ordered[index] = replace(check, roster=known | check.roster, reason="roster_incomplete")
        known.update(check.roster)
    return ordered[-2:]


def collect(state: Path, snapshot: Path, day: str, player_id: str, *, now: datetime | None = None) -> dict:
    incoming = _snapshot(snapshot, day, player_id, now_utc(now))
    with _ledger(state, day, player_id) as (db, checks, _):
        merged = _merge(checks, incoming)
        if merged != checks:
            data = json.dumps([asdict(c) for c in merged])
            db.execute("INSERT OR REPLACE INTO days VALUES(?,?,?,NULL)", (day, player_id, data))
        return {"day": day, "checked_at": incoming.checked_at, "reason": incoming.reason,
                "expected": len(incoming.roster)}


def _waiting(checks: list[Check], now: datetime) -> str | None:
    if not checks:
        return "coverage_unknown"
    latest = checks[-1]
    if latest.reason:
        return latest.reason
    at = instant(latest.checked_at)
    if now < at or now - instant(latest.coverage_end) > MAX_AGE:
        return "source_stale"
    if len(checks) < 2 or checks[0].reason:
        return "second_check_required"
    previous = checks[0]
    if (at - instant(previous.checked_at) > MAX_AGE or previous.origin != latest.origin
            or instant(previous.coverage_end) >= instant(latest.coverage_end)):
        return "second_check_required"
    if previous.roster != latest.roster:
        return "roster_changed"
    return None


def verify(state: Path, archive: Path, day: str, player_id: str, *, now: datetime | None = None) -> dict:
    with _ledger(state, day, player_id) as (_, checks, _):
        roster = checks[-1].roster if checks else {}
    matches, gaps = [], {}
    for mid, ms in sorted(roster.items(), key=lambda row: (row[1], row[0])):
        try:
            match = read_match(archive, mid, player_id)
            if not 0 <= instant(match["start"]).timestamp() * 1000 - ms < 1000:
                raise TelemetryError("match_start_mismatch")
            matches.append(match)
        except TelemetryError as error:
            gaps[mid] = str(error)
    reason = _waiting(checks, now_utc(now)) or next(iter(gaps.values()), None)
    if not reason and any(instant(m["end"]) > instant(checks[0].coverage_end) for m in matches):
        reason = "match_ongoing"
    status = "waiting" if reason else ("ready" if roster else "empty")
    content = [day, player_id, roster, [(m["match_id"], m["raw_sha256"]) for m in matches]]
    revision = hashlib.sha256(json.dumps(content, sort_keys=True).encode()).hexdigest()
    result = {
        "day": day, "status": status, "reason": reason or status, "revision": revision,
        "expected": len(roster), "verified": len(matches), "matches": matches, "gaps": gaps,
        "checked_at": checks[-1].checked_at if checks else None,
    }
    with _ledger(state, day, player_id) as (db, current, previous):
        if checks != current:
            return {**result, "status": "waiting", "reason": "source_changed"}
        if checks and previous != result:
            db.execute("UPDATE days SET result=? WHERE day=? AND player=?", (json.dumps(result), day, player_id))
    return result


def observe(state: Path, snapshot: Path, archive: Path, day: str, player_id: str,
            *, now: datetime | None = None) -> dict:
    collect(state, snapshot, day, player_id, now=now)
    return verify(state, archive, day, player_id, now=now)


def stored(state: Path, day: str, player_id: str, *, now: datetime | None = None) -> dict | None:
    with _ledger(state, day, player_id) as (_, checks, result):
        reason = _waiting(checks, now_utc(now))
        if result and reason:
            return {**result, "status": "waiting", "reason": reason}
        return result


def main() -> int:
    import argparse
    import os

    parser = argparse.ArgumentParser(description="Check private player coverage without printing IDs.")
    parser.add_argument("action", choices=["collect", "verify", "observe", "stored"])
    parser.add_argument("--state", type=Path, required=True)
    parser.add_argument("--snapshot", type=Path)
    parser.add_argument("--archive", type=Path)
    parser.add_argument("--day", help="Shanghai YYYY-MM-DD. Collect defaults to the last 7 closed days.")
    args = parser.parse_args()
    player = os.environ.get("PUBG_CLIPS_PLAYER_ID")
    if not player:
        parser.error("PUBG_CLIPS_PLAYER_ID required")
    if args.action != "collect" and not args.day:
        parser.error("--day required")
    if args.action in ("collect", "observe") and not args.snapshot:
        parser.error("--snapshot required")
    if args.action in ("observe", "verify") and not args.archive:
        parser.error("--archive required")

    try:
        if args.action == "collect":
            days = [args.day] if args.day else automatic_days(args.state, datetime.now(SHANGHAI))
            records = [collect(args.state, args.snapshot, day, player) for day in days]
            print(json.dumps(records))
            return int(any(r["reason"] == "snapshot_invalid" for r in records))
        if args.action == "observe":
            result = observe(args.state, args.snapshot, args.archive, args.day, player)
        elif args.action == "verify":
            result = verify(args.state, args.archive, args.day, player)
        else:
            result = stored(args.state, args.day, player)
        fields = ("day", "status", "reason", "checked_at", "expected", "verified")
        print(json.dumps({k: result[k] for k in fields} if result else None))
        return 0
    except (OSError, ValueError, sqlite3.Error):
        parser.exit(1, "calendar_failed\n")


if __name__ == "__main__":
    raise SystemExit(main())
