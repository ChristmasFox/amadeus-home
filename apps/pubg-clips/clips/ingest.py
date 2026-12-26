"""Receive closed OBS recordings from the two local SMB shares."""

from __future__ import annotations

import fcntl
import hashlib
import json
import math
import os
import plistlib
import re
import shutil
import sqlite3
import subprocess
import time
from contextlib import closing
from pathlib import Path

from . import discard, ingest_wire as wire
from .day import SHANGHAI


def _database(state: Path) -> sqlite3.Connection:
    state.mkdir(mode=0o700, parents=True, exist_ok=True)
    db = sqlite3.connect(state / "ingest.sqlite")
    db.executescript("""
        CREATE TABLE IF NOT EXISTS upload_progress (
            id TEXT PRIMARY KEY, verified INTEGER NOT NULL, advanced REAL NOT NULL);
        CREATE TABLE IF NOT EXISTS upload_alerts (id TEXT PRIMARY KEY);
        CREATE TABLE IF NOT EXISTS incoming (id TEXT PRIMARY KEY, item TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS library (id TEXT PRIMARY KEY, item TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS retired (id TEXT PRIMARY KEY, expired TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS events (id TEXT PRIMARY KEY, item TEXT NOT NULL);
    """)
    return db


def events(state: Path) -> list[dict]:
    with closing(_database(state)) as db:
        return [json.loads(r[0]) for r in db.execute("SELECT item FROM events ORDER BY rowid")]


def pending(state: Path) -> list[dict]:
    with closing(_database(state)) as db:
        return [json.loads(r[0]) for r in db.execute("SELECT item FROM incoming ORDER BY id")]


def destination(library: Path, item: dict) -> Path:
    instant = wire.timestamp(item["requested_at"] or item["stored_at"])
    local = instant.astimezone(SHANGHAI)
    library = library / local.strftime("%Y-%m-%d")
    if library.is_symlink():
        raise ValueError("bad_day")
    stamp = local.strftime("%H-%M-%S")
    folder = library / stamp
    number = 1
    while os.path.lexists(folder):
        number += 1
        folder = library / f"{stamp} ({number})"
    return folder


def _candidates(library: Path):
    for path in library.iterdir():
        if re.fullmatch(r"\d{4}-\d\d-\d\d", path.name):
            if not path.is_symlink() and path.is_dir():
                yield from path.iterdir()
        else:
            yield path


def _folders(library: Path, state: Path | None = None) -> dict[str, Path]:
    # Only cache validated identities. Paths always come from the live directory.
    old = {}
    if state:
        index = state / "folder-index.json"
        try:
            old = wire.read_json(index)
        except (OSError, ValueError, TypeError):
            pass
    current = {}
    folders = {}
    for folder in _candidates(library):
        key = folder.name
        if re.fullmatch(r"(?:\d{4}-\d\d-\d\d )?\d\d-\d\d-\d\d(?: \(\d+\))?", key):
            if folder.is_symlink() or not folder.is_dir():
                continue
            try:
                manifest = folder / "manifest.json"
                info = manifest.lstat()
                stamp = [info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns, info.st_ctime_ns]
                name = str(folder.relative_to(library))
                entry = old.get(name)
                if (isinstance(entry, list) and len(entry) == 2 and entry[0] == stamp
                        and isinstance(entry[1], str) and wire.KEY.fullmatch(entry[1])):
                    key = entry[1]
                else:
                    item = wire.read_json(manifest)
                    key = f"{item['device_id']}_{item['capture_id']}"
                    if not wire.KEY.fullmatch(key):
                        continue
                    wire.identity(key, item)
                current[name] = [stamp, key]
            except (OSError, ValueError, KeyError, TypeError):
                continue
        elif folder.parent != library or not wire.KEY.fullmatch(key):
            continue
        if key in folders:
            raise ValueError("duplicate_original")
        folders[key] = folder
    if state and current != old:
        state.mkdir(mode=0o700, parents=True, exist_ok=True)
        wire.publish(index, current)
    return folders


def retired(state: Path) -> set[str]:
    with closing(_database(state)) as db:
        return {key for key, in db.execute("SELECT id FROM retired")}


def catalog(state: Path, library: Path) -> list[dict]:
    entries = []
    folders = _folders(library.resolve(), state)
    with closing(_database(state)) as db:
        for key, raw in db.execute("SELECT id,item FROM library WHERE id NOT IN (SELECT id FROM retired) ORDER BY id"):
            item = json.loads(raw)
            source = folders.get(key, library / key) / "original.mkv"
            if not source.exists():
                continue
            if source.is_symlink() or source.parent.is_symlink() or source.stat().st_size != item["bytes"]:
                raise ValueError("original_unavailable")
            entries.append(dict(item, path=str(source)))
    return entries


def _emit(db: sqlite3.Connection, key: str, kind: str, **details: str | float) -> dict | None:
    token = hashlib.sha256(f"{key}/{kind}/{details.get('reason', '')}".encode()).hexdigest()
    event = dict(key=token, kind=kind, **details)
    with db:
        result = db.execute("INSERT OR IGNORE INTO events VALUES (?,?)", (token, json.dumps(event)))
        if result.rowcount and kind == "upload_failed":
            db.execute("INSERT OR IGNORE INTO upload_alerts VALUES (?)", (key,))
    return event if result.rowcount else None


def roots(state: Path, inbox: Path, library: Path, volume_id: str | None) -> tuple[Path, Path]:
    paths = state, inbox, library
    if any(p.is_symlink() for p in paths):
        raise ValueError("bad_root")
    resolved = [p.resolve() for p in paths]
    if any(p.is_relative_to(q) for i, p in enumerate(resolved) for j, q in enumerate(resolved) if i != j):
        raise ValueError("shared_private_root")
    drop, replies = inbox / "drop", inbox / "replies"
    if volume_id is None:
        for path in (library, drop, replies):
            path.mkdir(parents=True, exist_ok=True)
    if not all(p.is_dir() and not p.is_symlink() for p in (inbox, library, drop, replies)):
        raise ValueError("bad_mount")
    if len({p.stat().st_dev for p in (inbox, library, drop, replies)}) != 1:
        raise ValueError("different_volumes")
    if volume_id is not None:
        mount = library.resolve()
        while not mount.is_mount():
            mount = mount.parent
        if mount == Path("/") or not volume_id:
            raise ValueError("missing_mount")
        info = subprocess.check_output(["diskutil", "info", "-plist", str(mount)], timeout=10)
        disk = plistlib.loads(info)
        if disk.get("VolumeUUID") != volume_id or disk.get("MountPoint") != str(mount):
            raise ValueError("wrong_volume")
    return drop, replies


def _sync(path: Path) -> None:
    fd = os.open(path, os.O_RDONLY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def _probe(path: Path, roles: dict) -> dict:
    args = ["-v", "error", "-protocol_whitelist", "file", "-f", "matroska"]
    raw = subprocess.check_output([
        "ffprobe", *args, "-show_entries", "format=duration:stream=codec_type",
        "-of", "json", str(path)
    ], stderr=subprocess.DEVNULL, timeout=30)
    info = json.loads(raw)
    duration = float(info["format"]["duration"])
    if not math.isfinite(duration) or not 0 < duration <= 3600:
        raise ValueError("bad_duration")
    for when in (0, max(0, duration - 1)):
        frame = subprocess.check_output([
            "ffmpeg", "-nostdin", "-xerror", *args, "-ss", str(when), "-i", str(path),
            "-map", "0:v:0", "-frames:v", "1", "-f", "framehash", "-"
        ], stderr=subprocess.DEVNULL, timeout=30)
        if not any(line.startswith(b"0,") for line in frame.splitlines()):
            raise ValueError("no_video")
    count = sum(s["codec_type"] == "audio" for s in info["streams"])
    tracks = {name: i for name, i in roles.items() if i < count}
    return {"duration": duration, "tracks": tracks, "audio_check": set(tracks) != wire.ROLES}


def _index(db: sqlite3.Connection, key: str, item: dict) -> None:
    db.execute("INSERT INTO library VALUES (?,?)", (key, json.dumps(item)))
    db.execute("DELETE FROM incoming WHERE id=?", (key,))
    alerted = db.execute("DELETE FROM upload_alerts WHERE id=?", (key,)).rowcount
    _emit(db, key, "upload_recovered" if alerted else "upload_ok", duration=item["duration"])


def _recover(folder: Path, key: str) -> dict:
    if folder.is_symlink():
        raise ValueError("bad_original")
    item = wire.read_json(folder / "manifest.json")
    wire.identity(key, item)
    path = folder / "original.mkv"
    if path.is_symlink() or path.stat().st_size != item["bytes"]:
        raise ValueError("bad_original")
    with path.open("rb") as file:
        if hashlib.file_digest(file, "sha256").hexdigest() != item["sha256"]:
            raise ValueError("bad_original")
    _sync(folder.parent)
    return item


def _part(drop: Path, key: str, i: int, plan: dict) -> bytes:
    size = min(wire.BLOCK, plan["bytes"] - i * wire.BLOCK)
    data = wire.read_regular(drop / f"{key}.{i}.part", size)
    if len(data) != size or wire.block_digest(data) != plan["blocks"][i]:
        raise ValueError("bad_block")
    return data


def _store(library: Path, drop: Path, key: str, plan: dict, clock: dict, *, staged=False) -> dict:
    temp = library / f".receiving-{key}"
    if temp.exists():
        if temp.is_symlink():
            raise ValueError("bad_temp")
        shutil.rmtree(temp)
    if shutil.disk_usage(library).free < plan["bytes"] + (256 << 20):
        raise OSError("low_space")
    temp.mkdir(mode=0o700)
    try:
        path = temp / "original.mkv"
        digest = hashlib.sha256()
        with path.open("xb") as file:
            for i in range(len(plan["blocks"])):
                data = _part(drop, key, i, plan)
                file.write(data)
                digest.update(data)
            file.flush()
            os.fsync(file.fileno())
        if digest.hexdigest() != plan["sha256"] or path.stat().st_size != plan["bytes"]:
            raise ValueError("bad_digest")
        item = {k: v for k, v in plan.items() if k != "blocks"}
        item.update(_probe(path, plan["tracks"]), **clock, stored_at=wire.utc())
        if staged:
            item["staged_on_ssd"] = True
        wire.publish(temp / "manifest.json", item)
        _sync(temp)
        target = destination(library, item)
        target.parent.mkdir(mode=0o700, exist_ok=True)
        if target.parent.is_symlink():
            raise ValueError("bad_day")
        temp.rename(target)
        _sync(target.parent)
        _sync(library)
        return item
    finally:
        if temp.exists():
            shutil.rmtree(temp)


def _track(db, key, verified):
    # Durable high-water mark: reconnects and retransmissions are not progress.
    with db:
        db.execute("""INSERT INTO upload_progress VALUES (?,?,?)
                      ON CONFLICT(id) DO UPDATE SET verified=excluded.verified, advanced=excluded.advanced
                      WHERE excluded.verified > upload_progress.verified""", (key, verified, time.time()))


def _stalled(db):
    with db:
        db.execute("DELETE FROM upload_progress WHERE id NOT IN (SELECT id FROM incoming)")
    rows = db.execute("""SELECT id FROM upload_progress WHERE advanced<=?
                         AND id NOT IN (SELECT id FROM upload_alerts)""", (time.time() - 300,)).fetchall()
    for key, in rows:
        _emit(db, key, "upload_failed", reason="upload_stalled")


def _progress(drop: Path, replies: Path, key: str, plan: dict) -> int:
    path = replies / f"{key}.progress.json"
    previous = wire.read_json(path) if path.exists() else {}
    verified = {}
    for i, digest in enumerate(plan["blocks"]):
        try:
            info = (drop / f"{key}.{i}.part").lstat()
            signature = [digest, info.st_ino, info.st_mtime_ns, info.st_ctime_ns, info.st_size]
            if previous.get(str(i)) != signature:
                _part(drop, key, i, plan)
            verified[str(i)] = signature
        except (OSError, ValueError):
            continue
    if previous != verified or not path.exists():
        wire.publish(path, verified, shared=True)
    return len(verified)


def _process(db: sqlite3.Connection, key: str, drop: Path, replies: Path, library: Path, folder: Path,
             staging: Path | None = None) -> None:
    parts = drop
    if staging and (staging / key).is_symlink():
        raise ValueError("unsafe_staging")
    if staging and (staging / key).is_dir():
        parts = staging / key
    row = db.execute("SELECT item FROM library WHERE id=?", (key,)).fetchone()
    pending_path = drop / f"{key}.pending.json"
    plan_path = drop / f"{key}.plan.json"
    ready = drop / f"{key}.ready.json"
    answer = wire.reply_path(replies, key, "receipt")
    if row:
        if db.execute("SELECT 1 FROM retired WHERE id=?", (key,)).fetchone():
            return
        if not (folder / "original.mkv").exists():
            (wire.reply_path(replies, key, "release")).unlink(missing_ok=True)
            return
        item = json.loads(row[0])
        source = folder / "original.mkv"
        if source.is_symlink() or source.parent.is_symlink() or source.stat().st_size != item["bytes"]:
            raise ValueError("bad_original")
    elif folder.exists():
        item = _recover(folder, key)
        _index(db, key, item)
    else:
        if not pending_path.exists():
            raise ValueError("no_intent")
        request = wire.read_json(pending_path)
        who = wire.identity(key, request)
        nonce = request["nonce"]
        issue = request.pop("issue", None)
        if issue not in (None, "obs_failed", "upload_interrupted", "source_invalid"):
            raise ValueError("bad_issue")
        if request.keys() != who.keys() | {"nonce", "cancelled"} or type(request["cancelled"]) is not bool:
            raise ValueError("bad_fields")
        if not isinstance(nonce, str) or not wire.NONCE.fullmatch(nonce):
            raise ValueError("bad_nonce")
        if issue in ("obs_failed", "source_invalid"):
            _emit(db, key, "upload_failed", reason=issue)
        if request["cancelled"]:
            with db:
                db.execute("DELETE FROM incoming WHERE id=?", (key,))
            return
        with db:
            db.execute("INSERT OR IGNORE INTO incoming VALUES (?,?)", (key, json.dumps(who)))
        _track(db, key, 0)
        ack = replies / f"{key}.ack.json"
        if not ack.exists() or wire.read_json(ack).get("nonce") != nonce:
            wire.publish(ack, {"nonce": nonce, "received": wire.utc()}, shared=True)
        if not plan_path.exists():
            return
        plan = wire.plan(key, wire.read_json(plan_path))
        if wire.identity(key, plan) != who:
            raise ValueError("bad_plan")
        if not ready.exists():
            _track(db, key, _progress(parts, replies, key, plan))
            return
        clock = wire.timing(key, plan, wire.read_json(ready))
        try:
            item = _store(library, parts, key, plan, clock, staged=parts != drop)
        except (OSError, ValueError):
            _progress(parts, replies, key, plan)
            raise
        _index(db, key, item)
    if plan_path.exists():
        attempt = wire.plan(key, wire.read_json(plan_path))
        if (attempt["sha256"], attempt["bytes"]) != (item["sha256"], item["bytes"]):
            raise ValueError("id_conflict")
    expected = wire.receipt(item)
    try:
        matches = wire.read_json(answer) == expected
    except (FileNotFoundError, ValueError, TypeError):
        matches = False
    cleanup = parts != drop and item.get("staged_on_ssd")
    if row and (not matches or cleanup) and _recover(folder, key) != item:
        raise ValueError("receipt_conflict")
    if cleanup:
        (replies / f"{key}.error.json").unlink(missing_ok=True)
        # The original is fsynced, hashed, probed and indexed. Keep uncommitted blocks on errors.
        for i in range((item["bytes"] + wire.BLOCK - 1) // wire.BLOCK):
            (parts / f"{key}.{i}.part").unlink(missing_ok=True)
        if not any(parts.iterdir()):
            parts.rmdir()
    if not matches:
        wire.publish(answer, expected, shared=True)


def receive(state: Path, inbox: Path, library: Path, *, volume_id: str | None = None,
            changed: set[str] | None = None, staging: Path | None = None) -> list[dict]:
    if staging and (staging.is_symlink() or not staging.is_dir() or staging.stat().st_mode & 0o077
                    or staging.stat().st_dev != state.stat().st_dev):
        raise ValueError("unsafe_staging")
    drop, replies = roots(state, inbox, library, volume_id)
    with closing(_database(state)) as db, (state / "ingest.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        last, = db.execute("SELECT COALESCE(MAX(rowid), 0) FROM events").fetchone()
        folders = _folders(library, state)
        keys = set(folders)
        removals = set()
        for name in os.listdir(drop):
            if name.endswith(".json"):
                key, _, suffix = name.partition(".")
                if suffix == "discard.json" and wire.KEY.fullmatch(key):
                    removals.add(key)
                    keys.add(key)
                if suffix in {"pending.json", "plan.json", "ready.json"} and wire.KEY.fullmatch(key):
                    keys.add(key)
        if changed is not None:
            # A stalled or interrupted upload must still advance without a new control file.
            active = {key for key, in db.execute("SELECT id FROM incoming")}
            keys.intersection_update(changed | active | removals)
        for key in sorted(keys):
            try:
                folder = folders.get(key, library / key)
                if key in removals:
                    discard.process(state, db, drop, replies, key, folder, staging=staging)
                elif not db.execute("SELECT 1 FROM retired WHERE id=?", (key,)).fetchone():
                    _process(db, key, drop, replies, library, folder, staging)
            except (OSError, ValueError, KeyError, TypeError, RecursionError, subprocess.SubprocessError) as error:
                db.rollback()
                reason = "upload_invalid"
                if isinstance(error, OSError):
                    reason = "low_space" if str(error) == "low_space" else "storage_error"
                elif str(error) == "id_conflict":
                    reason = "id_conflict"
                event = _emit(db, key, "upload_failed", reason=reason)
                failure = replies / f"{key}.error.json"
                if event or not failure.exists():
                    wire.publish(failure, {"reason": reason}, shared=True)
        _stalled(db)
        rows = db.execute("SELECT item FROM events WHERE rowid>? ORDER BY rowid", (last,))
        return [json.loads(row[0]) for row in rows]
