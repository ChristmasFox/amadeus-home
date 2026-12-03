#!/bin/bash
set -Eeuo pipefail
[[ "${1:-}" == "--apply" ]] || { echo 'Usage: install-remote.sh --apply' >&2; exit 2; }
ROOT=/var/lib/caddy/file-share
META=/var/lib/amadeus-file-share/metadata
INBOX=/var/lib/amadeus-file-share/inbox
install -D -o root -g root -m 0755 /tmp/amadeus-file-share.py /usr/local/libexec/amadeus-file-share.py
install -D -o root -g root -m 0644 /tmp/amadeus-file-share-cleanup.service /etc/systemd/system/amadeus-file-share-cleanup.service
install -D -o root -g root -m 0644 /tmp/amadeus-file-share-cleanup.timer /etc/systemd/system/amadeus-file-share-cleanup.timer
install -d -o root -g caddy -m 0750 "$ROOT"
install -d -o root -g root -m 0700 "$META" "$INBOX"
backup=$(mktemp /etc/caddy/Caddyfile.file-share-backup.XXXXXX)
candidate=$(mktemp /etc/caddy/Caddyfile.file-share-candidate.XXXXXX)
cp -p /etc/caddy/Caddyfile "$backup"
trap 'rm -f "$candidate"' EXIT
python3 - "$candidate" <<'PYCODE'
from pathlib import Path
import sys
s=Path('/etc/caddy/Caddyfile').read_text()
start='# BEGIN amadeus-file-share\n'
end='# END amadeus-file-share\n'
if (start in s) != (end in s) or s.count(start)>1 or s.count(end)>1:
    raise SystemExit('file_share_marker_mismatch')
if start in s:
    i=s.index(start); j=s.index(end,i)+len(end)
    old_suffix='    handle {\n        respond 404\n    }\n}\n'
    prefixes=('file.nyannyan.top {\n', 'share.nyannyan.top {\n')
    old_prefix=next((prefix for prefix in prefixes if s[:i].endswith(prefix)), None)
    if old_prefix and s[j:].startswith(old_suffix):
        s=s[:i-len(old_prefix)]+s[j+len(old_suffix):]
    else:
        s=s[:i]+s[j:]
if 'share.nyannyan.top {' in s:
    raise SystemExit('file_domain_already_configured')
snippet=Path('/tmp/share.caddy').read_text().rstrip()
s += '\nshare.nyannyan.top {\n' + start + snippet + '\n' + end + '    handle {\n        respond 404\n    }\n}\n'
Path(sys.argv[1]).write_text(s)
PYCODE
caddy validate --config "$candidate" --adapter caddyfile
install -o root -g root -m 0644 "$candidate" /etc/caddy/Caddyfile
if ! systemctl reload caddy; then
  cp -p "$backup" /etc/caddy/Caddyfile
  systemctl reload caddy || true
  exit 1
fi
systemctl daemon-reload
systemctl enable --now amadeus-file-share-cleanup.timer
rm -f /tmp/amadeus-file-share.py /tmp/amadeus-file-share-cleanup.service /tmp/amadeus-file-share-cleanup.timer /tmp/share.caddy
