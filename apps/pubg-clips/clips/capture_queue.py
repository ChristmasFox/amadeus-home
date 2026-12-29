"""Durable Windows save intents and a resumable, file-only sender."""

from __future__ import annotations

import hashlib
import json
import logging
from logging.handlers import RotatingFileHandler
import os
import shutil
import sqlite3
import subprocess
import threading
import time
import uuid
from collections.abc import Callable, Iterator
from contextlib import contextmanager
from dataclasses import dataclass
from datetime import timedelta
from pathlib import Path
from typing import BinaryIO

from . import ingest_wire as wire


def signature(info: os.stat_result) -> str:
    stamp = info.st_ctime_ns
    if os.name == "nt" and hasattr(info, "st_birthtime_ns"):
        stamp = info.st_birthtime_ns
    return f"{info.st_dev}/{info.st_ino}/{info.st_size}/{info.st_mtime_ns}/{stamp}"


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


@dataclass(frozen=True)
class Transfer:
    key: str
    name: str
    phase: str
    sent: int
    total: int
    stored: str | None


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
        self.secret = state / "discard.key"
        self.db.row_factory = sqlite3.Row
        self.db.execute("CREATE TABLE IF NOT EXISTS discards (key TEXT PRIMARY KEY, nonce TEXT NOT NULL)")
        self.db.execute("""CREATE TABLE IF NOT EXISTS saves (
            key TEXT PRIMARY KEY, requested TEXT, tick REAL NOT NULL, status TEXT NOT NULL,
            path TEXT, signature TEXT, receipt TEXT, plan TEXT)""")
        with self.db:
            if self.db.execute("SELECT 1 FROM saves WHERE key NOT GLOB ?", (device + "_*",)).fetchone():
                raise ValueError("changed_device")
            self.db.execute("UPDATE saves SET status='review' WHERE status='saving'")
            self.db.execute("DELETE FROM discards WHERE key IN (SELECT key FROM saves WHERE status='review')")
        self.scanned = False
        self.busy = False
        self.live: dict[str, tuple[str, int, float | None]] = {}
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
                "SELECT * FROM saves "
                "WHERE status NOT IN ('accepted','cancelled') ORDER BY rowid")]

    def progress(self, key: str, phase: str, sent: int | None = None) -> None:
        with self.lock:
            previous, count, failed = self.live.get(key, ("queued", 0, None))
            if phase == "connecting" and previous != "queued":
                return
            if phase == "offline" and failed is None:
                failed = time.monotonic()
            elif phase in {"sending", "checking", "rejected"}:
                failed = None
            self.live[key] = phase, count if sent is None else sent, failed

    def _display(self, key: str) -> tuple[str, int]:
        phase, sent, failed = self.live.get(key, ("queued", 0, None))
        if phase == "offline" and failed is not None and time.monotonic() - failed < 15:
            phase = "connecting"
        return phase, sent

    def transfers(self) -> list[Transfer]:
        with self.lock:
            fields = "SELECT key, path, requested, signature, status, receipt FROM saves "
            rows = self.db.execute(fields + "WHERE status NOT IN ('accepted','cancelled') ORDER BY rowid").fetchall()
            rows.extend(self.db.execute(fields + "WHERE status='accepted' ORDER BY rowid DESC LIMIT 50"))
            result = []
            for row in rows:
                key, path, requested, sig, phase, receipt = row
                name = Path(path).name if path else requested or "未匹配回放"
                total = int(sig.split("/")[2]) if sig else 0
                sent = total if phase == "accepted" else 0
                if phase == "upload":
                    phase, sent = self._display(key)
                stored = json.loads(receipt)["stored_at"] if receipt else None
                result.append(Transfer(key, name, phase, sent, total, stored))
            return result

    def status(self) -> str:
        with self.lock:
            rows = self.outstanding()
            states = {row["status"] for row in rows}
            if "saving" in states:
                return "saving"
            if "review" in states:
                return "review"
            if not self.scanned or self.busy:
                return "scanning"
            phases = {self._display(row["key"])[0] for row in rows}
            for phase in ("rejected", "offline", "connecting"):
                if phase in phases:
                    return phase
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

    def latest_press(self):
        with self.lock:
            row = self.db.execute("SELECT * FROM saves WHERE requested IS NOT NULL ORDER BY rowid DESC LIMIT 1").fetchone()
            if row and row["status"] in ("saving", "upload", "accepted"):
                age = (wire.timestamp(wire.utc()) - wire.timestamp(row["requested"])).total_seconds()
                if 0 <= age <= 300:
                    return dict(row)

    def discard(self, keys):
        with self.lock, self.db:
            if not self.secret.is_file():
                raise ValueError("unpaired")
            for key in keys:
                row = self.db.execute("SELECT * FROM saves WHERE key=?", (key,)).fetchone()
                if not row or row["status"] not in ("saving", "upload", "accepted"):
                    raise ValueError("not_removable")
                if row["path"] and os.path.lexists(row["path"] + ".keep"):
                    raise ValueError("protected")
                self.db.execute("INSERT INTO discards VALUES (?,?)", (key, uuid.uuid4().hex))
                self.db.execute("UPDATE saves SET status='deleting' WHERE key=? AND status!='saving'", (key,))
                self.live.pop(key, None)

    def deleting(self, key):
        with self.lock:
            return bool(self.db.execute("SELECT 1 FROM discards WHERE key=?", (key,)).fetchone())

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
                self.db.execute("UPDATE saves SET status=CASE WHEN key IN (SELECT key FROM discards) THEN 'deleting' ELSE 'upload' END,path=?,signature=? WHERE key=?",
                                (str(path), after[path], key))
            return True
        finally:
            with self.lock, self.db:
                self.db.execute("UPDATE saves SET status='review' WHERE key=? AND status='saving'", (key,))
                self.db.execute("DELETE FROM discards WHERE key=? AND key IN (SELECT key FROM saves WHERE status='review')", (key,))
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
            self.live.pop(key, None)
            if answer is None:
                self.db.execute("UPDATE saves SET status='cancelled' WHERE key=? AND status='cancel'", (key,))
            else:
                self.db.execute("UPDATE saves SET status='accepted', receipt=? WHERE key=? AND status='upload'",
                                (json.dumps(answer), key))


def _identity(row: dict) -> dict:
    device, cid = row["key"].split("_")
    return {"device_id": device, "capture_id": cid, "requested_at": row["requested"]}


@dataclass
class Handshake:
    nonce: str
    sent_at: str
    tick: float
    issue: str | None
    retried: bool
    clock: dict | None = None


class Sender:
    def __init__(self, queue: Queue, drop: Path, replies: Path, *, staging: Path | None = None,
                 check_route: Callable[[], None] | None = None):
        self.queue, self.drop, self.replies = queue, drop, replies
        self.check_route = check_route
        self.staging = staging
        self.calibration = None
        self.sent: dict[str, Handshake] = {}
        self.staged: dict[str, str] = {}
        self.next_poll = self.next_route = 0.0
        self.phase = "start"
        self.log = logging.Logger("avalon.transfer")
        handler = RotatingFileHandler(queue.secret.parent / "transfer.log", maxBytes=262144,
                                      backupCount=2, encoding="utf-8", delay=True)
        handler.setFormatter(logging.Formatter("%(asctime)s %(message)s"))
        self.log.addHandler(handler)

    def _diagnose(self, row, error):
        # Never log commands, SMB paths, filenames or the exception string.
        try:
            self.log.warning("capture=%s stage=%s error=%s winerror=%s errno=%s exit=%s", row["key"][-8:],
                             self.phase, type(error).__name__, getattr(error, "winerror", None),
                             getattr(error, "errno", None), getattr(error, "returncode", None))
        except OSError:
            pass
        finally:
            self.log.handlers[0].close()

    def _clock(self, row: dict) -> dict:
        key = row["key"]
        cancelled = row["status"] == "cancel"
        if cancelled or row["status"] == "review":
            issue = "obs_failed" if row["path"] is None else "source_invalid"
        else:
            issue = None
        handshake = self.sent.get(key)
        retry = bool(handshake and not handshake.clock and not handshake.retried
                     and time.monotonic() - handshake.tick > 2)
        if not handshake or handshake.issue != issue or cancelled or retry:
            handshake = Handshake(uuid.uuid4().hex, wire.utc(), time.monotonic(), issue, retry)
            request = dict(_identity(row), nonce=handshake.nonce, cancelled=cancelled)
            if issue:
                request["issue"] = issue
            self.phase = "intent"
            wire.publish(self.drop / f"{key}.pending.json", request)
            self.sent[key] = handshake
        if not handshake.clock and not cancelled:
            self.phase = "clock_ack"
            ack = self.replies / f"{key}.ack.json"
            if ack.exists():
                answer = wire.read_json(ack)
                if answer.get("nonce") == handshake.nonce:
                    elapsed = time.monotonic() - handshake.tick
                    middle = wire.timestamp(handshake.sent_at) + timedelta(seconds=elapsed / 2)
                    delta = wire.timestamp(answer["received"]) - middle
                    handshake.clock = {
                        "clock_offset_ms": round(delta.total_seconds() * 1000),
                        "clock_uncertainty_ms": round(elapsed * 500),
                    }
        return _calibrated(self.calibration, row["requested"], handshake.clock or {})

    def _poll(self) -> None:
        phase = self.phase
        now = time.monotonic()
        if self.check_route and now >= self.next_route:
            self.phase = "route"
            self.check_route()
            self.next_route = time.monotonic() + 15
        if now >= self.next_poll:
            for item in self.queue.outstanding():
                if item["status"] not in ("cancel", "deleting"):
                    self._clock(item)
            self.next_poll = time.monotonic() + 0.3
        self.phase = phase

    def _plan(self, row: dict, file: BinaryIO) -> dict:
        if row["plan"]:
            return json.loads(row["plan"])
        size = os.fstat(file.fileno()).st_size
        if not 0 < size <= wire.LIMIT:
            raise ValueError("bad_size")
        blocks, digest = [], hashlib.sha256()
        while data := file.read(wire.BLOCK):
            self._poll()
            blocks.append(wire.block_digest(data))
            digest.update(data)
        item = dict(_identity(row), blocks=blocks, bytes=size, sha256=digest.hexdigest(), tracks=self.queue.tracks)
        self.queue.remember(row["key"], item)
        return item

    def send(self, row: dict) -> str:
        try:
            if row["status"] == "upload":
                self.queue.progress(row["key"], "connecting")
            self.phase = "poll"
            self._poll()
            result = self._send(row)
            if result == "rejected":
                self.queue.progress(row["key"], result)
            return result
        except (ValueError, KeyError, TypeError, IndexError) as error:
            self._diagnose(row, error)
            if str(error) in {"replay_changed", "bad_size", "bad_replay"}:
                self.queue.missing(row["key"])
            self.queue.progress(row["key"], "rejected")
            raise
        except (OSError, subprocess.SubprocessError) as error:
            self._diagnose(row, error)
            self.next_route = 0.0
            self.staged.clear()
            self.queue.progress(row["key"], "offline")
            raise

    def _discard(self, row):
        key = row["key"]
        with self.queue.lock:
            nonce, = self.queue.db.execute("SELECT nonce FROM discards WHERE key=?", (key,)).fetchone()
        secret = wire.read_regular(self.queue.secret, 32)
        request = self.drop / f"{key}.discard.json"
        answer = self.replies / f"{key}.discarded.json"
        path = Path(row["path"])
        if path.parent != self.queue.folder or path.suffix.lower() != ".mkv":
            raise ValueError("unsafe_recording")
        msg = wire.read_json(answer) if answer.exists() else {}
        kept = os.path.lexists(str(path) + ".keep")
        if msg.get("nonce") != nonce:
            if not kept:
                payload = wire.removal(secret, key, nonce, "discard")
                if not request.exists() or wire.read_json(request) != payload:
                    wire.publish(request, payload)
                return "deleting"
            if request.exists():
                return "deleting"
            protected = True
        else:
            protected = wire.authenticated(secret, key, msg, "protected")
            if not protected and not wire.authenticated(secret, key, msg, "discarded"):
                raise ValueError("invalid_discard_reply")
        with self.queue.lock, self.queue.db:
            if not protected and not kept and os.path.lexists(path):
                if not path.is_symlink() and signature(path.stat()) == row["signature"]:
                    path.unlink()
            status = ("accepted" if row["receipt"] else "upload") if protected else "cancelled"
            self.queue.db.execute("UPDATE saves SET status=? WHERE key=?", (status, key))
            self.queue.db.execute("DELETE FROM discards WHERE key=?", (key,))
            self.queue.live.pop(key, None)
            self.sent.pop(key, None)
            self.staged.pop(key, None)
        return "protected" if protected else "discarded"

    def _send(self, row: dict) -> str:
        key, status = row["key"], row["status"]
        if status == "deleting":
            return self._discard(row)
        if self.queue.deleting(key) and status == "upload":
            return "deleting"
        clock = self._clock(row)
        if status == "cancel":
            self.queue.finish(key, None)
            self.sent.pop(key, None)
            self.staged.pop(key, None)
            return "cancelled"
        if status != "upload":
            return status
        self.phase = "receipt"
        answer = wire.reply_path(self.replies, key, "receipt")
        if answer.exists() and row["plan"]:
            reply = wire.read_json(answer)
            wire.timestamp(reply["stored_at"])
            if reply != wire.receipt(dict(json.loads(row["plan"]), stored_at=reply["stored_at"])):
                raise ValueError("receipt_mismatch")
            self.queue.finish(key, reply)
            self.sent.pop(key, None)
            self.staged.pop(key, None)
            return "accepted"
        commit = self.drop / f"{key}.ready.json"
        failure = self.replies / f"{key}.error.json"
        if commit.exists() and not failure.exists():
            self.queue.progress(key, "checking", int(row["signature"].split("/")[2]))
            return "checking"
        path = Path(row["path"])
        if not path.exists() or signature(path.stat()) != row["signature"]:
            self.queue.missing(key)
            return "review"
        if key not in self.staged:
            self.staged[key] = self._stage(row, path)
        self._poll()
        if self.queue.deleting(key):
            self.staged.pop(key, None)
            return "deleting"
        if not clock:
            clock = self._clock(row)
        if not clock and time.monotonic() - self.sent[key].tick < 5:
            return "upload"
        if not clock:
            clock = {"clock_offset_ms": None, "clock_uncertainty_ms": None}
        self.phase = "commit"
        wire.publish(commit, dict(_identity(row), sha256=self.staged[key], **clock))
        del self.staged[key]
        return "rejected" if failure.exists() else "checking"

    def _part_folder(self, key, size):
        if not self.staging:
            return self.drop
        # One sender per desktop. Reserve space for the entire remaining upload.
        root = self.staging
        folder = root / key
        if not wire.KEY.fullmatch(key) or root.is_symlink() or folder.is_symlink():
            raise ValueError("unsafe_staging")
        used = own = 0
        for group in root.iterdir():
            if group.is_symlink():
                raise ValueError("unsafe_staging")
            if not group.is_dir():
                used += group.stat().st_size
                continue
            for part in group.iterdir():
                length = part.lstat().st_size
                used += length
                if group == folder and part.name.startswith(key + ".") and part.suffix == ".part":
                    own += length
        needed = max(0, size - own) + wire.BLOCK
        if used + needed > 10 << 30 or shutil.disk_usage(root).free < (30 << 30) + needed:
            raise OSError("low_space")
        folder.mkdir(exist_ok=True)
        return folder

    def _stage(self, row: dict, path: Path) -> str:
        key = row["key"]
        self.queue.progress(key, "preparing")
        self.phase = "local_read"
        with closed_file(path, row["signature"]) as file:
            plan = self._plan(row, file)
            parts = self._part_folder(key, plan["bytes"])
            self.phase = "plan"
            wire.publish(self.drop / f"{key}.plan.json", plan)
            self.phase = "progress"
            progress = self.replies / f"{key}.progress.json"
            verified = wire.read_json(progress) if progress.exists() else {}
            for i, digest in enumerate(plan["blocks"]):
                self._poll()
                if self.queue.deleting(key):
                    return ""
                self.phase = f"block_{i}"
                part = parts / f"{key}.{i}.part"
                if verified.get(str(i), [None])[0] != digest or not part.exists():
                    file.seek(i * wire.BLOCK)
                    data = file.read(wire.BLOCK)
                    if wire.block_digest(data) != digest:
                        raise ValueError("replay_changed")
                    wire.publish(part, data)
                self.queue.progress(key, "sending", min((i + 1) * wire.BLOCK, plan["bytes"]))
            self.queue.progress(key, "checking")
        return plan["sha256"]


def _sample(drop):
    # Query the server's creation timestamp on an exclusive, delete-on-close
    # handle. This bypasses the receiver's polling and the bulk upload queue.
    path = drop / (".clock-" + uuid.uuid4().hex)
    start = time.monotonic()
    wall = time.time()
    fd = os.open(path, os.O_CREAT | os.O_EXCL | os.O_RDWR | os.O_TEMPORARY)
    try:
        stat = os.fstat(fd)
        created = getattr(stat, "st_birthtime", stat.st_ctime)
        elapsed = time.monotonic() - start
        if abs(time.time() - wall - elapsed) > .01:
            raise ValueError("clock_step")
        return elapsed, (created - wall - elapsed / 2) * 1000
    finally:
        os.close(fd)


def _best(samples):
    fast = sorted((dt, delta) for dt, delta in samples if 0 <= dt <= .1)
    if len(fast) < 3:
        return None
    dt, offset = fast[0]
    spread = max(abs(x - offset) for _, x in fast[:3])
    # Include timestamp resolution, jitter and oscillator drift until refresh.
    error = round(dt * 500 + spread) + 45
    if error > 100 or abs(offset) + error > 3000:
        return None
    return round(offset), error


def measure_loop(sender, finished):
    while not finished.is_set():
        try:
            sender.check_route()
            samples = []
            for _ in range(5):
                samples.append(_sample(sender.drop))
                if finished.wait(.12):
                    return
            best = _best(samples)
            if best:
                sender.calibration = (time.monotonic(), time.time(), *best)
                sender.log.info("clock offset_ms=%d uncertainty_ms=%d", *best)
        except (OSError, ValueError, subprocess.SubprocessError):
            pass
        finished.wait(120)


def _calibrated(sample, requested, fallback):
    if not sample or not requested:
        return fallback
    tick, wall, offset, error = sample
    age = time.monotonic() - tick
    capture = wire.timestamp(requested).timestamp()
    if (not 0 <= age <= 150 or abs(time.time() - wall - age) > .04
            or not wall - 3 <= capture <= wall + 150):
        return fallback
    if fallback and abs(fallback["clock_offset_ms"] - offset) > fallback["clock_uncertainty_ms"] + error:
        return fallback
    return dict(clock_offset_ms=offset, clock_uncertainty_ms=error)
