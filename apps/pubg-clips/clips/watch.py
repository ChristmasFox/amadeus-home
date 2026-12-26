"""Foreground host operation. Handoff, recording and rendering progress independently."""

import json
import os
import select
import sqlite3
import subprocess
import sys
import threading
from contextlib import ExitStack, contextmanager
from datetime import datetime
from pathlib import Path
from time import monotonic

from . import daily, day, ingest, ingest_wire, jobs, notify
from .home import Home
from . import retention

ERRORS = (OSError, ValueError, KeyError, TypeError, RuntimeError, sqlite3.Error, subprocess.SubprocessError)


def receive(home: Home, changed: set[str] | None = None) -> dict:
    try:
        events = ingest.receive(home.state, home.inbox, home.library, volume_id=home.volume_id,
                                changed=changed, staging=home.staging)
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
            return info.st_dev, info.st_ino, info.st_mtime_ns, info.st_ctime_ns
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
            markers.extend(home.state / "days" / f"{date}.recheck.json" for date in days)
            signature = (days, now.hour >= 3, _signature([ledger, home.state / "ingest.sqlite", home.archive, *markers]))
            if signature != last or monotonic() >= next_check:
                delay = float("inf")
                for date in days:
                    if stop.is_set():
                        return
                    try:
                        result = daily.reconcile(home, date, automatic=True)
                        if result["status"] in ("busy", "superseded"):
                            delay = min(delay, 10)
                        elif result["status"] == "waiting":
                            delay = min(delay, 600)
                        _log("daily", day=date, status=result["status"], reason=result.get("reason"))
                    except ERRORS as error:
                        delay = min(delay, 600)
                        _log("daily", day=date, status="failed", reason=type(error).__name__)
                last = signature
                next_check = monotonic() + delay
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


@contextmanager
def directory_events(paths):
    """Arm before sampling the inbox so a handoff during processing wakes the next pass."""
    if not hasattr(select, "kqueue"):
        yield None
        return
    with ExitStack() as stack:
        queue = select.kqueue()
        stack.callback(queue.close)
        lost = select.KQ_NOTE_DELETE | select.KQ_NOTE_RENAME | select.KQ_NOTE_REVOKE
        for path in paths:
            fd = os.open(path, getattr(os, "O_EVTONLY", os.O_RDONLY) | os.O_DIRECTORY | os.O_NOFOLLOW)
            stack.callback(os.close, fd)
            change = select.kevent(fd, filter=select.KQ_FILTER_VNODE,
                                   flags=select.KQ_EV_ADD | select.KQ_EV_CLEAR,
                                   fflags=select.KQ_NOTE_WRITE | lost)
            queue.control([change], 0, 0)

        def wait(timeout):
            events = queue.control(None, len(paths), timeout)
            if any(e.fflags & lost or e.flags & select.KQ_EV_ERROR for e in events):
                raise OSError("watched directory replaced")
            return bool(events)
        yield wait


def _controls(inbox):
    marks = {}
    for folder, suffixes in (("drop", ("pending.json", "plan.json", "ready.json", "discard.json")),
                             ("replies", ("receipt.json", "ack.json"))):
        for path in (inbox / folder).iterdir():
            key, _, suffix = path.name.partition(".")
            if suffix in suffixes and ingest_wire.KEY.fullmatch(key):
                marks[path.name] = _signature([path])[0]
    return marks


def _listen(home, stop, workers):
    ingest.roots(home.state, home.inbox, home.library, home.volume_id)
    watched = (home.inbox / "drop", home.inbox / "replies", home.library)
    with directory_events(watched) as wait:
        previous = None
        active = False
        while not stop.is_set():
            if any(not worker.is_alive() for worker in workers):
                raise RuntimeError("worker_stopped")
            before = _signature(watched)
            marks = _controls(home.inbox)
            changed = None if previous is None else {
                name.partition(".")[0] for name in marks.keys() | previous.keys()
                if marks.get(name) != previous.get(name)
            }
            discarding = any(name.endswith(".discard.json") for name in marks)
            if previous is None or changed or active or discarding or (home.inbox / "drop/cleanup-failed.json").exists():
                result = receive(home, changed)
                if result["events"] or result["recorded"]:
                    _log("receive", **result)
                active = bool(result["pending"] or discarding)
            previous = marks
            timeout = 15 if active else 6 * 60 * 60
            if wait:
                while not wait(timeout):
                    if active or stop.is_set() or any(not w.is_alive() for w in workers) or _signature(watched) != before:
                        break
                if active:
                    stop.wait(0.25)
            else:
                deadline = monotonic() + timeout
                while monotonic() < deadline and not stop.wait(1) and _signature(watched) == before:
                    pass


def run(home: Home, outbox: Path | None = None, machine: str | None = None) -> None:
    if not home.player_id:
        raise ValueError("player_required")
    stop = threading.Event()
    workers = [threading.Thread(target=_monitor, args=(home, stop))]
    if outbox is not None:
        workers.append(threading.Thread(target=_dispatch, args=(home, stop, outbox, machine)))
    try:
        for worker in workers:
            worker.start()
        while not stop.is_set():
            try:
                _listen(home, stop, workers)
            except (OSError, ValueError, TypeError, KeyError, sqlite3.Error, subprocess.SubprocessError) as error:
                _log("receive", status="failed", reason=type(error).__name__)
                today = datetime.now(day.SHANGHAI).date().isoformat()
                daily._notice(home, today, "upload_failed", "storage", reason="volume_unavailable")
                stop.wait(4)
    except KeyboardInterrupt:
        pass
    finally:
        stop.set()
        for worker in workers:
            worker.join()
