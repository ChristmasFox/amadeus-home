#!/usr/bin/env python3
"""Add one loopback-only handler to the existing M204 metrics bridge."""
import argparse
import ast
import hashlib
import ipaddress
import json
import os
import plistlib
import re
import socket
import subprocess
import tempfile
import time
from pathlib import Path

LABEL = "com.amadeus.network-observatory-metrics-bridge"
DIR = Path.home() / "Library/Application Support/Amadeus/Network Observatory"
MAIN = DIR / "metrics-bridge.py"
PLUGIN = DIR / "ibm5100_bridge.py"
SOURCE = Path(__file__).resolve().parents[1] / "host" / PLUGIN.name
PLIST = Path.home() / "Library/LaunchAgents" / (LABEL + ".plist")
HOOK = 'if __name__ == "__main__":\n'
BLOCK = """    # BEGIN IBM-5100
    try:
        from ibm5100_bridge import start_bridge
        start_bridge(BIND_HOST, {prefix})
    except Exception:
        import sys
        print("IBM-5100 bridge could not start", file=sys.stderr)
    # END IBM-5100
"""


def run(*cmd):
    return subprocess.check_output(cmd, text=True, timeout=12)


def sha(data):
    return hashlib.sha256(data).hexdigest() if data is not None else None


def current():
    return {p.name: p.read_bytes() if p.exists() else None for p in (MAIN, PLUGIN)}


def digest(files):
    return {name: sha(content) for name, content in files.items()}


def write(files):
    for path in (PLUGIN, MAIN):
        data = files[path.name]
        if data is None:
            path.unlink(missing_ok=True)
            continue
        with tempfile.NamedTemporaryFile(dir=DIR, delete=False) as f:
            tmp = Path(f.name)
            f.write(data)
            os.fchmod(f.fileno(), 0o755 if path == MAIN else 0o600)
        os.replace(tmp, path)


def endpoints():
    state = run("launchctl", "list", LABEL)
    pid = re.search(r'"PID" = (\d+);', state)
    if not pid:
        return set()
    lines = run("lsof", "-nP", "-a", "-p", pid[1], "-iTCP", "-sTCP:LISTEN", "-Fn")
    return {s[1:] for s in lines.splitlines() if s.startswith("n")}


def reload(expected):
    run("launchctl", "kickstart", "-k", f"gui/{os.getuid()}/{LABEL}")
    for _ in range(40):
        time.sleep(.35)
        try:
            if endpoints() == expected:
                return
        except subprocess.CalledProcessError:
            pass
    raise RuntimeError("Incorrect listener set after reload")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--apply", action="store_true")
    parser.add_argument("--rollback", type=Path)
    parser.add_argument("--expect", help="SHA-256 from the preview")
    args = parser.parse_args()
    if any(p.is_symlink() for p in (MAIN, PLUGIN, PLIST, DIR)) or not MAIN.is_file():
        raise SystemExit("Unexpected local bridge files")
    with PLIST.open("rb") as f:
        spec = plistlib.load(f)
    if spec["Label"] != LABEL or spec["ProgramArguments"] != ["/usr/bin/python3", str(MAIN)]:
        raise SystemExit("Unexpected launch agent")
    old, listening = current(), endpoints()
    source = old[MAIN.name].decode()
    host = run("ipconfig", "getifaddr", "en0").strip()
    netmask = re.search(r"inet " + re.escape(host) + r" netmask (0x[0-9a-f]+)", run("ifconfig", "en0"))
    bits = bin(int(netmask[1], 16)).count("1")
    config = {node.targets[0].id: ast.literal_eval(node.value) for node in ast.parse(source).body
              if isinstance(node, ast.Assign) and isinstance(node.targets[0], ast.Name)
              and node.targets[0].id in {"BIND_HOST", "FORWARDS"}}
    local = ipaddress.IPv4Address(socket.gethostbyname("localhost"))
    if not local.is_loopback or config["BIND_HOST"] != host or source.count(HOOK) != 1:
        raise SystemExit("Unexpected host or entry point")
    base = {f"{host}:{item[0]}" for item in config["FORWARDS"]}
    extra = {f"{local}:19183"}
    if listening not in (base, base | extra):
        raise SystemExit("Unexpected active ports")
    if args.rollback:
        backup = args.rollback.resolve()
        if backup.parent != DIR or not backup.name.startswith("ibm5100-backup-"):
            raise SystemExit("Wrong backup location")
        meta = json.loads((backup / "manifest.json").read_text())
        if digest(old) != meta["after"]:
            raise SystemExit("Live files have changed since deployment")
        new = {name: (backup / name).read_bytes() if sig else None for name, sig in meta["before"].items()}
        if digest(new) != meta["before"] or set(new) != set(old):
            raise SystemExit("Damaged backup")
    else:
        block = BLOCK.format(prefix=bits)
        if "# BEGIN IBM-5100" in source and block not in source:
            raise SystemExit("Unexpected existing hook")
        if PLUGIN.exists() and block not in source:
            raise SystemExit("Unmanaged module already exists")
        patched = source if block in source else source.replace(HOOK, HOOK + block)
        new = {MAIN.name: patched.encode(), PLUGIN.name: SOURCE.read_bytes()}
    for name, data in new.items():
        if data is not None:
            compile(data, name, "exec")
    expected = base | extra if new[PLUGIN.name] is not None else base
    print("bridge SHA-256", sha(old[MAIN.name]), "changed", old != new, "prior listeners", len(listening))
    if not args.apply or old == new:
        return
    if not args.rollback and args.expect != sha(old[MAIN.name]):
        raise SystemExit("Pass --expect with the reviewed bridge digest")
    if current() != old or endpoints() != listening:
        raise SystemExit("Live bridge changed")
    backup = Path(tempfile.mkdtemp(dir=DIR, prefix="ibm5100-backup-"))
    for name, data in old.items():
        if data is not None:
            (backup / name).write_bytes(data)
    (backup / "manifest.json").write_text(json.dumps({"before": digest(old), "after": digest(new)}))
    print("Backup", backup, flush=True)
    try:
        write(new)
        reload(expected)
    except BaseException:
        write(old)
        reload(listening)
        raise
    print("Verified listeners", len(expected))


if __name__ == "__main__":
    main()
