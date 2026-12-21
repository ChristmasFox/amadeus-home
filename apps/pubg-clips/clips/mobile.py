"""Make one private, size-bounded phone copy of an approved edition."""

import fcntl
import subprocess
import tempfile
from pathlib import Path

from . import director, ingest_wire, jobs, render, source
from .home import Home


def bitrate(frames: int, limit_mib: int) -> int:
    if type(limit_mib) is not int or not 1 <= limit_mib <= 100 or not 1 <= frames <= director.MAX_FRAMES:
        raise ValueError("invalid_mobile_limit")
    seconds = frames / director.FPS
    kbps = int((limit_mib << 20) * .94 * 8 / seconds / 1000) - 256
    if kbps < 1600:
        raise ValueError("budget_too_small")
    return min(3490, kbps)


def encode_hd(movie: Path, output: Path, kbps: int):
    """Preserve the daily 1080p60 master dimensions and original AAC mix."""
    subprocess.run([
        "ffmpeg", "-nostdin", "-v", "error", "-xerror", "-protocol_whitelist", "file",
        "-f", "mov", "-threads", "3", "-i", str(movie), "-map", "0:v:0", "-map", "0:a:0",
        "-map_metadata", "-1", "-c:v", "libx264", "-threads", "5", "-preset", "fast",
        "-b:v", f"{kbps}k", "-maxrate", "9600k", "-bufsize", "12000k", "-pix_fmt", "yuv420p",
        "-g", "120", "-c:a", "copy", "-movflags", "+faststart", str(output),
    ], check=True, timeout=1200, stderr=subprocess.DEVNULL)


def _encode(movie: Path, output: Path, kbps: int):
    args = ["ffmpeg", "-hide_banner", "-nostdin", "-xerror", "-v", "error",
            "-protocol_whitelist", "file", "-f", "mov", "-threads", "3", "-i", str(movie),
            "-map", "0:v:0", "-map_metadata", "-1", "-map_chapters", "-1",
            "-vf", "scale=1280:720:flags=lanczos", "-c:v", "libx264", "-b:v", f"{kbps}k",
            "-maxrate", "5500k", "-bufsize", "6200k", "-profile:v", "high", "-preset", "medium",
            "-threads", "4", "-pix_fmt", "yuv420p", "-g", "120", "-colorspace", "bt709",
            "-color_primaries", "bt709", "-color_trc", "bt709", "-passlogfile", str(output.parent / "pass")]
    for step in (["-pass", "1", "-an", "-f", "null", "-"],
                 ["-pass", "2", "-map", "0:a:0", "-c:a", "copy", "-movflags", "+faststart", str(output)]):
        subprocess.run([*args, *step], check=True, timeout=1200, stderr=subprocess.DEVNULL)


def prepare(home: Home, day: str, job_id: str, *, kind="original", limit_mib=15) -> dict:
    if kind not in ("original", "voice"):
        raise ValueError("invalid_edition")

    def selected() -> dict:
        home.check_storage()
        version = jobs.latest(home.exports, day, kind=kind)
        if not version or version["id"] != job_id:
            raise ValueError("stale_approval")
        return version

    current = selected()
    frames = current["edit"]["frames"]
    kbps = bitrate(frames, limit_mib)
    shelf = home.exports / day / "mobile"
    if shelf.is_symlink():
        raise ValueError("unsafe_edition_directory")
    shelf.mkdir(mode=0o700, exist_ok=True)
    destination = shelf / f"{kind}-{job_id}-{limit_mib}"
    with (home.state / "render.lock").open("a") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            return {"status": "busy"}
        target = destination / "movie.mp4"
        if destination.is_symlink() or target.is_symlink():
            raise ValueError("unsafe_edition_directory")
        if destination.exists():
            receipt = ingest_wire.read_json(destination / "receipt.json")
            if source.digest(target) != receipt["sha256"]:
                raise ValueError("changed_mobile")
            selected()
            return {**receipt, "path": str(target), "status": "reused"}
        with tempfile.TemporaryDirectory(dir=shelf) as temporary:
            folder = Path(temporary) / "edition"
            folder.mkdir(mode=0o700)
            movie = Path(temporary) / "movie.mp4"
            _encode(Path(current["path"]), movie, kbps)
            if movie.stat().st_size > limit_mib << 20:
                raise ValueError("mobile_over_limit")
            result = render.check(movie, frames, size=(1280, 720))
            receipt = {**result, "id": job_id, "kind": kind, "bytes": movie.stat().st_size,
                       "sha256": source.digest(movie)}
            movie.rename(folder / target.name)
            ingest_wire.publish(folder / "receipt.json", receipt)
            selected()
            folder.rename(destination)
        return {**receipt, "path": str(target), "status": "prepared"}
