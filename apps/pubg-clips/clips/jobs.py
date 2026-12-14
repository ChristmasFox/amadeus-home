"""Publish immutable, checked editions behind one atomic pointer per day and edition."""

import fcntl
import hashlib
import json
import os
import re
import shutil
import sqlite3
import stat
import subprocess
from collections.abc import Callable
from contextlib import closing, contextmanager
from dataclasses import dataclass
from datetime import date
from pathlib import Path
from time import time

from . import notify


def _encode(value) -> str:
    return json.dumps(value, allow_nan=False, sort_keys=True, separators=(",", ":"))


def _id(value: object) -> str:
    if not isinstance(value, str) or not re.fullmatch(r"[a-f0-9]{64}", value):
        raise ValueError("invalid_job_id")
    return value


@dataclass(frozen=True)
class Edition:
    day: str
    kind: str
    parent: str | None
    edit: dict
    mix: dict
    automatic: bool = False

    def identity(self) -> str:
        fields = ("sha256", "in_frame", "out_frame", "role", "accent_frame", "evidence", "event_frames")
        shots = [[s[field] for field in fields] for s in self.edit["shots"]]
        key = [self.day, self.kind, self.parent, shots, self.edit["fps"], self.mix]
        return hashlib.sha256(_encode(key).encode()).hexdigest()

    def eligible(self, exports: Path) -> bool:
        if self.kind != "voice":
            return True
        original = latest(exports, self.day)
        if not original or original["id"] != self.parent:
            return False
        if self.edit != original["edit"]:
            raise ValueError("voice_edit_changed")
        return True


def _root(path: Path) -> Path:
    if path.is_symlink() or not path.is_dir():
        raise ValueError("invalid_job_root")
    return path.resolve()


def _shelf(exports: Path, day: str, kind: str) -> Path:
    if (kind not in ("original", "draft", "voice") or not isinstance(day, str)
            or date.fromisoformat(day).isoformat() != day):
        raise ValueError("invalid_edition")
    folder = _root(exports) / day / kind
    if folder.parent.is_symlink() or folder.is_symlink():
        raise ValueError("unsafe_edition_directory")
    return folder


def _regular(path: Path) -> os.stat_result:
    info = path.lstat()
    if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or not info.st_size:
        raise ValueError("invalid_export")
    return info


def _signature(path: Path) -> list[int]:
    try:
        info = _regular(path)
    except FileNotFoundError:
        raise ValueError("missing_output") from None
    return [info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns, info.st_ctime_ns]


def _read(path: Path) -> dict:
    _regular(path)
    return json.loads(path.read_bytes())


def _write(path: Path, data: dict) -> None:
    with path.open("xb") as file:
        file.write(_encode(data).encode())
        file.flush()
        os.fsync(file.fileno())


def _sync(folder: Path) -> None:
    fd = os.open(folder, os.O_RDONLY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def version(exports: Path, day: str, job_id: str, *, kind: str = "original") -> dict | None:
    folder = _shelf(exports, day, kind) / _id(job_id)
    if folder.is_symlink():
        raise ValueError("unsafe_edition_directory")
    if not folder.exists():
        return None
    meta = _read(folder / "manifest.json")
    movie = folder / "movie.mp4"
    edition = Edition(day, kind, meta["parent"], meta["edit"], meta["mix"])
    if meta["id"] != job_id or edition.identity() != job_id or movie.name not in meta["files"]:
        raise ValueError("invalid_export")
    for name, info in meta["files"].items():
        if Path(name).name != name or name == "..":
            raise ValueError("invalid_export")
        path = folder / name
        if _signature(path) != info["signature"]:
            with path.open("rb") as stream:
                if hashlib.file_digest(stream, "sha256").hexdigest() != info["sha256"]:
                    raise ValueError("changed_output")
    return {**meta, "path": str(movie)}


def _history(shelf: Path) -> list[str]:
    pointer = shelf / "latest.json"
    if not pointer.exists() and not pointer.is_symlink():
        return []
    data = _read(pointer)
    return [_id(data["id"]), *(_id(item) for item in data["previous"])]


def latest(exports: Path, day: str, *, kind: str = "original") -> dict | None:
    history = _history(_shelf(exports, day, kind))
    if not history:
        return None
    result = version(exports, day, history[0], kind=kind)
    if kind == "voice" and result:
        original = latest(exports, day)
        if not original or original["id"] != result["parent"]:
            return None
    return result


def _switch(shelf: Path, job_id: str, history: list[str]) -> None:
    staging = shelf / ".latest.tmp"
    staging.unlink(missing_ok=True)
    _write(staging, {"id": job_id, "previous": [old for old in history if old != job_id]})
    staging.replace(shelf / "latest.json")
    _sync(shelf)


def _database(state: Path) -> sqlite3.Connection:
    db = sqlite3.connect(_root(state) / "jobs.sqlite", timeout=15)
    db.executescript("""
        CREATE TABLE IF NOT EXISTS intents (
            day TEXT, kind TEXT, id TEXT NOT NULL, PRIMARY KEY(day, kind));
        CREATE TABLE IF NOT EXISTS attempts (
            id TEXT PRIMARY KEY, attempt INTEGER NOT NULL, stage TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS retry (id TEXT PRIMARY KEY, retry_at REAL NOT NULL);
        CREATE TABLE IF NOT EXISTS notices (event TEXT NOT NULL);
    """)
    return db


def replay(state: Path) -> None:
    with closing(_database(state)) as db:
        for rowid, raw in db.execute("SELECT rowid,event FROM notices ORDER BY rowid").fetchall():
            try:
                notify.record(state, json.loads(raw))
            except (sqlite3.Error, OSError):
                break
            with db:
                db.execute("DELETE FROM notices WHERE rowid=? AND event=?", (rowid, raw))


def _stage(db: sqlite3.Connection, job: Edition, stage: str, **facts) -> None:
    key = job.identity()
    prev = db.execute("SELECT attempt,stage FROM attempts WHERE id=?", (key,)).fetchone()
    if prev and prev[1] == stage:
        return
    attempt = prev[0] + int(stage == "started") if prev else 1
    db.execute("INSERT OR REPLACE INTO attempts VALUES (?,?,?)", (key, attempt, stage))
    if job.kind == "draft" or stage == "superseded":
        return
    if stage == "failed" and job.automatic:
        delay = min(6 * 3600, 600 * 2 ** min(6, attempt - 1))
        db.execute("INSERT OR REPLACE INTO retry VALUES (?,?)", (key, time() + delay))
    if stage == "ready":
        db.execute("DELETE FROM retry WHERE id=?", (key,))
    notice = "auto" if job.automatic else str(attempt)
    event = {"day": job.day, "key": f"clips-job:{key}:{notice}:{stage}", **facts}
    event["kind"] = ("voice_" if job.kind == "voice" else "edit_") + stage
    db.execute("INSERT INTO notices VALUES (?)", (_encode(event),))


def _want(db: sqlite3.Connection, day: str, kind: str, job_id: str) -> None:
    db.execute("INSERT OR REPLACE INTO intents VALUES (?,?,?)", (day, kind, job_id))


def _wanted(db: sqlite3.Connection, job: Edition) -> bool:
    row = db.execute("SELECT id FROM intents WHERE day=? AND kind=?", (job.day, job.kind)).fetchone()
    return row == (job.identity(),)


@contextmanager
def _candidate(shelf: Path, job_id: str):
    temp = shelf / (".partial-" + job_id)
    if temp.exists():
        shutil.rmtree(temp)
    temp.mkdir(mode=0o700)
    try:
        yield temp
    finally:
        if temp.exists():
            shutil.rmtree(temp)


def _finish(temp: Path, job: Edition, metrics: dict) -> None:
    duration = metrics["duration"]
    if type(duration) not in (float, int) or not 0 < duration <= 86400:
        raise ValueError("invalid_duration")
    files = {}
    for file in temp.iterdir():
        signature = _signature(file)
        with file.open("rb") as stream:
            digest = hashlib.file_digest(stream, "sha256").hexdigest()
            os.fsync(stream.fileno())
        files[file.name] = {"signature": signature, "sha256": digest}
    if "movie.mp4" not in files:
        raise ValueError("missing_movie")
    meta = {"id": job.identity(), "parent": job.parent, "edit": job.edit, "mix": job.mix,
            "metrics": metrics, "files": files}
    _write(temp / "manifest.json", meta)
    _sync(temp)


def _render(db: sqlite3.Connection, state: Path, exports: Path, job: Edition,
            render: Callable[[Path], dict]) -> str | None:
    shelf = _shelf(exports, job.day, job.kind)
    final = shelf / job.identity()
    if job.automatic:
        retry = db.execute("SELECT retry_at FROM retry WHERE id=?", (job.identity(),)).fetchone()
        if retry and retry[0] > time():
            return "cooldown"
    if final.is_symlink():
        raise ValueError("unsafe_edition_directory")
    if final.exists():
        return None
    with (state / "render.lock").open("a") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            return "busy"
        if not _wanted(db, job) or not job.eligible(exports):
            return "superseded"
        if final.exists():
            return None
        shelf.mkdir(mode=0o700, parents=True, exist_ok=True)
        with _candidate(shelf, final.name) as temp:
            with db:
                _stage(db, job, "started", count=len(job.edit["shots"]))
            replay(state)
            _finish(temp, job, render(temp / "movie.mp4"))
            temp.rename(final)
            _sync(shelf)
    return None


def _run(db: sqlite3.Connection, state: Path, exports: Path, job: Edition,
         render: Callable[[Path], dict], current: Callable[[], bool]) -> dict:
    key = job.identity()
    shelf = _shelf(exports, job.day, job.kind)
    deferred = _render(db, state, exports, job, render)
    if deferred:
        return {"id": key, "status": deferred}
    existing = version(exports, job.day, key, kind=job.kind)
    if not existing:
        raise ValueError("missing_edition")
    fresh = current()
    with db:
        db.execute("BEGIN IMMEDIATE")
        if not fresh or not _wanted(db, job) or not job.eligible(exports):
            _stage(db, job, "superseded")
            return {"id": key, "status": "superseded"}
        status = "reused"
        history = _history(shelf)
        if not history or history[0] != key:
            _switch(shelf, key, history)
            status = "published"
        _stage(db, job, "ready", duration=existing["metrics"]["duration"])
    return {"status": status, "id": key, "path": str(shelf / key / "movie.mp4")}


def _roots(state: Path, exports: Path) -> tuple[Path, Path]:
    state, exports = _root(state), _root(exports)
    if state.is_relative_to(exports) or exports.is_relative_to(state):
        raise ValueError("overlapping_job_roots")
    return state, exports


def publish(state: Path, exports: Path, day: str, edit: dict, *, mix: dict, render: Callable[[Path], dict],
            current: Callable[[], bool], kind: str = "original", parent: str | None = None,
            automatic: bool = False) -> dict:
    state, exports = _roots(state, exports)
    _shelf(exports, day, kind)
    if kind == "voice":
        _id(parent)
    elif parent is not None:
        raise ValueError("unexpected_parent")
    if not isinstance(mix, dict) or not mix or not edit["shots"] or not edit["frames"]:
        raise ValueError("empty_job")
    job = Edition(day, kind, parent, *json.loads(_encode([edit, mix])), automatic=automatic)
    key = job.identity()
    if not job.eligible(exports) or not current():
        return {"id": key, "status": "superseded"}
    with closing(_database(state)) as db:
        with db:
            _want(db, day, kind, key)
        try:
            result = _run(db, state, exports, job, render, current)
        except (OSError, RuntimeError, ValueError, TypeError, KeyError, EOFError,
                sqlite3.Error, subprocess.SubprocessError) as error:
            reason = str(error)
            if kind != "voice" or reason not in ("tts_failed", "tts_unconfigured", "no_voice_window"):
                reason = "render_failed"
            with db:
                _stage(db, job, "failed", reason=reason)
            result = {"status": "failed", "id": key, "reason": reason}
        replay(state)
        return result


def rollback(state: Path, exports: Path, day: str, job_id: str, *, kind: str = "original") -> dict:
    state, exports = _roots(state, exports)
    with closing(_database(state)) as db, db:
        db.execute("BEGIN IMMEDIATE")
        shelf = _shelf(exports, day, kind)
        history = _history(shelf)
        if job_id not in history:
            raise ValueError("unpublished_version")
        existing = version(exports, day, job_id, kind=kind)
        if existing is None:
            raise ValueError("unknown_version")
        if kind == "voice":
            original = latest(exports, day)
            if not original or original["id"] != existing["parent"]:
                raise ValueError("stale_voice")
        _want(db, day, kind, job_id)
        _switch(shelf, job_id, history)
        return existing
