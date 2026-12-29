"""Run a one-off, window-scoped LeiGod action on IBM-5100 via its configured SSH alias."""
import argparse
from pathlib import Path
import subprocess

ROOT = Path(__file__).resolve().parent
BUNDLE = ROOT / "leigod"


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("app", type=int, help="Installed Steam AppID")
    parser.add_argument("action", nargs="?", choices=["launch", "status", "inspect", "open", "start", "pause"], default="inspect")
    parser.add_argument("--allow-time", action="store_true", help="Allow consuming existing LeiGod time")
    args = parser.parse_args()
    if not 0 < args.app < 2**32 or (args.action == 'start') != args.allow_time:
        parser.error("Supply a valid AppID. Only start requires --allow-time.")
    ssh = ["ssh", "-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=yes", "IBM-5100"]
    if subprocess.check_output(ssh + ["hostname"], timeout=10).strip() != b'IBM-5100':
        raise SystemExit("Wrong host")
    code = (BUNDLE / 'worker.py').read_text()
    for name in ('games', 'booster'):
        data = (ROOT / (name+'.py')).read_text()
        code += f"\n{name}=module({name!r},{data!a})\n"
    inputs = [args.app, args.action, (BUNDLE/'Window.cs').read_text(), (BUNDLE/'run.ps1').read_text()]
    code += f"\nrun(*{inputs!a})\n"
    return subprocess.run(ssh + ['py -3.12 -I -X utf8 -'], input=code.encode(), timeout=65).returncode


if __name__ == "__main__":
    raise SystemExit(main())
