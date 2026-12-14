"""Reconcile a closed Shanghai day and, when safe, publish one original edition."""

import sqlite3
from datetime import datetime, timedelta
from pathlib import Path

from . import day, director, editions, ingest, ingest_wire, jobs, notify, source
from .home import Home
from .telemetry import instant


def _choices(home: Home, date: str) -> dict:
    path = home.state / "cuts" / f"{date}.json"
    return ingest_wire.read_json(path) if path.exists() else {}


def _flag(home: Home, date: str) -> Path:
    return home.state / "days" / f"{date}.json"


def _book(home: Home, date: str) -> dict:
    path = _flag(home, date)
    return ingest_wire.read_json(path) if path.exists() else {}


def _write(home: Home, date: str, book: dict) -> None:
    path = _flag(home, date)
    path.parent.mkdir(mode=0o700, exist_ok=True)
    ingest_wire.publish(path, book)


def select_version(home: Home, date: str, job_id: str | None) -> None:
    day._window(date)
    home.check_storage()
    book = _book(home, date)
    if job_id:
        jobs.rollback(home.state, home.exports, date, job_id)
    _write(home, date, {**book, "pinned": job_id})


def _notice(home: Home, date: str, kind: str, key: str, **facts) -> bool:
    try:
        notify.record(home.state, {"day": date, "kind": kind, "key": f"{kind}/{date}/{key}", **facts})
    except (OSError, sqlite3.Error):
        return False
    return True


def _relevant(start, stop, item: dict) -> bool:
    if not item["requested_at"]:
        return True
    end = instant(item["requested_at"]) + timedelta(milliseconds=item.get("clock_offset_ms") or 0)
    length = item.get("duration", 3600)
    return end >= start and end - timedelta(seconds=length) < stop


def _inputs(home: Home, report: dict) -> tuple[list[dict], list[dict], dict]:
    start, end = day._window(report["day"])
    stop = max([end, *(instant(m["end"]) for m in report["matches"])])
    choices = _choices(home, report["day"])
    keep = {row["sha256"] for row in choices.get("shots", [])}
    keep.update(choices.get("exclude", []))
    keep.update(choices.get("anchors", {}))
    if "outro" in choices:
        keep.add(choices["outro"]["sha256"])
    pending = [m for m in ingest.pending(home.state) if _relevant(start, stop, m)]
    catalog = [m for m in ingest.catalog(home.state, home.library)
               if m["sha256"] in keep or (m["requested_at"] and _relevant(start, stop, m))]
    return pending, catalog, choices


def _reason(report: dict) -> str:
    if report["gaps"]:
        return "missing_telemetry"
    if report["reason"] in ("source_stale", "snapshot_invalid", "source_failed"):
        return "snapshot_stale"
    return "coverage_unknown"


def reconcile(home: Home, date: str, *, now: datetime | None = None) -> dict:
    if not home.player_id:
        raise ValueError("player_required")
    local = day._clock(now).astimezone(day.SHANGHAI)
    _, end = day._window(date)
    if end > local:
        raise ValueError("unclosed_day")
    overdue = local >= end + timedelta(hours=3)
    report = day.verify(home.state, home.archive, date, home.player_id, now=now)
    facts = {k: report[k] for k in ("expected", "verified")}
    revision = report["revision"]
    book = _book(home, date)
    prior = book.get("reported")
    summary = {"day": date, "telemetry": report["status"], **facts}
    if report["status"] == "waiting":
        if overdue and (not prior or report["gaps"] or report["reason"] == "roster_changed"):
            _notice(home, date, "day_waiting", prior or "first", reason=_reason(report), **facts)
        return {**summary, "status": "waiting", "reason": report["reason"]}
    if prior != revision:
        kind = "day_empty" if not report["expected"] else "day_corrected" if prior else "day_ready"
        if _notice(home, date, kind, revision, **facts):
            _write(home, date, {**book, "reported": revision})
    if report["status"] == "empty":
        return {**summary, "status": "empty"}
    if book.get("pinned"):
        return {**summary, "status": "pinned", "id": book["pinned"]}
    try:
        home.check_storage()
        inputs = _inputs(home, report)
        pending, catalog, choices = inputs
        if pending:
            if overdue:
                _notice(home, date, "uploads_waiting", revision, count=len(pending))
            return {**summary, "status": "waiting", "reason": "pending_upload"}
        materials = [source.analyse(home.state, m) for m in catalog]
        edit = director.plan(materials, report, overrides=choices, bpm=home.bpm,
                             beat_offset=home.beat_offset, player_id=home.player_id)
        if not edit["shots"]:
            reason = "no_trusted_shots" if materials else "no_footage"
            _notice(home, date, "edit_skipped", revision + reason, reason=reason)
            return {**summary, "status": "skipped", "reason": reason}

        def current() -> bool:
            home.check_storage()
            latest = day.stored(home.state, date, home.player_id, now=now)
            return bool(latest and latest["revision"] == revision and latest["status"] == "ready"
                        and not _book(home, date).get("pinned") and inputs == _inputs(home, report))

        result = editions.original(home, date, edit, materials, report=report, current=current)
        return {**summary, **result}
    except (ValueError, OSError, KeyError, TypeError, sqlite3.Error):
        _notice(home, date, "edit_failed", revision + "/prepare", reason="render_failed")
        raise


def closed_days(home: Home, now: datetime) -> list[str]:
    """Start with yesterday. After interruptions revisit tracked days within the evidence horizon."""
    yesterday = now.astimezone(day.SHANGHAI).date() - timedelta(days=1)
    path = home.state / "started.json"
    if not path.exists():
        ingest_wire.publish(path, {"first": yesterday.isoformat()})
    start = datetime.fromisoformat(ingest_wire.read_json(path)["first"]).date()
    return [(yesterday - timedelta(days=i)).isoformat() for i in range(7)
            if yesterday - timedelta(days=i) >= start]
