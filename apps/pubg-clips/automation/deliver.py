"""One launchd tick. Prepare early, then send the current edition once per day."""

import fcntl
import hashlib
import json
import os
import re
import subprocess
import sys
import tempfile
from datetime import date, datetime, time, timedelta
from pathlib import Path

from clips import caption, daily, day, ingest_wire, jobs, mobile, notify, render, source
from clips.home import Home

HERE = Path(__file__).resolve().parent
PREFLIGHT_TIME = time(9, 20)
SEND_TIME = time(9, 30)
LIMIT = 96_000_000
PROFILE = "1080p60-6m-v1"


def due(d, now):
    morning = date.fromisoformat(d) + timedelta(days=1)
    return now >= datetime.combine(morning, SEND_TIME, day.SHANGHAI)


def current(h, d):
    completed = daily._marker(h, d, "completed")
    if not completed.get("analysis"):
        return None
    h.check_storage()
    movie = jobs.latest(h.exports, d)
    if not movie:
        daily._marker(h, d, "recheck", {"missing": completed["job"]})
        return None
    if daily._marker(h, d, "lock").get("pinned"):
        return None
    report = day.verify(h.state, h.archive, d, h.player_id)
    if report["status"] != "ready" and not daily.verified_edition(report, completed):
        return None
    pending, catalog, choices = daily._inputs(h, report)
    if pending:
        return None
    if movie["id"] == completed["job"] and daily.analysis_key(h, report, catalog, choices) == completed["analysis"]:
        return dict(movie, matches=report["matches"], captures=len(catalog))
    daily._marker(h, d, "recheck", {"stale": movie["id"]})
    return None


def comment(work, d, movie, machine):
    try:
        cache = work / f"{d}.{movie['id']}.letter"
        if cache.exists():
            return ingest_wire.read_json(cache)["text"]
        recent = []
        for path in sorted(work.glob("????-??-??.sent"), reverse=True):
            text = ingest_wire.read_json(path).get("caption")
            if text:
                recent.append(text)
            if len(recent) == 5:
                break
        data = caption.brief(d, movie["edit"], movie["matches"], movie["mix"]["music"],
                             movie["captures"], recent)
        text = caption.generate(data, HERE / "letter.mjs", machine)
        ingest_wire.publish(cache, {"text": text})
        return text
    except (OSError, KeyError, TypeError, ValueError):
        return ""


def prepare(h, movie, cache, stamp):
    if stamp.is_file() and cache.is_file():
        data = ingest_wire.read_json(stamp)
        if (data.get("profile") == PROFILE and data["id"] == movie["id"]
                and 0 < data["bytes"] == cache.stat().st_size < LIMIT
                and source.digest(cache) == data["sha256"]):
            return True
    frames = movie["edit"]["frames"]
    with (h.state / "render.lock").open("a") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            return False
        with tempfile.TemporaryDirectory(dir=cache.parent) as td:
            path = Path(td) / "movie.mp4"
            kbps = min(6000, int(750000 * 60 / frames) - 256)
            mobile.encode_hd(Path(movie["path"]), path, kbps)
            if path.stat().st_size >= LIMIT:
                path.unlink()
                mobile.encode_hd(Path(movie["path"]), path, int(kbps * 0.90))
            info = render.check(path, frames, size=(1920, 1080))
            size = path.stat().st_size
            if not 0 < size < LIMIT:
                raise ValueError("mobile_size")
            meta = dict(profile=PROFILE, id=movie["id"], sha256=source.digest(path), bytes=size, **info)
            path.replace(cache)
            ingest_wire.publish(stamp, meta)
    return True


def deliver(h, d, machine, now=None):
    def clock():
        return now or datetime.now(day.SHANGHAI)

    started = clock()
    if d not in daily.closed_days(h, started):
        return
    work = h.state / "automation"
    receipt, uncertain = work / (d + ".sent"), work / (d + ".sending")
    cache, stamp = work / (d + ".mobile"), work / (d + ".mobile.json")
    preflight = started.astimezone(day.SHANGHAI).time() >= PREFLIGHT_TIME
    if not preflight and not due(d, started) and stamp.is_file() and cache.is_file():
        meta = ingest_wire.read_json(stamp)
        if (meta.get("profile") == PROFILE and meta.get("id")
                and meta["id"] == daily._marker(h, d, "completed").get("job")
                and meta.get("bytes") == cache.stat().st_size):
            return
    movie = current(h, d)
    if not movie and preflight and not due(d, started):
        # Wake the watcher even if no directory changed since the last attempt.
        if not daily._marker(h, d, "recheck").get("preflight"):
            daily._marker(h, d, "recheck", {"preflight": True})
    if not movie or not prepare(h, movie, cache, stamp):
        return
    text = comment(work, d, movie, machine)
    if preflight and not due(d, started):
        print(d, "preflight ready", movie["id"][:12], file=sys.stderr)
    if not due(d, clock()) or (current(h, d) or {}).get("id") != movie["id"]:
        return
    raw = cache.read_bytes()
    meta = ingest_wire.read_json(stamp)
    if (hashlib.sha256(raw).hexdigest() != meta["sha256"] or meta["id"] != movie["id"]
            or not 0 < len(raw) == meta["bytes"] < LIMIT):
        raise ValueError("stale_mobile")
    pin = (work / "recipient.sha").read_text().strip()
    if not re.fullmatch("[0-9a-f]{64}", pin):
        raise ValueError("invalid_owner_pin")
    # Keep all private values off the command line. One JSON line, then the MP4.
    header = json.dumps(dict(pin=pin, text=text, digest=meta["sha256"], size=len(raw))).encode()
    cmd = ["orb", "-m", machine, "-u", "root", "docker", "exec", "-i", "-w", "/app",
           "openclaw", "node", "--input-type=module", "-e", (HERE / "send.mjs").read_text()]
    if d not in daily.closed_days(h, clock()):
        return
    ingest_wire.publish(uncertain, meta)
    result = subprocess.run(cmd, input=header + b"\n" + raw, capture_output=True, timeout=300)
    reply = json.loads(result.stdout)
    if reply.get("phase") == "preflight":
        uncertain.unlink()
        raise RuntimeError("preflight")
    if (result.returncode or reply.get("verified") is not True or not reply.get("matchedDirectSession")
            or not re.fullmatch("[0-9a-f]{12}", reply.get("receipt", ""))):
        raise RuntimeError("delivery_unknown")
    ingest_wire.publish(receipt, dict(**meta, receipt=reply["receipt"], caption=text))
    uncertain.unlink()
    cache.unlink(missing_ok=True)
    stamp.unlink(missing_ok=True)
    print(d, "sent", len(raw), file=sys.stderr)


def run(h, machine):
    work = h.state / "automation"
    if not h.player_id or not re.fullmatch("[a-zA-Z0-9][a-zA-Z0-9_-]{0,62}", machine):
        raise ValueError("missing_route")
    if work.is_symlink() or work.stat().st_mode & 0o077:
        raise ValueError("private_directory_required")
    with (work / "delivery.lock").open("a") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            return
        for d in daily.closed_days(h, datetime.now(day.SHANGHAI)):
            try:
                deliver(h, d, machine)
            except Exception as error:
                print(d, "failed", type(error).__name__, file=sys.stderr)
                if (work / (d + ".sending")).exists():
                    print("check receipt before retry", file=sys.stderr)
                notify.record(h.state, dict(day=d, key="clips-delivery-" + d, kind="delivery_failed"))


if __name__ == "__main__":
    os.umask(0o077)
    config = Path(sys.argv[1])
    state = Path(json.loads(config.read_bytes())["state"])
    if day.automatic_days(state, datetime.now(day.SHANGHAI)):
        run(Home.load(config), sys.argv[2])
