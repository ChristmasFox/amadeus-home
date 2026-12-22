#!/bin/bash
set -euo pipefail
token="$HOME/Library/Application Support/Amadeus/StickerService/token"
[[ -f "$token" && "$(stat -f %Lp "$token")" == 600 ]]
orb -m nyannyan -u root bash -c '
  set -euo pipefail
  umask 077
  dst=/DATA/AppData/openclaw/secrets/amadeus-sticker-token
  if [[ -e "$dst" ]]; then
    cmp -s - "$dst" || { echo "Existing sticker credential differs" >&2; exit 1; }
    exit 0
  fi
  tmp=$(mktemp "$dst.XXXXXX")
  cat > "$tmp"
  chmod 400 "$tmp"
  chown 1000:1000 "$tmp"
  mv "$tmp" "$dst"
' < "$token"
