#!/bin/bash
set -euo pipefail

LABEL="com.amadeus.network-observatory-relay"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
SUPPORT="$HOME/Library/Application Support/Amadeus/Network Observatory"
LOG_DIR="$HOME/Library/Logs/Amadeus/Network Observatory"

if [[ -f "$PLIST" ]]; then
  launchctl bootout "gui/$(id -u)" "$PLIST" >/dev/null 2>&1 || true
  rm -f "$PLIST"
fi
rm -rf "$SUPPORT"
printf 'Removed %s; relay logs retained at %s\n' "$LABEL" "$LOG_DIR"
