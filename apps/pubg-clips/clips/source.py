"""Measure OBS picture boundaries separately from the audio and container tails."""

import hashlib
import json
import math
import subprocess
from fractions import Fraction
from pathlib import Path

from . import ingest_wire, sound


def digest(path: Path) -> str:
    with path.open("rb") as handle:
        return hashlib.file_digest(handle, "sha256").hexdigest()


def _probe(path: Path, *options: str) -> bytes:
    return subprocess.check_output([
        "ffprobe", "-v", "error", "-protocol_whitelist", "file", "-f", "matroska",
        "-select_streams", "v:0", *options, str(path)
    ], stderr=subprocess.DEVNULL, timeout=90)


def picture(path: Path) -> dict:
    meta = json.loads(_probe(path, "-show_entries", "format=start_time:stream=avg_frame_rate",
                             "-of", "json"))
    rate = Fraction(meta["streams"][0]["avg_frame_rate"])
    times = _probe(path, "-show_entries", "packet=pts_time,duration_time", "-of", "csv=p=0")
    first = math.inf
    last = -math.inf
    # OBS writes Matroska in milliseconds. The last 60 Hz packet may say 16 ms.
    for packet in times.splitlines():
        pts, length, *_ = packet.split(b",")
        stamp = float(pts)
        span = float(length) if length != b"N/A" else 0
        if rate > 0 and abs(span - 1 / rate) <= .0011:
            span = 1 / rate
        if not span and rate > 0:
            span = 1 / rate
        first = min(first, stamp)
        last = max(last, stamp + span)
    offset = first - float(meta["format"]["start_time"])
    seconds = last - first
    if not 0 < seconds <= 3601 or not -.001 <= offset < 3600:
        raise ValueError("invalid_video_clock")
    frames = math.floor((seconds + .0006) * 60)
    if frames < 1:
        raise ValueError("short_video")
    return {"duration": frames / 60, "video_offset": max(0, offset)}


def signature(source: dict) -> str:
    path = Path(source["path"])
    info = path.stat()
    if path.is_symlink() or info.st_size != source["bytes"]:
        raise ValueError("original_unavailable")
    stamp = [source["sha256"], source["tracks"], info.st_dev, info.st_ino,
             info.st_size, info.st_ctime_ns, info.st_mtime_ns]
    return hashlib.sha256(json.dumps(stamp, sort_keys=True).encode()).hexdigest()


def analyse(state: Path, source: dict) -> dict:
    path = Path(source["path"])
    key = signature(source)
    cache = state / "measurements"
    cache.mkdir(parents=True, exist_ok=True, mode=0o700)
    entry = cache / (key + ".json")
    if entry.is_file():
        return {**source, **ingest_wire.read_json(entry), "signature": key}
    if digest(path) != source["sha256"]:
        raise ValueError("checksum_mismatch")
    facts = picture(path)
    facts["speech"] = sound.activity({**source, **facts})
    if signature(source) != key:
        raise ValueError("original_changed")
    ingest_wire.publish(entry, facts)
    return {**source, **facts, "signature": key}
