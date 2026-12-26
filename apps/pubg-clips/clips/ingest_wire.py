"""Files shared by the Windows sender and the Avalon receiver."""

from __future__ import annotations

import hashlib
import json
import os
import re
import stat
import tempfile
import time
from datetime import UTC, datetime, timedelta
from pathlib import Path

BLOCK = 8 << 20
LIMIT = 8 << 30
JSON_LIMIT = 256 << 10
KEY = re.compile(r"([a-z][a-z0-9-]{0,31})_([a-f0-9]{32})")
NONCE = re.compile("[a-f0-9]{32}")
DIGEST = re.compile("[a-f0-9]{64}")
ROLES = {"mix", "game", "chat", "mic"}


def utc() -> str:
    return datetime.now(UTC).isoformat()


def timestamp(value: str) -> datetime:
    if not isinstance(value, str):
        raise TypeError("bad_time")
    parsed = datetime.fromisoformat(value)
    if parsed.utcoffset() != timedelta():
        raise ValueError("bad_time")
    return parsed


def validate_tracks(tracks: dict) -> None:
    if not isinstance(tracks, dict) or tracks.keys() - ROLES:
        raise ValueError("bad_tracks")
    if any(type(i) is not int or not 0 <= i < 6 for i in tracks.values()):
        raise ValueError("bad_tracks")
    if len(set(tracks.values())) != len(tracks):
        raise ValueError("bad_tracks")


def identity(key: str, data: dict) -> dict:
    device, cid = KEY.fullmatch(key).groups()
    if (device, cid) != (data.get("device_id"), data.get("capture_id")):
        raise ValueError("bad_id")
    requested = data["requested_at"]
    if requested is not None:
        timestamp(requested)
    return {"device_id": device, "capture_id": cid, "requested_at": requested}


def plan(key: str, data: dict) -> dict:
    item = identity(key, data)
    hashes, size = data["blocks"], data["bytes"]
    if type(size) is not int or not 0 < size <= LIMIT:
        raise ValueError("bad_size")
    if not isinstance(hashes, list) or len(hashes) != (size + BLOCK - 1) // BLOCK:
        raise ValueError("bad_blocks")
    if any(not isinstance(h, str) or not DIGEST.fullmatch(h) for h in [data["sha256"], *hashes]):
        raise ValueError("bad_hash")
    validate_tracks(data["tracks"])
    item.update(bytes=size, sha256=data["sha256"], blocks=hashes, tracks=data["tracks"])
    if data.keys() != item.keys():
        raise ValueError("bad_fields")
    return item


def timing(key: str, item: dict, done: dict) -> dict:
    if identity(key, done) != identity(key, item) or done["sha256"] != item["sha256"]:
        raise ValueError("bad_commit")
    if done.keys() != {"device_id", "capture_id", "requested_at", "sha256",
                       "clock_offset_ms", "clock_uncertainty_ms"}:
        raise ValueError("bad_fields")
    offset, uncertainty = done["clock_offset_ms"], done["clock_uncertainty_ms"]
    if offset is None and uncertainty is None:
        trusted = False
    elif type(offset) is int and type(uncertainty) is int and uncertainty >= 0:
        trusted = abs(offset) + uncertainty <= 3000 and item["requested_at"] is not None
    else:
        raise ValueError("bad_clock")
    return {"timing_trusted": trusted, "clock_offset_ms": offset, "clock_uncertainty_ms": uncertainty}


def _windows_regular(fd: int, limit: int) -> bool:
    """Some SMB servers reject Python fstat but support the legacy handle query."""
    import msvcrt
    import pywintypes
    import win32file

    handle = msvcrt.get_osfhandle(fd)
    try:
        if win32file.GetFileType(handle) != 1:  # FILE_TYPE_DISK
            return False
        attrs, _, _, _, _, high, low, links, *_ = win32file.GetFileInformationByHandle(handle)
    except pywintypes.error as exc:
        raise OSError("SMB metadata unavailable") from exc
    return (not attrs & (stat.FILE_ATTRIBUTE_DIRECTORY | stat.FILE_ATTRIBUTE_REPARSE_POINT)
            and links == 1 and high == 0 and 0 <= low <= limit)


def read_regular(path: Path, limit: int) -> bytes:
    flags = os.O_RDONLY | getattr(os, "O_BINARY", 0) | getattr(os, "O_NOFOLLOW", 0)
    # A Windows SMB lease can briefly prevent the Mac from opening a progress file.
    for attempt in range(6):
        try:
            fd = os.open(path, flags | getattr(os, "O_NONBLOCK", 0))
            break
        except BlockingIOError:
            if attempt == 5:
                raise
            time.sleep(0.05 * (attempt + 1))
    with os.fdopen(fd, "rb") as file:
        try:
            info = os.fstat(file.fileno())
        except OSError as exc:
            if getattr(exc, "winerror", None) != 50:  # ERROR_NOT_SUPPORTED
                raise
            valid = _windows_regular(file.fileno(), limit)
        else:
            valid = stat.S_ISREG(info.st_mode) and info.st_nlink == 1 and info.st_size <= limit
        if not valid:
            raise ValueError("bad_file")
        raw = file.read(limit + 1)
        if len(raw) > limit:
            raise ValueError("too_large")
        return raw


def read_json(path: Path) -> dict:
    data = json.loads(read_regular(path, JSON_LIMIT))
    if not isinstance(data, dict):
        raise TypeError("bad_json")
    return data


def publish(path: Path, payload: dict | bytes, *, shared: bool = False) -> None:
    data = payload if isinstance(payload, bytes) else json.dumps(payload).encode()
    fd, name = tempfile.mkstemp(dir=path.parent, prefix=".writing-")
    try:
        with os.fdopen(fd, "wb") as file:
            if shared:
                os.fchmod(fd, 0o640)
            file.write(data)
            file.flush()
            os.fsync(file.fileno())
        os.replace(name, path)
    finally:
        Path(name).unlink(missing_ok=True)


def receipt(item: dict) -> dict:
    return {field: item[field] for field in ("device_id", "capture_id", "bytes", "sha256", "stored_at")}


def block_digest(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def removal(secret: bytes, key: str, nonce: str, action: str) -> dict:
    """Bind requests and acknowledgements to a single capture, never a client path."""
    import hmac
    if len(secret) != 32 or not KEY.fullmatch(key) or not NONCE.fullmatch(nonce):
        raise ValueError("invalid_removal")
    data = f"avalon-v1/{action}/{key}/{nonce}".encode("ascii")
    return {"nonce": nonce, "action": action, "mac": hmac.digest(secret, data, "sha256").hex()}


def authenticated(secret: bytes, key: str, message: dict, action: str) -> bool:
    import hmac
    expected = removal(secret, key, message["nonce"], action)
    return message.get("action") == action and hmac.compare_digest(message["mac"], expected["mac"])


def archive_folder(root: Path, key: str, *, create=False) -> Path:
    """Keep each SMB directory small, even after years of receipts."""
    if not KEY.fullmatch(key):
        raise ValueError("invalid_key")
    folder = root
    for name in ("by-id", key[-2:], key):
        folder = folder / name
        if folder.is_symlink():
            raise ValueError("unsafe_archive")
        if create:
            folder.mkdir(mode=0o700, exist_ok=True)
    return folder


def reply_path(replies: Path, key: str, kind: str) -> Path:
    """Accept either layout while a completed recording is being filed."""
    name = f"{key}.{kind}.json"
    flat = replies / name
    if flat.exists():
        return flat
    folder = archive_folder(replies, key)
    return folder / name if folder.is_dir() else flat
