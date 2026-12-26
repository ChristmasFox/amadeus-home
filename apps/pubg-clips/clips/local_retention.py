"""Tray-side cleanup. A local receipt by itself never authorizes deletion."""
import hashlib
import json
import os
import sqlite3
import subprocess
from datetime import UTC, datetime, timedelta
from pathlib import Path

from . import ingest_wire as wire
from .capture_queue import closed_file, signature


def _eligible(row, queue, replies, now, apply):
    key = row["key"]
    path = Path(row["path"])
    keep = path.with_name(path.name + ".keep")
    if (not wire.KEY.fullmatch(key) or path.parent != queue.folder or path.suffix.lower() != ".mkv"
            or not path.exists() or os.path.lexists(keep) or path.is_symlink()):
        return False
    receipt = json.loads(row["receipt"])
    if now - wire.timestamp(receipt["stored_at"]) < timedelta(hours=24):
        return False
    plan = wire.plan(key, json.loads(row["plan"]))
    if wire.receipt(dict(plan, stored_at=receipt["stored_at"])) != receipt:
        raise ValueError("receipt_mismatch")
    permit = wire.reply_path(replies, key, "release")
    try:
        approved = wire.read_json(permit)
    except FileNotFoundError:
        return False
    if approved != receipt or wire.read_json(wire.reply_path(replies, key, "receipt")) != receipt:
        raise ValueError("release_mismatch")
    if signature(path.stat()) != row["signature"]:
        return False
    with closed_file(path, row["signature"]) as stream:
        if hashlib.file_digest(stream, "sha256").hexdigest() != receipt["sha256"]:
            raise ValueError("replay_changed")
    if wire.read_json(permit) != receipt:
        return False
    with queue.lock:
        if queue.busy or os.path.lexists(keep) or path.is_symlink() or signature(path.stat()) != row["signature"]:
            return False
        if queue.db.execute("SELECT 1 FROM saves WHERE path=? AND status NOT IN ('accepted','cancelled')",
                            (str(path),)).fetchone():
            return False
        if apply:
            path.unlink()
    return True


def sweep(queue, replies, now, *, apply=False):
    with queue.lock:
        rows = queue.db.execute("""SELECT * FROM saves WHERE status='accepted'
                                   AND receipt IS NOT NULL AND plan IS NOT NULL AND path IS NOT NULL""").fetchall()
    stats = dict(files=0, errors=0)
    for row in rows:
        try:
            stats["files"] += int(_eligible(row, queue, replies, now, apply))
        except (OSError, ValueError, KeyError, TypeError, sqlite3.Error):
            stats["errors"] += 1
    return stats


def run(queue, sender, state, stop):
    while not stop.is_set():
        now = datetime.now(UTC)
        try:
            sender.check_route()
            stats = sweep(queue, sender.replies, now, apply=True)
            if stats["errors"]:
                wire.publish(sender.drop / "cleanup-failed.json", {"day": (now + timedelta(hours=8)).date().isoformat()})
            wire.publish(state / "retention.json", dict(stats, at=now.isoformat()))
        except (OSError, ValueError, TypeError, sqlite3.Error, subprocess.SubprocessError):
            pass
        stop.wait(900)
