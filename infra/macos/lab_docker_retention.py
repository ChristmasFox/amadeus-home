"""Daily M204 housekeeping. Only generated Lab tags and cold BuildKit cache."""
import argparse
from datetime import datetime, timezone
import fcntl
import json
import os
from pathlib import Path
import re
import shutil
import subprocess

STATE = Path.home() / ".local/state/amadeus/lab-auto-release"
ROOT = Path.home() / ".local/state/amadeus/docker-retention"
HOST = ["docker", "--context", "orbstack"]
GUEST = ["orb", "-m", "nyannyan", "-u", "root", "docker", "--context", "default"]
REPO = "local/openclaw-amadeus"
TAG = re.compile(REPO + r":git-([a-f0-9]{12})-([0-9]{14})")
KEEP = 3
CACHE_HOURS = 24


def docker(engine, *args):
    return subprocess.run([*engine, *args], check=True, stdout=subprocess.PIPE,
                          text=True, timeout=600).stdout.strip()


def protected():
    # Probe only while reading state. Never block the CI worker on a Docker call.
    with (STATE / ".lock").open("r") as lock:
        fcntl.flock(lock, fcntl.LOCK_SH | fcntl.LOCK_NB)
        state = json.loads((STATE / "state.json").read_text())
    if state["pending"] is not None:
        raise BlockingIOError("pending release")
    pins = [state[key] for key in ("lastCandidateSha", "lastFormalSha")]
    if not all(re.fullmatch("[0-9a-f]{40}", sha) for sha in pins):
        raise ValueError("missing release pins")
    return {sha[:12] for sha in pins}


def select(images, used, pins, now):
    rows = []
    for tag, image in images.items():
        match = TAG.fullmatch(tag)
        if match:
            sha, stamp = match.groups()
            created = datetime.strptime(stamp, "%Y%m%d%H%M%S").replace(tzinfo=timezone.utc)
            rows.append((created, sha, tag, image))
    rows.sort(reverse=True)
    keep = set(list(dict.fromkeys(row[1] for row in rows))[:KEEP]) | pins
    return [tag for created, sha, tag, image in reversed(rows)
            if sha not in keep and image not in used and created <= now]


def inventory(engine):
    listing = docker(engine, "image", "ls", "--no-trunc", "--format",
                     "{{.Repository}}:{{.Tag}} {{.ID}}", REPO)
    images = dict(line.split() for line in listing.splitlines())
    containers = docker(engine, "ps", "-aq").split()
    used = set(docker(engine, "container", "inspect", "--format", "{{.Image}}",
                      *containers).split()) if containers else set()
    return images, used


def live():
    result = docker(GUEST, "inspect", "--format", "{{.State.Health.Status}} {{.Config.Image}}", "openclaw")
    status, tag = result.split()
    if status != "healthy" or not TAG.fullmatch(tag):
        raise RuntimeError("unexpected Lab runtime")
    return tag


def cleanup(apply):
    now = datetime.now(timezone.utc)
    before = shutil.disk_usage(Path.home()).free
    pins = protected()
    active = live()
    pins.add(TAG.fullmatch(active)[1])
    plans = {}
    for name, engine in (("orbstack", HOST), ("nyannyan", GUEST)):
        if docker(engine, "info", "--format", "{{.Name}}") != name:
            raise RuntimeError("unexpected Docker engine")
        images, used = inventory(engine)
        if name == "nyannyan" and not pins <= {m[1] for tag in images if (m := TAG.fullmatch(tag))}:
            raise RuntimeError("missing protected runtime images")
        tags = select(images, used, pins if name == "nyannyan" else set(), now)
        plans[name] = {tag: images[tag] for tag in tags}
        print(name, "total", len(images), "remove", len(tags), "keep", len(images)-len(tags))
    print("protected", sorted(pins), "cache idle hours", CACHE_HOURS, "apply", apply)
    if not apply:
        return
    manifest = ROOT / now.strftime("%Y%m%dT%H%M%SZ.json")
    manifest.write_text(json.dumps(plans, indent=2))
    for name, engine, builder in (("orbstack", HOST, "orbstack"), ("nyannyan", GUEST, "default")):
        tags = list(plans[name])
        for i in range(0, len(tags), 25):
            batch = tags[i:i+25]
            if not protected() <= pins or live() != active:
                raise RuntimeError("release changed")
            ids = docker(engine, "image", "inspect", "--format", "{{.Id}}", *batch).split()
            if ids != [plans[name][tag] for tag in batch]:
                raise RuntimeError("image changed")
            docker(engine, "image", "rm", *batch)
            print(name, "removed", i+len(batch))
        protected()
        output = docker(engine, "buildx", "prune", "--builder", builder, "--force",
                        "--filter", f"until={CACHE_HOURS}h")
        print(name, "cache", output.splitlines()[-1:] or "empty")
    print("healthy", live(), "host free delta GiB", round((shutil.disk_usage(Path.home()).free-before)/2**30, 2))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--apply", action="store_true")
    args = parser.parse_args()
    os.umask(0o077)
    ROOT.mkdir(parents=True, exist_ok=True)
    print(datetime.now().isoformat())
    with (ROOT / ".lock").open("a") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            cleanup(args.apply)
        except BlockingIOError:
            print("skipped: release or cleanup busy")


if __name__ == "__main__":
    main()
