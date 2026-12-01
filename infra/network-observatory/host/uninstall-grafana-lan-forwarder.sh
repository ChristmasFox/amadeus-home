#!/bin/bash
set -euo pipefail

LABEL="com.amadeus.network-observatory-grafana-lan"
SUPPORT="$HOME/Library/Application Support/Amadeus/Network Observatory"
AGENT_DIR="$HOME/Library/LaunchAgents"
PLIST="$AGENT_DIR/$LABEL.plist"

launchctl bootout "gui/$(id -u)" "$PLIST" >/dev/null 2>&1 || true
rm -f "$PLIST" \
  "$SUPPORT/grafana-lan-config.json" \
  "$SUPPORT/grafana-lan-forwarder.py"
printf 'Removed %s. Grafana remains available on loopback.\n' "$LABEL"
