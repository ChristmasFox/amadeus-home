#!/usr/bin/env bash
# Opt in to Okabe on the next controlled Lab candidate; this does not restart Lab.
set -Eeuo pipefail
ROOT_DIR="$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)"
source "$ROOT_DIR/scripts/host-profile.sh"
amadeus_host_profile_load "$ROOT_DIR"
case "${1:---dry-run}" in
  --dry-run) APPLY=0 ;;
  --apply) APPLY=1 ;;
  *) printf '%s\n' 'Usage: enable-openclaw-okabe.sh [--dry-run|--apply]' >&2; exit 2 ;;
esac
(($# <= 1)) || { printf '%s\n' 'Unexpected arguments' >&2; exit 2; }
printf 'MACHINE=%s\nMODE=%s\n' "$ORBSTACK_MACHINE" "$([[ "$APPLY" == 1 ]] && printf apply || printf dry-run)"
orb -m "$ORBSTACK_MACHINE" -u root python3 -c '
import os, sys
from pathlib import Path
base = Path(sys.argv[1]); apply = sys.argv[2] == "1"
config = base / "config"
if config.is_symlink() or not config.is_dir(): raise SystemExit("OpenClaw config is not an existing directory")
marker = config / "enable-okabe"
if marker.is_symlink(): raise SystemExit("Okabe marker must not be a symlink")
if marker.exists():
    if not marker.is_file() or marker.read_text().strip() != "enable-okabe-v1": raise SystemExit("Unexpected Okabe marker; refusing to overwrite")
    print("OKABE_OPT_IN=already-enabled")
elif not apply:
    print("OKABE_OPT_IN=would-enable-on-next-candidate")
else:
    fd = os.open(marker, os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_NOFOLLOW", 0), 0o600)
    with os.fdopen(fd, "w") as f:
        f.write("enable-okabe-v1\n"); f.flush(); os.fsync(f.fileno())
    print("OKABE_OPT_IN=enabled-for-next-candidate")
' "$OPENCLAW_DATA_DIR" "$APPLY"
