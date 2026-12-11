#!/usr/bin/env python3
"""Send a Healthchecks heartbeat when Lab's WhatsApp owner route is healthy."""

import argparse
import os
from pathlib import Path
import plistlib
import re
import shutil
import stat
import subprocess
import sys
import urllib.request

LABEL = "com.amadeus.whatsapp-owner-heartbeat"
SECRET = Path.home() / ".config/amadeus/whatsapp-heartbeat-url"
SUPPORT = Path.home() / "Library/Application Support/Amadeus/WhatsAppOwnerHeartbeat"
PLIST = Path.home() / "Library/LaunchAgents" / f"{LABEL}.plist"
LOGS = Path.home() / "Library/Logs/Amadeus/WhatsAppOwnerHeartbeat"
PING_URL = re.compile(r"https://hc-ping\.com/[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}/?")
# Read the settings from the same plugin config and environment used by OwnerNotifier.
# This process only prints one status code, never config or recipient data.
READ_HEALTH = r"""
const fs = require('node:fs');
const { execFileSync } = require('node:child_process');
const read = (...args) => JSON.parse(execFileSync(process.execPath, ['dist/index.js', ...args, '--json'], {
  timeout: 7000, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
}));
function health() {
  const entry = read('config', 'get', 'plugins.entries.amadeus');
  const config = entry.config ?? {};
  const setting = (key, env, fallback) => {
    const value = config[key] ?? process.env[env]?.trim();
    return typeof value === 'string' && value.trim() ? value.trim() : fallback;
  };
  const delivery = config.ownerNotificationDeliveryEnabled ?? (process.env.OWNER_NOTIFICATION_DELIVERY_ENABLED?.trim() || true);
  if (entry.enabled === false || (delivery !== true && delivery !== 'true')) return 'disabled';
  const accountId = setting('ownerWhatsappAccountId', 'OWNER_WHATSAPP_ACCOUNT_ID', 'secondary');
  const status = read('channels', 'status');
  const accounts = status.channelAccounts?.whatsapp;
  if (!Array.isArray(accounts)) return 'check_unavailable';
  const matches = accounts.filter((item) => item.accountId === accountId);
  if (matches.length !== 1 || !['linked', 'running', 'connected'].every((key) => matches[0][key] === true)) {
    return 'account_unavailable';
  }
  const outbox = setting('notificationOutboxDir', 'OWNER_NOTIFICATION_OUTBOX_DIR', '/var/lib/openclaw/notifications');
  for (const entry of fs.readdirSync(outbox, { withFileTypes: true })) {
    if (!entry.name.endsWith('.pending.json')) continue;
    try {
      const file = fs.lstatSync(outbox + '/' + entry.name);
      if (!file.isFile()) return 'check_unavailable';
      if (Date.now() - file.mtimeMs >= 300_000) return 'outbox_stalled';
    } catch (error) {
      if (error.code !== 'ENOENT') throw error; // The sender may have consumed the entry.
    }
  }
  return 'healthy';
}
try { console.log(health()); }
catch { console.log('check_unavailable'); }
"""
HEALTH_CODES = {"healthy", "disabled", "account_unavailable", "outbox_stalled", "check_unavailable"}


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *_args, **_kwargs):
        return None


def check_health():
    try:
        result = subprocess.run(
            ["orb", "-m", "nyannyan", "-u", "root", "docker", "exec", "openclaw", "node", "-e", READ_HEALTH],
            capture_output=True, text=True, timeout=20, check=True,
        )
    except (OSError, subprocess.SubprocessError):
        return "check_unavailable"
    state = result.stdout.strip()
    return state if state in HEALTH_CODES else "check_unavailable"


def read_ping_url(path):
    descriptor = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(descriptor, encoding="ascii") as secret:
        info = os.fstat(secret.fileno())
        if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
            raise ValueError("the Ping URL must be in a private, user-owned file")
        if info.st_size > 256:
            raise ValueError("the Ping URL file is too large")
        value = secret.read(256).strip()
    if not PING_URL.fullmatch(value):
        raise ValueError("expected a Healthchecks.io HTTPS check URL with a UUID")
    return value


def send_ping(url):
    request = urllib.request.Request(url, data=b"", method="POST")
    with urllib.request.build_opener(NoRedirect()).open(request, timeout=10) as response:
        return response.status == 200


def run_check(ping=False):
    state = check_health()
    print(f"WHATSAPP_HEARTBEAT={state}", flush=True)
    if state != "healthy":
        return 1
    if not ping:
        return 0
    try:
        delivered = send_ping(read_ping_url(SECRET))
    except (OSError, ValueError):
        delivered = False
    print("HEARTBEAT_PING=" + ("accepted" if delivered else "failed"), flush=True)
    return 0 if delivered else 1


def install():
    if PLIST.exists() or PLIST.is_symlink() or SUPPORT.exists():
        raise SystemExit("existing heartbeat installation detected")
    try:
        read_ping_url(SECRET)
    except (OSError, ValueError):
        raise SystemExit(f"place the Healthchecks Ping URL in private file {SECRET}") from None
    if run_check():
        raise SystemExit("heartbeat installation requires a healthy first check")
    SUPPORT.mkdir(mode=0o700, parents=True)
    LOGS.mkdir(mode=0o700, parents=True, exist_ok=True)
    PLIST.parent.mkdir(parents=True, exist_ok=True)
    installed = SUPPORT / Path(__file__).name
    shutil.copyfile(Path(__file__), installed)
    installed.chmod(0o700)
    PLIST.write_bytes(plistlib.dumps({
        "Label": LABEL,
        "ProgramArguments": ["/bin/zsh", "-c", 'exec "$@"', LABEL, sys.executable, str(installed), "ping", "--apply"],
        "EnvironmentVariables": {"PATH": "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin"},
        "RunAtLoad": True,
        "StartInterval": 60,
        "StandardOutPath": str(LOGS / "heartbeat.log"),
        "StandardErrorPath": str(LOGS / "heartbeat.err"),
    }))
    try:
        subprocess.run(["launchctl", "bootstrap", f"gui/{os.getuid()}", str(PLIST)], check=True)
    except (OSError, subprocess.SubprocessError):
        PLIST.unlink()
        installed.unlink()
        SUPPORT.rmdir()
        raise


def disable():
    disabled_plist = PLIST.with_suffix(".plist.disabled")
    if disabled_plist.exists() or disabled_plist.is_symlink():
        raise SystemExit("disabled heartbeat plist already exists")
    PLIST.rename(disabled_plist)
    try:
        subprocess.run(["launchctl", "bootout", f"gui/{os.getuid()}/{LABEL}"], check=True)
    except (OSError, subprocess.SubprocessError):
        disabled_plist.rename(PLIST)
        raise


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=("check", "ping", "install", "disable"), nargs="?", default="check")
    parser.add_argument("--apply", action="store_true")
    args = parser.parse_args()
    if args.action == "check":
        return run_check()
    if not args.apply:
        print(f"PLAN action={args.action} label={LABEL}")
        return 0
    if args.action == "ping":
        return run_check(ping=True)
    if args.action == "install":
        install()
    else:
        disable()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
