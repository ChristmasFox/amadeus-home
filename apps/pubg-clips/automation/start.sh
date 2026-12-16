#!/bin/bash
set -euo pipefail
umask 077
here=$(cd "$(dirname "$0")" && pwd)
root=$(cd "$here/../../.." && pwd)
state=${PUBG_CLIPS_STATE_DIR:-"$HOME/Library/Application Support/Amadeus/PubgClips"}
python=${PUBG_CLIPS_PYTHON:-"$HOME/.local/share/amadeus/clips-venv/bin/python"}
mode=${1:-check}
cd "$state/automation"
export PYTHONPATH="$root/apps/pubg-clips" PYTHONDONTWRITEBYTECODE=1
export PUBG_CLIPS_STATE_DIR="$state" PUBG_CLIPS_PYTHON="$python"
source "$root/scripts/host-profile.sh"
amadeus_host_profile_load "$root"
[[ "$ORBSTACK_MACHINE" == "$(cat machine)" && "$OPENCLAW_DATA_DIR" == "$(cat data-dir)" ]] || exit 2
[[ -s player && -s model && -x "$python" ]] || exit 2
PUBG_CLIPS_PLAYER_ID=$(cat player)
PUBG_CLIPS_MODEL=$(cat model)
export PUBG_CLIPS_PLAYER_ID PUBG_CLIPS_MODEL
case "$mode" in
  pin)
    # Explicit first-time pairing. Never replace an existing owner pin.
    tmp=$(mktemp .pin.XXXXXX)
    trap 'rm -f "$tmp"' EXIT
    orb -m "$ORBSTACK_MACHINE" -u root docker exec -w /app openclaw node --input-type=module \
      -e "$(cat "$here/send.mjs")" pin > "$tmp"
    grep -Eq '^[a-f0-9]{64}$' "$tmp"
    ln "$tmp" recipient.sha
    exit 0 ;;
esac
[[ -s recipient.sha ]] || exit 2
case "$mode" in
  refresh) exec /bin/bash "$root/scripts/refresh-intelligence-snapshot.sh" --apply --restart ;;
  watch) exec "$python" -m clips --config "$state/home.json" watch --machine "$ORBSTACK_MACHINE" --outbox "$OPENCLAW_DATA_DIR/notifications" ;;
  send) exec "$python" "$here/deliver.py" "$state/home.json" "$ORBSTACK_MACHINE" ;;
  check) exec "$python" "$here/install.py" --check ;;
  notices) exec "$python" "$here/notices.py" "$state" "$ORBSTACK_MACHINE" "$OPENCLAW_DATA_DIR/notifications" ;;
  cron) exec orb -m "$ORBSTACK_MACHINE" -u root docker exec -w /app openclaw node --input-type=module \
          -e "$(cat "$here/cron.mjs")" -- "${2:-status}" ;;
  verify)
    [[ ${2:-} =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}$ ]] || exit 2
    receipt=$("$python" -c 'import json,sys;print(json.load(open(sys.argv[1]))["receipt"])' "$2.sent")
    [[ "$receipt" =~ ^[a-f0-9]{12}$ ]] || exit 2
    orb -m "$ORBSTACK_MACHINE" -u root docker logs --since 24h openclaw 2>&1 |
      orb -m "$ORBSTACK_MACHINE" -u root docker exec -i -w /app openclaw node --input-type=module \
        -e "$(cat "$here/check.mjs")" "$receipt" ;;
  *) exit 2 ;;
esac
