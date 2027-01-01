#!/bin/bash
# Sourced by manage-*.sh. All agents run in the current user's GUI domain.
TARGET="gui/$(id -u)"

launchd_loaded() {
  launchctl print "$TARGET/$1" >/dev/null 2>&1
}

launchd_status() {
  launchctl print "$TARGET/$1" 2>/dev/null | grep -E 'state =|pid =|last exit code ='
}

launchd_bootout() {
  launchctl bootout "$TARGET/$1" 2>/dev/null || true
}

launchd_require_operator() {
  [[ -n "$1" && "$(hostname -s)" == "$1" ]] || { echo 'operator host profile required' >&2; exit 1; }
}

# The image bridge and debug UI share the same reload policy.
launchd_reload_image_agent() {
  local label="$1" plist="$2" name="$3" attempt
  launchd_bootout "$label"
  for attempt in {1..10}; do
    if launchctl bootstrap "$TARGET" "$plist" 2>/dev/null; then
      launchctl enable "$TARGET/$label"
      return
    fi
    sleep 1
  done
  echo "$name LaunchAgent could not be loaded; inspect launchd state" >&2
  exit 1
}
