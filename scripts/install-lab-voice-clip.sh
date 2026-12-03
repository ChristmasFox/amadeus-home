#!/usr/bin/env bash
# Install a user-selected local voice clip into Lab's persistent data volume.
set -Eeuo pipefail
if [[ "${1:-}" != --apply || $# -ne 2 ]]; then
  echo 'Usage: install-lab-voice-clip.sh --apply /absolute/path/to/tuturu.ogg' >&2
  exit 2
fi
file="$2"
[[ "$file" = /* && -f "$file" && ! -L "$file" ]] || { echo 'Invalid source file' >&2; exit 1; }
[[ "$(head -c 4 "$file")" == OggS ]] || { echo 'Expected Ogg audio' >&2; exit 1; }
size=$(wc -c < "$file")
((size >= 64 && size <= 1048576)) || { echo 'Invalid audio size' >&2; exit 1; }
orb -m nyannyan -u root sh -c 'umask 077; install -d -o 1000 -g 1000 -m 0700 /DATA/AppData/openclaw/data/voice-clips; tmp=$(mktemp /DATA/AppData/openclaw/data/voice-clips/.tuturu.XXXXXX); trap '\''rm -f "$tmp"'\'' EXIT; cat > "$tmp"; chown 1000:1000 "$tmp"; chmod 600 "$tmp"; mv -f "$tmp" /DATA/AppData/openclaw/data/voice-clips/tuturu-v1.ogg' < "$file"
echo 'LAB_VOICE_CLIP=installed'
