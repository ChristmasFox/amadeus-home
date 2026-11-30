#!/bin/bash
set -euo pipefail
umask 077

for variable in ANO_HOST_ADDRESS ANO_ROUTER_IP; do
  [[ -n "${!variable:-}" ]] || { echo "Set $variable in the local shell; do not put it in Git." >&2; exit 2; }
done
python3 - "$ANO_HOST_ADDRESS" "$ANO_ROUTER_IP" <<'PY'
import ipaddress, sys
for value in sys.argv[1:]:
    address = ipaddress.ip_address(value)
    if not isinstance(address, ipaddress.IPv4Address):
        raise SystemExit("the candidate relay currently requires IPv4")
PY

ROOT="$(cd "$(dirname "$0")" && pwd)"
LABEL="com.amadeus.network-observatory-relay"
SUPPORT="$HOME/Library/Application Support/Amadeus/Network Observatory"
AGENT_DIR="$HOME/Library/LaunchAgents"
LOG_DIR="$HOME/Library/Logs/Amadeus/Network Observatory"
CONFIG="$SUPPORT/relay-config.json"
PROGRAM="$SUPPORT/syslog-relay.py"
PLIST="$AGENT_DIR/$LABEL.plist"

mkdir -p "$SUPPORT" "$AGENT_DIR" "$LOG_DIR"
chmod 0700 "$SUPPORT" "$LOG_DIR"
install -m 0755 "$ROOT/syslog-relay.py" "$PROGRAM"
python3 - "$CONFIG" "$ANO_HOST_ADDRESS" "$ANO_ROUTER_IP" <<'PY'
import json, sys
path, host, router = sys.argv[1:]
with open(path, "w", encoding="utf-8") as output:
    json.dump({"host_address": host, "router_address": router}, output)
    output.write("\n")
PY
chmod 0600 "$CONFIG"

python3 - "$PLIST" "$LABEL" "$(command -v python3)" "$PROGRAM" "$CONFIG" "$LOG_DIR" <<'PY'
import plistlib, sys
path, label, python, program, config, logs = sys.argv[1:]
with open(path, "wb") as output:
    plistlib.dump({
        "Label": label,
        "ProgramArguments": [python, program, config],
        "RunAtLoad": True,
        "KeepAlive": True,
        "ThrottleInterval": 10,
        "StandardOutPath": logs + "/relay.stdout.log",
        "StandardErrorPath": logs + "/relay.stderr.log",
        "ProcessType": "Background",
    }, output, sort_keys=True)
PY
chmod 0600 "$PLIST"

launchctl bootout "gui/$(id -u)" "$PLIST" >/dev/null 2>&1 || true
curl --fail --silent --show-error --insecure --max-time 3 https://127.0.0.1:18444/healthz >/dev/null || {
  echo "Loopback collector is not healthy at 127.0.0.1:18444; start Compose first." >&2
  exit 1
}
python3 - "$ANO_HOST_ADDRESS" <<'PY'
import socket, sys
host = sys.argv[1]
for kind, port, socktype in (("Syslog UDP", 5514, socket.SOCK_DGRAM), ("ingest TCP", 8443, socket.SOCK_STREAM)):
    with socket.socket(socket.AF_INET, socktype) as listener:
        try:
            listener.bind((host, port))
        except OSError as exc:
            raise SystemExit(f"{kind} listener {host}:{port} is unavailable: {exc}")
PY
launchctl bootstrap "gui/$(id -u)" "$PLIST"
launchctl kickstart -k "gui/$(id -u)/$LABEL"
sleep 1
if ! launchctl print "gui/$(id -u)/$LABEL" 2>/dev/null | grep -q 'state = running'; then
  launchctl bootout "gui/$(id -u)" "$PLIST" >/dev/null 2>&1 || true
  echo "LaunchAgent did not start; inspect $LOG_DIR" >&2
  exit 1
fi
printf 'Installed %s. Logs: %s\n' "$LABEL" "$LOG_DIR"
