"""Reconcile a closed Shanghai day and, when safe, publish one original edition."""

import json
import sqlite3
import subprocess
from datetime import datetime, timedelta

from . import composer, day, director, editions, ingest, ingest_wire, jobs, notify, source
from .home import Home
from .telemetry import instant


def _choices(home: Home, date: str) -> dict:
    path = home.state / "cuts" / f"{date}.json"
    return ingest_wire.read_json(path) if path.exists() else {}


def _marker(home: Home, date: str, name: str, value: dict | None = None) -> dict:
    path = home.state / "days" / f"{date}.{name}.json"
    if value is not None:
        path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        ingest_wire.publish(path, value)
    return ingest_wire.read_json(path) if path.exists() else {}


def select_version(home: Home, date: str, job_id: str | None) -> None:
    day.window(date)
    home.check_storage()
    if job_id:
        jobs.rollback(home.state, home.exports, date, job_id)
    _marker(home, date, "lock", {"pinned": job_id})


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
    start, end = day.window(report["day"])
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


def _edit(home: Home, report: dict, catalog: list[dict], choices: dict, *, generate=False) -> tuple[list[dict], dict]:
    materials = [source.analyse(home.state, m) for m in catalog]
    if home.hype_from and report["day"] >= home.hype_from:
        from .visual import recover_clocks
        materials = recover_clocks(materials)
        if home.vision_from and report["day"] >= home.vision_from and not choices:
            from . import vision
            materials = vision.align_hud(home, report, materials, generate=generate)
            materials = vision.apply(home, report, materials, generate=generate)
    edit = director.plan(materials, report, overrides=choices, bpm=home.bpm,
                         beat_offset=home.beat_offset, player_id=home.player_id,
                         hype=bool(home.hype_from and report["day"] >= home.hype_from))
    if edit["shots"] and edit["template"] == "hype-v2" and composer.enabled(home, report["day"]):
        plan = composer.arrangement(home, report, edit, generate)
        if plan:
            materials = [dict(m, direction=plan["lead"]) for m in materials]
            edit = director.plan(materials, report, overrides=choices, bpm=plan["bpm"],
                                 player_id=home.player_id, hype=True)
        cues = {e["id"]: [e[k] for k in ("throw_ms", "attack_ms") if k in e]
                for match in report["matches"] for e in match["events"] if e["actor"] == "self"}
        materials = [dict(m, combat=cues) for m in materials]
    return materials, edit


def analysis_key(home, report, catalog, choices):
    return editions._hash(["hud-v1", 2 if composer.enabled(home, report["day"]) else 1, report["day"], report["revision"], home.player_id, choices,
                           home.hype_from, home.vision_from, home.bpm, home.beat_offset,
                           [(m, source.signature(m)) for m in catalog]])


def _automatic_edit(home, report, catalog, choices, key):
    # Keep the plan even if there are no shots or the renderer is busy.
    path = home.state / "days" / (report["day"] + ".analysis.json")
    try:
        data = json.loads(ingest_wire.read_regular(path, 8 << 20))
        if (data["key"] == key and data["digest"] == editions._hash(data["plan"])):
            rows, edit = data["plan"]
            paths = {m["sha256"]: m["path"] for m in catalog}
            return [dict(m, path=paths[m["sha256"]]) for m in rows], edit
    except (OSError, ValueError, KeyError, TypeError):
        pass
    materials, edit = _edit(home, report, catalog, choices, generate=True)
    if analysis_key(home, report, catalog, choices) != key:
        raise ValueError("original_changed")
    plan = [[{k: v for k, v in m.items() if k != "path"} for m in materials], edit]
    path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    ingest_wire.publish(path, dict(key=key, plan=plan, digest=editions._hash(plan)))
    return materials, edit


def preview(home: Home, date: str, *, now: datetime | None = None, manual=False) -> dict:
    home.check_storage()
    report = day.verify(home.state, home.archive, date, home.player_id, now=now)
    if report["status"] != "ready":
        return {k: report[k] for k in ("status", "reason", "expected", "verified")}
    pending, catalog, choices = _inputs(home, report)
    _, edit = _edit(home, report, catalog, choices)
    if manual:
        rows = []
        for shot in edit["shots"]:
            row = {k: shot[k] for k in ("sha256", "in_frame", "out_frame", "role")}
            if shot["accent_frame"] is not None:
                row["accent_frame"] = shot["accent_frame"] - shot["at_frame"] + shot["in_frame"]
            rows.append(row)
        return {"shots": rows}
    events = [e for m in report["matches"] for e in m["events"]]
    return {"status": "preview", "pending": len(pending), "edit": edit, "events": events}


def verified_edition(report, completed):
    """A freshness interruption cannot invalidate identical, previously verified evidence."""
    return bool(completed.get("analysis") and completed.get("job")
                and completed.get("revision") == report["revision"]
                and report["status"] == "waiting"
                and report["reason"] in {"second_check_required", "source_stale"}
                and not report["gaps"] and report["expected"] == report["verified"] > 0)


def reconcile(home: Home, date: str, *, now: datetime | None = None, automatic=False) -> dict:
    if not home.player_id:
        raise ValueError("player_required")
    local = day.now_utc(now).astimezone(day.SHANGHAI)
    _, end = day.window(date)
    if end > local:
        raise ValueError("unclosed_day")
    if automatic and date not in closed_days(home, local):
        return {"day": date, "status": "skipped", "reason": "outside_delivery_window"}
    overdue = local >= end + timedelta(hours=3)
    report = day.verify(home.state, home.archive, date, home.player_id, now=now)
    facts = {k: report[k] for k in ("expected", "verified")}
    revision = report["revision"]
    completed = _marker(home, date, "completed")
    if verified_edition(report, completed):
        if _marker(home, date, "lock").get("pinned"):
            return {"day": date, "status": "pinned"}
        home.check_storage()
        pending, catalog, choices = _inputs(home, report)
        if not pending and analysis_key(home, report, catalog, choices) == completed["analysis"]:
            movie = jobs.latest(home.exports, date)
            if movie and movie["id"] == completed["job"]:
                return {"day": date, "status": "reused", "id": movie["id"], "path": movie["path"],
                        "reason": "verified_edition"}
    if completed and (completed.get("revision") != revision or report["status"] != "ready"):
        _marker(home, date, "completed", {})
    prior = _marker(home, date, "receipt").get("reported")
    summary = {"day": date, "telemetry": report["status"], **facts}
    if report["status"] == "waiting":
        if overdue and (not prior or report["gaps"] or report["reason"] == "roster_changed"):
            _notice(home, date, "day_waiting", prior or "first", reason=_reason(report), **facts)
        return {**summary, "status": "waiting", "reason": report["reason"]}
    if prior != revision:
        kind = "day_empty" if not report["expected"] else "day_corrected" if prior else "day_ready"
        if _notice(home, date, kind, revision, **facts):
            _marker(home, date, "receipt", {"reported": revision})
    if report["status"] == "empty":
        return {**summary, "status": "empty"}
    if pinned := _marker(home, date, "lock").get("pinned"):
        return {**summary, "status": "pinned", "id": pinned}
    try:
        home.check_storage()
        inputs = _inputs(home, report)
        pending, catalog, choices = inputs
        if pending:
            if completed:
                _marker(home, date, "completed", {})
            if overdue:
                _notice(home, date, "uploads_waiting", revision, count=len(pending))
            return {**summary, "status": "waiting", "reason": "pending_upload"}
        keys = [f"{m['device_id']}_{m['capture_id']}" for m in catalog]
        if automatic and completed and completed.get("revision") == revision and completed["choices"] == choices:
            removed = set(completed["keys"]) - set(keys)
            if removed and removed <= ingest.retired(home.state) and not set(keys) - set(completed["keys"]):
                prior_movie = jobs.latest(home.exports, date)
                if prior_movie and prior_movie["id"] == completed["job"]:
                    return {**summary, "status": "reused", "id": prior_movie["id"], "path": prior_movie["path"]}
        key = analysis_key(home, report, catalog, choices)
        if automatic:
            if completed.get("analysis") == key:
                movie = jobs.latest(home.exports, date)
                if movie and movie["id"] == completed["job"]:
                    return {**summary, "status": "reused", "id": movie["id"], "path": movie["path"]}
            materials, edit = _automatic_edit(home, report, catalog, choices, key)
        else:
            materials, edit = _edit(home, report, catalog, choices)
        if not edit["shots"]:
            reason = "no_trusted_shots" if materials else "no_footage"
            _notice(home, date, "edit_skipped", reason, reason=reason)
            return {**summary, "status": "skipped", "reason": reason}

        def current() -> bool:
            if automatic and date not in closed_days(home, day.now_utc(now)):
                return False
            home.check_storage()
            latest = day.verify(home.state, home.archive, date, home.player_id, now=now)
            return bool(latest and latest["revision"] == revision and latest["status"] == "ready"
                        and not _marker(home, date, "lock").get("pinned") and inputs == _inputs(home, report)
                        and analysis_key(home, report, catalog, choices) == key)

        result = editions.original(home, date, edit, materials, report=report, current=current, automatic=automatic)
        if result["status"] in ("published", "reused"):
            record = {"analysis": key, "job": result["id"], "keys": keys, "choices": choices, "revision": revision}
            if _marker(home, date, "completed") != record:
                _marker(home, date, "completed", record)
        return {**summary, **result}
    except (ValueError, OSError, KeyError, TypeError, sqlite3.Error, subprocess.SubprocessError):
        _notice(home, date, "edit_failed", revision + "/prepare", reason="render_failed")
        raise


def closed_days(home: Home, now: datetime) -> list[str]:
    return day.automatic_days(home.state, now)
