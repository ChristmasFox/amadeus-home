"""Foreground host operation. Handoff, recording and rendering progress independently."""

import json
import sqlite3
import subprocess
import sys
import threading
from datetime import datetime
from pathlib import Path
from time import monotonic

from . import daily, day, ingest, jobs, notify
from .home import Home
from . import retention

ERRORS = (OSError, ValueError, KeyError, TypeError, RuntimeError, sqlite3.Error, subprocess.SubprocessError)


def receive(home: Home) -> dict:
    try:
        events = ingest.receive(home.state, home.inbox, home.library, volume_id=home.volume_id)
    except ERRORS:
        today = datetime.now(day.SHANGHAI).date().isoformat()
        daily._notice(home, today, "upload_failed", "storage", reason="volume_unavailable")
        raise
    failure = home.inbox / "drop" / "cleanup-failed.json"
    if failure.exists():
        today = datetime.now(day.SHANGHAI).date().isoformat()
        if daily._notice(home, today, "cleanup_failed", "windows"):
            failure.unlink(missing_ok=True)
    queued = notify.record_many(home.state, ingest.events(home.state))
    return {"events": len(events), "recorded": queued, "pending": len(ingest.pending(home.state))}


def flush(home: Home, outbox: Path, machine: str | None) -> dict:
    if not machine:
        path = outbox.resolve()
        if any(path.is_relative_to(root.resolve()) or root.resolve().is_relative_to(path)
               for root in (home.inbox, home.state, home.library, home.exports, home.archive)):
            raise ValueError("dedicated_outbox_required")
    jobs.replay(home.state)
    return notify.flush(home.state, outbox=outbox, machine=machine, failures_only=home.notifications == "failures")


def _signature(paths):
    def signature(p):
        try:
            info = p.stat()
            return info.st_dev, info.st_ino, info.st_mtime_ns
        except FileNotFoundError:
            return None
    return tuple(signature(p) for p in paths)


def _log(task: str, **data) -> None:
    print(json.dumps({"task": task, **data}), file=sys.stderr, flush=True)


def _monitor(home: Home, stop: threading.Event) -> None:
    last, next_check = None, 0
    next_sweep = 0
    ledger = home.state / "calendar.sqlite"
    decisions = home.state / "cuts"
    while not stop.is_set():
        try:
            now = datetime.now(day.SHANGHAI)
            if monotonic() >= next_sweep:
                next_sweep = monotonic() + 60
                try:
                    stats = retention.scheduled(home, now)
                    if stats:
                        _log("retention", **stats)
                        if stats["errors"]:
                            raise ValueError("cleanup_failed")
                except BlockingIOError:
                    pass
                except ERRORS as error:
                    _log("retention", status="failed", reason=type(error).__name__)
                    daily._notice(home, now.date().isoformat(), "cleanup_failed", "avalon")
                    next_sweep = monotonic() + 1800
            days = daily.closed_days(home, now)
            if not days:
                last = None
                stop.wait(2)
                continue
            markers = [decisions / f"{date}.json" for date in days]
            markers.extend(home.state / "days" / f"{date}.lock.json" for date in days)
            signature = (days, now.hour >= 3, _signature([ledger, home.state / "ingest.sqlite", home.archive, *markers]))
            if signature != last or monotonic() >= next_check:
                retry = False
                for date in days:
                    if stop.is_set():
                        return
                    try:
                        result = daily.reconcile(home, date, automatic=True)
                        retry |= result["status"] in ("busy", "superseded")
                        _log("daily", day=date, status=result["status"], reason=result.get("reason"))
                    except ERRORS as error:
                        _log("daily", day=date, status="failed", reason=type(error).__name__)
                last = signature
                next_check = monotonic() + (10 if retry else 600)
        except ERRORS as error:
            _log("monitor", status="failed", reason=type(error).__name__)
        stop.wait(2)


def _dispatch(home: Home, stop: threading.Event, outbox: Path, machine: str | None) -> None:
    while not stop.is_set():
        try:
            result = flush(home, outbox, machine)
            if result["queued"] or result["failed"]:
                _log("notifications", **result)
            delay = 30 if result["failed"] else 2
        except ERRORS as error:
            _log("notifications", status="failed", reason=type(error).__name__)
            delay = 30
        stop.wait(delay)


def run(home: Home, outbox: Path | None = None, machine: str | None = None) -> None:
    if not home.player_id:
        raise ValueError("player_required")
    stop = threading.Event()
    workers = [threading.Thread(target=_monitor, args=(home, stop))]
    if outbox is not None:
        workers.append(threading.Thread(target=_dispatch, args=(home, stop, outbox, machine)))
    watched = (home.inbox / "drop", home.inbox / "replies", home.library)
    last, next_check = None, 0
    try:
        for worker in workers:
            worker.start()
        while not stop.is_set():
            try:
                signal = _signature(watched)
                if signal != last or monotonic() >= next_check:
                    result = receive(home)
                    if result["events"] or result["recorded"]:
                        _log("receive", **result)
                    last, next_check = signal, monotonic() + 15
            except ERRORS as error:
                _log("receive", status="failed", reason=type(error).__name__)
                stop.wait(4)
            if any(not worker.is_alive() for worker in workers):
                raise RuntimeError("worker_stopped")
            stop.wait(.4)
    except KeyboardInterrupt:
        pass
    finally:
        stop.set()
        for worker in workers:
            worker.join()
