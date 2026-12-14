"""Durable Windows save intents and a resumable, file-only sender."""

from __future__ import annotations

import hashlib
import json
import os
import sqlite3
import threading
import time
import uuid
from collections.abc import Callable
from contextlib import contextmanager
from datetime import timedelta
from pathlib import Path
from typing import BinaryIO, Iterator

from . import ingest_wire as wire


def signature(info: os.stat_result) -> str:
    return f"{info.st_dev}/{info.st_ino}/{info.st_size}/{info.st_mtime_ns}/{info.st_ctime_ns}"


def recordings(folder: Path) -> dict[Path, str]:
    files = {}
    for path in folder.iterdir():
        if path.suffix.lower() != ".mkv":
            continue
        if path.is_symlink() or not path.is_file():
            raise ValueError("bad_replay")
        files[path] = signature(path.stat())
    return files


@contextmanager
def closed_file(path: Path, expected: str) -> Iterator[BinaryIO]:
    if path.is_symlink():
        raise ValueError("bad_replay")
    if os.name == "nt":
        import ctypes
        import msvcrt
        from ctypes import wintypes

        create = ctypes.WinDLL("kernel32", use_last_error=True).CreateFileW
        create.argtypes = (wintypes.LPCWSTR, wintypes.DWORD, wintypes.DWORD, wintypes.LPVOID,
                           wintypes.DWORD, wintypes.DWORD, wintypes.HANDLE)
        create.restype = wintypes.HANDLE
        handle = create(str(path), 0x80000000, 1, None, 3, 0x08000000, None)
        if handle == wintypes.HANDLE(-1).value:
            raise ctypes.WinError(ctypes.get_last_error())
        file = os.fdopen(msvcrt.open_osfhandle(handle, os.O_RDONLY | os.O_BINARY), "rb")
    else:
        file = path.open("rb")
    with file:
        if signature(os.fstat(file.fileno())) != expected:
            raise ValueError("replay_changed")
        yield file
        if signature(os.fstat(file.fileno())) != expected:
            raise ValueError("replay_changed")


class Queue:
    def __init__(self, state: Path, folder: Path, device: str, tracks: dict):
        if not wire.KEY.fullmatch(f"{device}_{'0'*32}"):
            raise ValueError("bad_device")
        wire.validate_tracks(tracks)
        self.device, self.tracks = device, tracks
        self.folder = folder.resolve(strict=True)
        state.mkdir(parents=True, exist_ok=True)
        self.lock = threading.RLock()
        self.db = sqlite3.connect(state / "queue.sqlite", check_same_thread=False)
        self.db.row_factory = sqlite3.Row
        self.db.execute("""CREATE TABLE IF NOT EXISTS saves (
            key TEXT PRIMARY KEY, requested TEXT, tick REAL NOT NULL, status TEXT NOT NULL,
            path TEXT, signature TEXT, receipt TEXT, plan TEXT)""")
        with self.db:
            if self.db.execute("SELECT 1 FROM saves WHERE key NOT GLOB ?", (device + "_*",)).fetchone():
                raise ValueError("changed_device")
            self.db.execute("UPDATE saves SET status='review' WHERE status='saving'")
        self.scanned = False
        self.busy = False
        self.previous: dict[Path, str] = {}

    def close(self) -> None:
        self.db.close()

    def _new(self, status: str, path: Path | None = None, sig: str | None = None) -> str:
        key = f"{self.device}_{uuid.uuid4().hex}"
        at = wire.utc() if path is None else None
        self.db.execute("INSERT INTO saves VALUES (?,?,?,?,?,?,NULL,NULL)",
                        (key, at, time.monotonic(), status, str(path) if path else None, sig))
        return key

    def outstanding(self) -> list[dict]:
        with self.lock:
            return [dict(row) for row in self.db.execute(
                "SELECT * FROM saves WHERE status NOT IN ('accepted','cancelled') ORDER BY rowid")]

    def status(self) -> str:
        with self.lock:
            states = {row["status"] for row in self.outstanding()}
            if "saving" in states:
                return "saving"
            if "review" in states:
                return "review"
            if not self.scanned or self.busy:
                return "scanning"
            if states:
                return "upload"
            if self.db.execute("SELECT 1 FROM saves WHERE status='accepted'").fetchone():
                return "safe"
            return "idle"

    def scan(self) -> None:
        with self.lock, self.db:
            self.scanned = False
            if self.busy:
                return
            current = recordings(self.folder)
            known = self.db.execute("SELECT path, signature FROM saves WHERE path IS NOT NULL")
            seen = {tuple(row) for row in known}
            for path, sig in self.previous.items():
                if path not in current and (str(path), sig) not in seen:
                    self._new("review", path, sig)
            for path, sig in current.items():
                if (str(path), sig) in seen:
                    continue
                if self.previous.get(path) != sig:
                    continue
                try:
                    with closed_file(path, sig):
                        pass
                except (OSError, ValueError):
                    continue
                self._new("upload", path, sig)
                seen.add((str(path), sig))
            self.previous = current
            self.scanned = all((str(p), s) in seen for p, s in current.items())

    def press(self) -> str:
        with self.lock, self.db:
            status = "review" if self.busy else "saving"
            key = self._new(status)
            self.busy = True
            self.scanned = False
            return key

    def save(self, key: str, request: Callable[[], Path]) -> bool:
        with self.lock:
            row = self.db.execute("SELECT * FROM saves WHERE key=?", (key,)).fetchone()
            if row["status"] != "saving":
                return False
        try:
            before = recordings(self.folder)
            if time.monotonic() - row["tick"] > 2:
                return False
            path = request()
            if not path.is_absolute() or path.is_symlink():
                return False
            path = path.resolve(strict=True)
            after = recordings(self.folder)
            changed = {p for p in after if before.get(p) != after[p]}
            if changed != {path} or path in before:
                return False
            with closed_file(path, after[path]):
                pass
            with self.lock, self.db:
                self.db.execute("UPDATE saves SET status='upload',path=?,signature=? WHERE key=?",
                                (str(path), after[path], key))
            return True
        finally:
            with self.lock, self.db:
                self.db.execute("UPDATE saves SET status='review' WHERE key=? AND status='saving'", (key,))
                self.busy = False

    def missing(self, key: str) -> None:
        with self.lock, self.db:
            self.db.execute("UPDATE saves SET status='review' WHERE key=? AND status='upload'", (key,))

    def resolve(self, key: str) -> None:
        with self.lock, self.db:
            self.db.execute("UPDATE saves SET status='cancel' WHERE key=? AND status='review'", (key,))

    def remember(self, key: str, plan: dict) -> None:
        with self.lock, self.db:
            self.db.execute("UPDATE saves SET plan=? WHERE key=?", (json.dumps(plan), key))

    def finish(self, key: str, answer: dict | None) -> None:
        with self.lock, self.db:
            self.scanned = False
            if answer is None:
                self.db.execute("UPDATE saves SET status='cancelled' WHERE key=? AND status='cancel'", (key,))
            else:
                self.db.execute("UPDATE saves SET status='accepted', receipt=? WHERE key=? AND status='upload'",
                                (json.dumps(answer), key))


class Sender:
    def __init__(self, queue: Queue, drop: Path, replies: Path):
        self.queue, self.drop, self.replies = queue, drop, replies
        self.sent: dict[str, tuple[str, str, float]] = {}
        self.clocks: dict[str, dict] = {}

    def _clock(self, key: str, who: dict, cancelled: bool) -> dict:
        if key not in self.sent or cancelled:
            nonce, now, tick = uuid.uuid4().hex, wire.utc(), time.monotonic()
            wire.publish(self.drop / f"{key}.pending.json", dict(who, nonce=nonce, cancelled=cancelled))
            self.sent[key] = nonce, now, tick
        if key in self.clocks:
            return self.clocks[key]
        nonce, now, tick = self.sent[key]
        ack = self.replies / f"{key}.ack.json"
        if ack.exists():
            answer = wire.read_json(ack)
            if answer.get("nonce") == nonce:
                elapsed = time.monotonic() - tick
                middle = wire.timestamp(now) + timedelta(seconds=elapsed / 2)
                delta = wire.timestamp(answer["received"]) - middle
                self.clocks[key] = dict(clock_offset_ms=round(delta.total_seconds() * 1000),
                                        clock_uncertainty_ms=round(elapsed * 500))
                return self.clocks[key]
        return {}

    def _plan(self, row: dict, who: dict, file: BinaryIO) -> dict:
        if row["plan"]:
            return json.loads(row["plan"])
        size = os.fstat(file.fileno()).st_size
        if not 0 < size <= wire.LIMIT:
            raise ValueError("bad_size")
        blocks, digest = [], hashlib.sha256()
        while data := file.read(wire.BLOCK):
            blocks.append(wire.block_digest(data))
            digest.update(data)
        item = dict(who, blocks=blocks, bytes=size, sha256=digest.hexdigest(), tracks=self.queue.tracks)
        self.queue.remember(row["key"], item)
        return item

    def send(self, row: dict) -> str:
        key, status = row["key"], row["status"]
        device, cid = key.split("_")
        who = dict(device_id=device, capture_id=cid, requested_at=row["requested"])
        clock = self._clock(key, who, status == "cancel")
        if status == "cancel":
            self.queue.finish(key, None)
            self.sent.pop(key, None)
            self.clocks.pop(key, None)
            return "cancelled"
        if status != "upload":
            return status
        answer = self.replies / f"{key}.receipt.json"
        if answer.exists() and row["plan"]:
            reply = wire.read_json(answer)
            wire.timestamp(reply["stored_at"])
            if reply != wire.receipt(dict(json.loads(row["plan"]), stored_at=reply["stored_at"])):
                raise ValueError("receipt_mismatch")
            self.queue.finish(key, reply)
            self.sent.pop(key, None)
            self.clocks.pop(key, None)
            return "accepted"
        commit = self.drop / f"{key}.ready.json"
        failure = self.replies / f"{key}.error.json"
        if commit.exists() and not failure.exists():
            return "checking"
        path = Path(row["path"])
        if not path.exists() or signature(path.stat()) != row["signature"]:
            self.queue.missing(key)
            return "review"
        with closed_file(path, row["signature"]) as file:
            plan = self._plan(row, who, file)
            wire.publish(self.drop / f"{key}.plan.json", plan)
            progress = self.replies / f"{key}.progress.json"
            verified = wire.read_json(progress) if progress.exists() else {}
            for i, digest in enumerate(plan["blocks"]):
                if not clock:
                    clock = self._clock(key, who, False)
                path = self.drop / f"{key}.{i}.part"
                if verified.get(str(i), [None])[0] == digest and path.exists():
                    continue
                file.seek(i * wire.BLOCK)
                data = file.read(wire.BLOCK)
                if wire.block_digest(data) != digest:
                    raise ValueError("replay_changed")
                wire.publish(path, data)
        if not clock:
            clock = self._clock(key, who, False)
        if not clock and time.monotonic() - self.sent[key][2] < 5:
            return "upload"
        if not clock:
            clock = dict(clock_offset_ms=None, clock_uncertainty_ms=None)
        wire.publish(commit, dict(who, sha256=plan["sha256"], **clock))
        return "rejected" if failure.exists() else "checking"
