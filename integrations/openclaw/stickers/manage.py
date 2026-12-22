"""Install a versioned M204 workshop independently from OpenClaw releases."""
import argparse
import hashlib
import http.client
import os
import plistlib
import secrets
import shutil
import subprocess
import sys
import tempfile
import time
from pathlib import Path

SRC = Path(__file__).resolve().parent
HOME = Path.home() / "Library/Application Support/Amadeus/StickerService"
LABEL = "top.nyannyan.amadeus-sticker-service"
PLIST = Path.home() / "Library/LaunchAgents" / (LABEL + ".plist")
DOMAIN = f"gui/{os.getuid()}"
CURRENT = HOME / "current"
PREVIOUS = HOME / "previous"
TOKEN = HOME / "token"


def health():
    conn = http.client.HTTPConnection("127.0.0.1", 18796, timeout=5)
    try:
        conn.request("GET", "/v1/health", headers={"Authorization": "Bearer " + TOKEN.read_text().strip()})
        response = conn.getresponse()
        if response.status != 200 or response.read() != b"ready":
            raise RuntimeError("Workshop health check failed")
    finally:
        conn.close()


def stage():
    if sys.version_info[:2] != (3, 11) or os.uname().machine != "arm64":
        raise SystemExit("Use native M204 Python 3.11")
    assets = HOME / "assets"
    for line in (SRC / "assets.sha256").read_text().splitlines():
        digest, name = line.split()
        with (assets / name).open("rb") as f:
            if hashlib.file_digest(f, "sha256").hexdigest() != digest:
                raise SystemExit(f"Invalid workshop asset: {name}")
    wheels = HOME / "wheels"
    wheels.mkdir(exist_ok=True)
    lock = SRC / "requirements.txt"
    key = hashlib.sha256(lock.read_bytes()).hexdigest()
    env = HOME / "venvs" / key
    python = env / "bin/python"
    if not (env / ".ready").exists():
        subprocess.run([sys.executable, "-m", "venv", env], check=True)
        pip = [python, "-m", "pip", "--disable-pip-version-check"]
        opts = ["--require-hashes", "--only-binary=:all:", "-r", lock]
        if subprocess.call(pip + ["download", "--no-index", "-d", wheels, "-f", wheels] + opts):
            subprocess.run(pip + ["download", "-d", wheels] + opts, check=True)
        subprocess.run(pip + ["install", "--no-index", "-f", wheels] + opts, check=True)
        (env / ".ready").touch()

    releases = HOME / "releases"
    releases.mkdir(exist_ok=True)
    release = Path(tempfile.mkdtemp(prefix=time.strftime("%Y%m%d-%H%M%S-"), dir=releases))
    for name in ("service.py", "render.py", "anime_mask.py", "test_render.py", "test_service.py", "requirements.txt", "assets.sha256"):
        shutil.copyfile(SRC / name, release / name)
    (release / "venv").symlink_to(env)
    (release / "assets").symlink_to(assets)
    subprocess.run([python, "-E", release / "test_render.py"], check=True)
    subprocess.run([python, "-E", release / "test_service.py"], check=True)
    subprocess.run([python, "-I", release / "anime_mask.py"], input=bytes(1024 * 1024 * 3),
                   stdout=subprocess.DEVNULL, check=True, timeout=30)
    if not TOKEN.exists():
        with TOKEN.open("x") as f:
            f.write(secrets.token_hex(32))
    if not PLIST.exists():
        PLIST.parent.mkdir(exist_ok=True)
        with PLIST.open("xb") as f:
            plistlib.dump(dict(Label=LABEL, KeepAlive=True, RunAtLoad=True,
                               ProgramArguments=[str(CURRENT / "venv/bin/python"), "-I",
                                                 str(CURRENT / "service.py")]), f)
    return release


def point(link, target):
    temp = link.with_suffix(".new")
    temp.unlink(missing_ok=True)
    temp.symlink_to(target)
    temp.replace(link)


def unload():
    target = DOMAIN + "/" + LABEL
    if not subprocess.call(["launchctl", "print", target], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL):
        subprocess.run(["launchctl", "bootout", target], check=True)


def start(release):
    point(CURRENT, release)
    subprocess.run(["launchctl", "bootstrap", DOMAIN, PLIST], check=True)
    for _ in range(40):
        try:
            health()
            return
        except OSError:
            time.sleep(.25)
    raise RuntimeError("Workshop failed to start")


def activate(release):
    old = CURRENT.resolve(strict=True) if CURRENT.exists() else None
    unload()
    try:
        start(release)
    except BaseException:
        unload()
        if old:
            start(old)
        else:
            CURRENT.unlink(missing_ok=True)
        raise
    if old and old != release:
        point(PREVIOUS, old)


if __name__ == "__main__":
    os.umask(0o077)
    parser = argparse.ArgumentParser()
    parser.add_argument("action", choices=["install", "status", "rollback", "stop", "start"])
    action = parser.parse_args().action
    if action == "stop":
        unload()
        sys.exit()
    if action == "install":
        activate(stage())
    elif action == "rollback":
        activate(PREVIOUS.resolve(strict=True))
    elif action == "start":
        activate(CURRENT.resolve(strict=True))
    health()
    print("STICKER_WORKSHOP=ready", CURRENT.resolve().name)
