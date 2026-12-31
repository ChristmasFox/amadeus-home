"""Guard the Observatory's Alloy inputs independently of the application tree."""
import argparse
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import tempfile
import time
import urllib.request

APP = Path("/var/lib/casaos/apps/network-observatory")
DATA = Path("/DATA/AppData/network-observatory")
CONTAINER = "amadeus-network-observatory-alloy-1"
LOCK = "/run/lock/ano-habitat-deploy.lock"
FILES = ("config.alloy", "blackbox.yml")
TTS = "/var/log/9router/tts-metrics.jsonl"


def digest(data):
    return hashlib.sha256(data).hexdigest()


def read(path):
    if path.is_symlink() or not path.is_file():
        raise RuntimeError(f"Missing or unsafe Alloy input: {path.name}")
    return path.read_bytes()


def inputs(directory):
    return {name: read(directory / name) for name in FILES}


def inventory(config):
    # Descriptive only. The review digest covers every byte, including nested rules.
    return sorted(f"{kind}.{label}" for kind, label in re.findall(
        r'^([a-z][a-z0-9_.]*)\s+"([a-zA-Z0-9_-]+)"\s*\{', config.decode(), re.M))


def targets(config):
    return sorted(re.findall(r'^\s*name\s*=\s*"([a-zA-Z0-9_-]+)",\s*$', config.decode(), re.M))


def snapshot(files, compose_hash):
    return {**{name: digest(files[name]) for name in FILES}, "compose": compose_hash,
            "components": inventory(files["config.alloy"]), "targets": targets(files["config.alloy"])}


def review(before, after):
    if before == after:
        return None
    for key in (*FILES, "compose"):
        if before.get(key) != after[key]:
            print(f"{key}: {before.get(key, 'absent')} -> {after[key]}")
    for key in ("components", "targets"):
        old, new = set(before.get(key, [])), set(after[key])
        print(key, "removed:", sorted(old - new), "added:", sorted(new - old))
    return digest(json.dumps([before, after], sort_keys=True).encode())


def require_review(before, after, approved, apply):
    token = review(before, after)
    if token:
        print("Alloy review SHA256:", token, flush=True)
    if apply and token != approved:
        raise RuntimeError("Missing or stale Alloy review. Preview and review the exact changes first.")


def docker(*args, data=None):
    return subprocess.run(["docker", *args], input=data, capture_output=True,
                          check=True, timeout=30).stdout


def compose(app, env):
    args = ["compose", "--env-file", str(env), "-f", str(app / "compose.yaml")]
    overlay = app / "compose.live.yaml"
    if overlay.exists():
        args.extend(["-f", str(overlay)])
    return args


def service_hash(args):
    name, value = docker(*args, "config", "--hash", "alloy").decode().split()
    if name != "alloy" or not re.fullmatch("[0-9a-f]{64}", value):
        raise RuntimeError("Invalid Compose service hash")
    return value


def required_files(app):
    paths = {"/etc/alloy/" + name: app / "alloy" / name for name in FILES}
    paths[TTS] = Path("/DATA/AppData/9router/data/tts-metrics.jsonl")
    return paths


def mounted(app, container):
    mounts = {m["Destination"]: m for m in container["Mounts"]}
    for target, source in required_files(app).items():
        mount = mounts.get(target)
        if not mount or mount["RW"] or mount["Source"] != str(source):
            raise RuntimeError("Missing or changed read-only mount: " + target)
        stat = source.stat()
        identity = docker("exec", CONTAINER, "stat", "-c", "%d:%i", target).decode().strip()
        if not source.is_file() or identity != f"{stat.st_dev}:{stat.st_ino}":
            raise RuntimeError("Stale Alloy bind mount: " + target)


def verify_live(app, expected):
    container, = json.loads(docker("inspect", CONTAINER))
    labels = container["Config"]["Labels"]
    if (labels["com.docker.compose.project"] != "amadeus-network-observatory"
            or labels["com.docker.compose.service"] != "alloy"):
        raise RuntimeError("Unexpected Alloy container identity")
    if labels["com.docker.compose.config-hash"] != expected["compose"]:
        raise RuntimeError("Running Alloy differs from rendered Compose (check compose.live.yaml)")
    mounted(app, container)
    docker("exec", CONTAINER, "alloy", "validate", "/etc/alloy/config.alloy")
    address = container["NetworkSettings"]["Networks"]["ano_internal"]["IPAddress"]
    client = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    with client.open(f"http://{address}:12345/api/v0/web/components", timeout=5) as response:
        components = json.load(response)
    if sorted(c["localID"] for c in components) != expected["components"]:
        raise RuntimeError("Loaded Alloy components differ from disk")
    if any(c["health"]["state"] != "healthy" for c in components):
        raise RuntimeError("Unhealthy Alloy component")
    print(f"Verified {len(components)} live Alloy components and read-only mounts")


def wait_live(app, expected):
    for attempt in range(15):
        try:
            verify_live(app, expected)
            return
        except (OSError, subprocess.CalledProcessError, RuntimeError, json.JSONDecodeError):
            if attempt == 14:
                raise
            time.sleep(1)


def atomic(path, content, mode):
    fd, name = tempfile.mkstemp(dir=path.parent)
    try:
        with os.fdopen(fd, "wb") as stream:
            os.fchmod(fd, mode)
            stream.write(content)
            stream.flush()
            os.fsync(fd)
        os.replace(name, path)
    finally:
        Path(name).unlink(missing_ok=True)


class Guard:
    def __init__(self, app=APP, env=DATA / "runtime.env", initialize=False):
        self.app = app
        self.args = compose(app, env)
        self.state = env.parent / "alloy-deployed.json"
        self.files = inputs(app / "alloy")
        self.before = snapshot(self.files, service_hash(self.args))
        if initialize:
            if self.state.exists():
                raise RuntimeError("Refusing to replace an existing Alloy baseline")
        else:
            saved = json.loads(read(self.state))
            if saved != self.before:
                review(saved, self.before)
                raise RuntimeError("Unreviewed Alloy drift. Restore the deployed inputs before staging changes.")
        verify_live(app, self.before)

    def plan(self, config, modules, approved, apply):
        files = {"config.alloy": config, "blackbox.yml": modules}
        self.after = snapshot(files, self.before["compose"])
        docker("exec", "-i", CONTAINER, "alloy", "validate", "/dev/stdin", data=config)
        require_review(self.before, self.after, approved, apply)
        if self.current() != self.before:
            raise RuntimeError("Concurrent Alloy change")

    def current(self):
        return snapshot(inputs(self.app / "alloy"), service_hash(self.args))

    def finish(self):
        if self.current() != self.after:
            raise RuntimeError("Installed Alloy inputs differ from reviewed candidate")
        wait_live(self.app, self.after)
        if self.current() != self.after:
            raise RuntimeError("Alloy changed during verification")
        atomic(self.state, json.dumps(self.after, sort_keys=True).encode(), 0o600)


def install(guard, files):
    backups = guard.state.parent / "backups"
    backups.mkdir(mode=0o700, exist_ok=True)
    backup = Path(tempfile.mkdtemp(prefix="alloy-", dir=backups))
    for name in FILES:
        (backup / name).write_bytes(guard.files[name])
    print("Checkpoint:", backup, flush=True)
    if guard.current() != guard.before:
        raise RuntimeError("Concurrent Alloy change")
    try:
        for name in FILES:
            atomic(guard.app / "alloy" / name, files[name], 0o644)
        docker("restart", CONTAINER)
        guard.finish()
    except BaseException:
        for name in FILES:
            path = guard.app / "alloy" / name
            if read(path) not in (files[name], guard.files[name]):
                raise RuntimeError("Concurrent edit, preserved checkpoint")
        for name in FILES:
            atomic(guard.app / "alloy" / name, guard.files[name], 0o644)
        docker("restart", CONTAINER)
        raise


def guard_compose(app, env, phase, approved):
    """Called under the deployer's lock. A Compose review cannot authorize file drift."""
    args = compose(app, env)
    state = env.parent / "alloy-deployed.json"
    candidate = snapshot(inputs(app / "alloy"), service_hash(args))
    rendered = json.loads(docker(*args, "config", "--format", "json"))
    service = rendered["services"]["alloy"]
    mounts = {m["target"]: m for m in service["volumes"]}
    if rendered["name"] != "amadeus-network-observatory":
        raise RuntimeError("Unexpected Compose project")
    positions = mounts.get("/var/lib/alloy/data", {})
    if positions.get("source") != str(env.parent / "alloy") or positions.get("read_only"):
        raise RuntimeError("Missing or changed writable Alloy position storage")
    for target, path in required_files(app).items():
        m = mounts.get(target, {})
        if not m.get("read_only") or m.get("source") != str(path) or not path.is_file():
            raise RuntimeError("Missing required read-only Alloy input: " + target)
    if state.exists():
        before = json.loads(read(state))
        if any(before[k] != candidate[k] for k in FILES):
            review(before, candidate)
            raise RuntimeError("Restore deployed files and use --source for Alloy changes")
        if phase != "post":
            verify_live(app, before)
    else:
        before = {}
        if phase != "post" and docker("ps", "-aq", "--filter", f"name=^/{CONTAINER}$").strip():
            raise RuntimeError("Existing Alloy has no baseline. Audit before --initialize.")
    require_review(before, candidate, approved, phase != "preview")
    if phase == "post":
        wait_live(app, candidate)
        if candidate != before:
            atomic(state, json.dumps(candidate, sort_keys=True).encode(), 0o600)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--app", type=Path, default=APP)
    parser.add_argument("--env", type=Path, default=DATA / "runtime.env")
    choice = parser.add_mutually_exclusive_group()
    choice.add_argument("--initialize", action="store_true")
    choice.add_argument("--source", type=Path)
    choice.add_argument("--compose-phase", choices=("preview", "pre", "post"))
    parser.add_argument("--review")
    parser.add_argument("--apply", action="store_true")
    args = parser.parse_args()
    if args.apply and not (args.initialize or args.source):
        parser.error("--apply requires --initialize or --source")
    if args.apply:
        lock = open(LOCK, "a")
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    if args.compose_phase:
        return guard_compose(args.app, args.env, args.compose_phase, args.review)
    guard = Guard(args.app, args.env, args.initialize)
    if args.initialize:
        require_review({}, guard.before, args.review, args.apply)
        if args.apply:
            guard.after = guard.before
            guard.finish()
    elif args.source:
        files = inputs(args.source)
        guard.plan(files["config.alloy"], files["blackbox.yml"], args.review, args.apply)
        if args.apply and files != guard.files:
            install(guard, files)


if __name__ == "__main__":
    main()
