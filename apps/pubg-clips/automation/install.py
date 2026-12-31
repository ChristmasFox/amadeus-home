"""Install only the three user LaunchAgents. Default to a read-only preview."""

import argparse
import os
import plistlib
import re
import subprocess
import sys
import tempfile
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent))
from clips import ingest_wire
from clips.home import Home
from automation.deliver import PREFLIGHT_TIME, SEND_TIME

MODES = {"intelligence-lab-refresh": "refresh", "clips-receive": "watch", "clips-delivery": "send"}


def plans(state, python):
    for name, mode in MODES.items():
        label = "com.amadeus.pubg-" + name
        env = dict(PATH="/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin",
                   PUBG_CLIPS_STATE_DIR=str(state), PUBG_CLIPS_PYTHON=str(python))
        if os.environ.get("AMADEUS_HOST_PROFILE"):
            env["AMADEUS_HOST_PROFILE"] = os.environ["AMADEUS_HOST_PROFILE"]
        spec = dict(Label=label, EnvironmentVariables=env, Umask=0o077,
                    ProgramArguments=["/bin/bash", str(HERE / "start.sh"), mode],
                    StandardErrorPath=str(state / "automation" / (mode + ".log")))
        if mode == "refresh":
            spec.update(StartCalendarInterval={"Minute": 20}, StandardOutPath=spec["StandardErrorPath"])
        elif mode == "watch":
            spec.update(RunAtLoad=True, KeepAlive=True, ThrottleInterval=12, ProcessType="Background")
        else:
            spec.update(RunAtLoad=True, ProcessType="Background", StartInterval=90,
                        StartCalendarInterval=[{"Hour": t.hour, "Minute": t.minute}
                                               for t in (PREFLIGHT_TIME, SEND_TIME)])
        yield label, plistlib.dumps(spec)


def install(state, specs, base):
    domain = "gui/" + str(os.getuid())
    base.mkdir(parents=True, exist_ok=True)
    backup = Path(tempfile.mkdtemp(prefix="launchagents-", dir=state / "automation"))
    print("Backup", backup)
    changed = []

    def ctl(*args, required=True):
        return subprocess.run(["launchctl", *args], check=required, stdout=subprocess.DEVNULL,
                              stderr=subprocess.DEVNULL).returncode == 0

    try:
        for name, payload in specs:
            target = base / (name + ".plist")
            if target.is_symlink():
                raise ValueError("unexpected_symlink")
            old = target.read_bytes() if target.exists() else None
            loaded = ctl("print", domain + "/" + name, required=False)
            if loaded and old is None:
                raise ValueError("unmanaged_agent")
            if old is not None:
                (backup / target.name).write_bytes(old)
            if loaded:
                ctl("bootout", domain + "/" + name)
            changed.append((name, target, old, loaded))
            ingest_wire.publish(target, payload)
            ctl("bootstrap", domain, str(target))
            ctl("print", domain + "/" + name)
    except BaseException:
        for name, target, old, loaded in reversed(changed):
            ctl("bootout", domain + "/" + name, required=False)
            if old is None:
                target.unlink(missing_ok=True)
            else:
                ingest_wire.publish(target, old)
                if loaded and not ctl("bootstrap", domain, str(target), required=False):
                    print("Manual restore required", name, file=sys.stderr)
        raise


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--apply", action="store_true")
    mode.add_argument("--check", action="store_true", help=argparse.SUPPRESS)
    args = parser.parse_args()
    os.umask(0o077)
    state = Path(os.environ.get("PUBG_CLIPS_STATE_DIR", Path.home() / "Library/Application Support/Amadeus/PubgClips"))
    python = Path(os.environ.get("PUBG_CLIPS_PYTHON", sys.executable))
    specs = list(plans(state, python))
    if args.check:
        home = Home.load(state / "home.json")
        folder = state / "automation"
        if (not home.player_id or home.state != state or folder.is_symlink() or folder.stat().st_mode & 0o077
                or not re.fullmatch("[a-f0-9]{64}", (folder / "recipient.sha").read_text().strip())):
            raise ValueError("invalid_private_settings")
        home.check_storage()
        return
    for label, _ in specs:
        print("Install" if args.apply else "Preview", label)
    if args.apply:
        if not state.is_absolute() or not python.is_absolute() or sys.platform != "darwin":
            raise ValueError("macos_absolute_paths_required")
        subprocess.run(["/bin/bash", str(HERE / "start.sh"), "check"], check=True,
                       env=dict(os.environ, PUBG_CLIPS_STATE_DIR=str(state), PUBG_CLIPS_PYTHON=str(python)))
        install(state, specs, Path.home() / "Library/LaunchAgents")


if __name__ == "__main__":
    main()
