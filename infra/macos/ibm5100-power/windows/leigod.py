"""Dispatch a single LeiGod operation to IBM-5100 using the verified Link engine."""
import argparse
import hashlib
from pathlib import Path
import subprocess

ROOT = Path(__file__).resolve().parent
BUNDLE = ROOT / "leigod"
# Amadeus Link v0.5.0, collector/src/booster. Keep the deployed copy independent of a checkout.
ENGINE = {
    "control.ps1": "29010702a49aa0333bf2dbd03c650527af7dd2e0d2e1bbf522592f53e59e1122",
    "Window.cs": "237e34b07a230a99a4eb376796317e734684cc474cf970a7b51e61bdf2100d17",
}


def engine(folder):
    files = {}
    for name, expected in ENGINE.items():
        data = (folder / name).read_bytes()
        if hashlib.sha256(data).hexdigest() != expected:
            raise ValueError("Unexpected Link engine version")
        files[name] = data.decode("utf8")
    return files


def main():
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    parser.add_argument("app", type=int, help="Installed Steam AppID")
    parser.add_argument("action", nargs="?", default="status",
                        choices=["launch", "status", "inspect", "open", "start", "pause", "exit"])
    parser.add_argument("--allow-time", action="store_true", help="Allow consuming existing LeiGod time")
    parser.add_argument("--engine", type=Path, default=BUNDLE / "engine", help="Directory with the pinned Link sources")
    args = parser.parse_args()
    minimum = 0 if args.action in ("open", "status", "pause", "exit") else 1
    if not minimum <= args.app < 2**32 or (args.action == "start") != args.allow_time:
        parser.error("Supply a valid AppID. Only start requires --allow-time.")
    ssh = ["ssh", "-T", "-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=yes", "-o", "ConnectTimeout=5", "IBM-5100"]
    if subprocess.check_output(ssh + ["hostname"], timeout=10).strip() != b"IBM-5100":
        raise SystemExit("Wrong host")
    files = engine(args.engine)
    files["Launcher.cs"] = (BUNDLE / "Launcher.cs").read_text()
    code = (BUNDLE / "worker.py").read_text()
    inputs = [args.app, "status" if args.action == "inspect" else args.action, files,
              (BUNDLE / "run.ps1").read_text(), (ROOT / "games.py").read_text()]
    code += f"\nrun(*{inputs!a})\n"
    return subprocess.run(ssh + ["py -3.12 -I -B -X utf8 -"], input=code.encode(), timeout=60).returncode


if __name__ == "__main__":
    raise SystemExit(main())
