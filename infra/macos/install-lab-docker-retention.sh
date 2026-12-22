#!/bin/bash
set -euo pipefail
umask 077
cd "$(dirname "$0")"
label=com.amadeus.lab-docker-retention
target="gui/$(id -u)"
script="$HOME/Library/Application Support/Amadeus/lab_docker_retention.py"
plist="$HOME/Library/LaunchAgents/$label.plist"
log="$HOME/Library/Logs/Amadeus/docker-retention.log"
python=/opt/homebrew/opt/python@3.11/bin/python3.11
test -x "$python"
mkdir -p "$(dirname "$script")" "$(dirname "$plist")" "$(dirname "$log")"
"$python" -I - "$label" "$script" "$log" "$plist.new" "$python" <<'PY'
import plistlib
import sys
label, script, log, destination, python = sys.argv[1:]
with open(destination, "wb") as output:
    plistlib.dump({
        "Label": label,
        "ProgramArguments": [python, "-I", "-u", script, "--apply"],
        "EnvironmentVariables": {"PATH": "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"},
        "StartCalendarInterval": {"Hour": 4, "Minute": 35},
        "ProcessType": "Background",
        "StandardOutPath": log,
        "StandardErrorPath": log,
    }, output)
PY
plutil -lint "$plist.new"
if launchctl print "$target/$label" >/dev/null 2>&1; then
  if launchctl print "$target/$label" | grep 'state = running' >/dev/null; then
    echo "Cleanup is running. Retry installation later." >&2
    exit 1
  fi
  launchctl bootout "$target/$label"
fi
for file in "$script" "$plist"; do
  if [[ -f "$file" ]]; then cp -p "$file" "$file.previous"; fi
done
install -m 600 lab_docker_retention.py "$script"
mv "$plist.new" "$plist"
launchctl bootstrap "$target" "$plist"
