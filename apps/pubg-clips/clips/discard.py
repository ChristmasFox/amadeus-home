"""Receiver side of an authenticated, repeatable manual discard."""
import fcntl
import json
import os
import re

from . import ingest_wire as wire


def process(state, db, drop, replies, key, folder, *, staging=None):
    request = drop / f"{key}.discard.json"
    secret = wire.read_regular(state / "discard.key", 32)
    msg = wire.read_json(request)
    if not key.startswith("gaming_") or not wire.authenticated(secret, key, msg, "discard"):
        raise ValueError("unsigned_discard")
    answer = replies / f"{key}.discarded.json"
    nonce = msg["nonce"]
    if answer.exists() and wire.read_json(answer).get("nonce") == nonce:
        request.unlink(missing_ok=True)
        return
    with (state / "render.lock").open("a") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            return
        row = db.execute("SELECT item FROM library WHERE id=?", (key,)).fetchone()
        if folder.is_symlink():
            raise ValueError("unsafe_folder")
        if os.path.lexists(folder / "KEEP"):
            wire.publish(answer, wire.removal(secret, key, nonce, "protected"), shared=True)
            request.unlink(missing_ok=True)
            return
        original = folder / "original.mkv"
        manifest = folder / "manifest.json"
        if folder.exists() and (os.path.lexists(original) or os.path.lexists(manifest)):
            item = wire.read_json(manifest)
            wire.identity(key, item)
            if row and json.loads(row[0]) != item:
                raise ValueError("manifest_changed")
            if original.is_symlink() or (original.exists() and original.stat().st_size != item["bytes"]):
                raise ValueError("original_changed")
        # Commit exclusion first. A retry completes any interrupted file operations.
        with db:
            db.execute("INSERT OR IGNORE INTO retired VALUES (?,?)", (key, wire.utc()))
            db.execute("DELETE FROM incoming WHERE id=?", (key,))
        original.unlink(missing_ok=True)
        manifest.unlink(missing_ok=True)
        if folder.is_dir() and not any(folder.iterdir()):
            folder.rmdir()
        for path in drop.glob(f"{key}.*"):
            if re.fullmatch(r"(?:[0-9]+\.part|(?:pending|ready|plan)\.json)", path.name[len(key)+1:]):
                path.unlink(missing_ok=True)
        if staging and (staging / key).is_dir() and not (staging / key).is_symlink():
            parts = staging / key
            for path in parts.glob(f"{key}.*.part"):
                if re.fullmatch(r"[0-9]+\.part", path.name[len(key)+1:]):
                    path.unlink(missing_ok=True)
            if not any(parts.iterdir()):
                parts.rmdir()
        archived = wire.archive_folder(drop.parent, key)
        for path in archived.glob(f"{key}.*"):
            if re.fullmatch(r"(?:[0-9]+\.part|(?:pending|ready|plan)\.json)", path.name[len(key)+1:]):
                path.unlink(missing_ok=True)
        for label in ("release", "receipt", "progress", "error", "ack"):
            name = f"{key}.{label}.json"
            (replies / name).unlink(missing_ok=True)
            (wire.archive_folder(replies, key) / name).unlink(missing_ok=True)
        wire.publish(answer, wire.removal(secret, key, nonce, "discarded"), shared=True)
        request.unlink(missing_ok=True)
