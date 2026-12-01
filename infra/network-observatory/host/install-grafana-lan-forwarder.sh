#!/bin/bash
set -euo pipefail
umask 077

[[ -n "${ANO_HOST_ADDRESS:-}" ]] || {
  echo "Set ANO_HOST_ADDRESS in the local shell; do not put it in Git." >&2
  exit 2
}
python3 - "$ANO_HOST_ADDRESS" <<'PY'
import ipaddress, sys
address = ipaddress.ip_address(sys.argv[1])
if not isinstance(address, ipaddress.IPv4Address) or not address.is_private:
    raise SystemExit("the LAN forwarder requires a private IPv4 address")
if address.is_unspecified or address.is_reserved or address.is_loopback or address.is_link_local or address.is_multicast:
    raise SystemExit("set ANO_HOST_ADDRESS to a routable private LAN address")
PY

ROOT="$(cd "$(dirname "$0")" && pwd)"
LABEL="com.amadeus.network-observatory-grafana-lan"
SUPPORT="$HOME/Library/Application Support/Amadeus/Network Observatory"
AGENT_DIR="$HOME/Library/LaunchAgents"
LOG_DIR="$HOME/Library/Logs/Amadeus/Network Observatory"
CONFIG="$SUPPORT/grafana-lan-config.json"
PROGRAM="$SUPPORT/grafana-lan-forwarder.py"
PLIST="$AGENT_DIR/$LABEL.plist"

curl --fail --silent --show-error --insecure --max-time 3 \
  https://127.0.0.1:3000/api/health >/dev/null || {
  echo "Loopback Grafana is not healthy at 127.0.0.1:3000; start Compose first." >&2
  exit 1
}

mkdir -p "$SUPPORT" "$AGENT_DIR" "$LOG_DIR"
chmod 0700 "$SUPPORT" "$LOG_DIR"
install -m 0755 "$ROOT/grafana-lan-forwarder.py" "$PROGRAM"
python3 - "$CONFIG" "$ANO_HOST_ADDRESS" <<'PY'
import json, sys
path, address = sys.argv[1:]
with open(path, "w", encoding="utf-8") as output:
    json.dump({
        "bind_address": address,
        "bind_port": 3000,
        "upstream_address": "127.0.0.1",
        "upstream_port": 3000,
    }, output)
    output.write("\n")
PY
chmod 0600 "$CONFIG"

launchctl bootout "gui/$(id -u)" "$PLIST" >/dev/null 2>&1 || true
python3 - "$ANO_HOST_ADDRESS" <<'PY'
import socket, sys
with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as listener:
    try:
        listener.bind((sys.argv[1], 3000))
    except OSError as exc:
        raise SystemExit(f"Grafana LAN listener {sys.argv[1]}:3000 is unavailable: {exc}")
PY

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
        "StandardOutPath": logs + "/grafana-lan.stdout.log",
        "StandardErrorPath": logs + "/grafana-lan.stderr.log",
        "ProcessType": "Background",
    }, output, sort_keys=True)
PY
chmod 0600 "$PLIST"

launchctl bootstrap "gui/$(id -u)" "$PLIST"
launchctl kickstart -k "gui/$(id -u)/$LABEL"
sleep 1
if ! launchctl print "gui/$(id -u)/$LABEL" 2>/dev/null | grep -q 'state = running'; then
  launchctl bootout "gui/$(id -u)" "$PLIST" >/dev/null 2>&1 || true
  echo "LAN forwarder did not start; inspect $LOG_DIR" >&2
  exit 1
fi
curl --fail --silent --show-error --insecure --max-time 5 \
  "https://$ANO_HOST_ADDRESS:3000/api/health" >/dev/null || {
  launchctl bootout "gui/$(id -u)" "$PLIST" >/dev/null 2>&1 || true
  echo "LAN forwarder health check failed; it has been stopped." >&2
  exit 1
}
printf 'Installed %s. Logs: %s\n' "$LABEL" "$LOG_DIR"
