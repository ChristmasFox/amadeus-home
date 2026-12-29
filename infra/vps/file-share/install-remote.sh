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
domain='share.nyannyan.top {\n'
legacy='file.nyannyan.top {\n'
fallback='    handle {\n        respond 404\n    }\n}\n'
collector='    import /etc/caddy/amadeus-collector.caddy\n'
snippet=Path('/tmp/share.caddy').read_text().rstrip()
managed=start+snippet+'\n'+end
if start in s:
    i=s.index(start)
    j=s.index(end)+len(end)
    if i >= j:
        raise SystemExit('file_share_marker_mismatch')
    if (s[:i]==domain or s[:i].endswith('\n'+domain)) and s.count(domain)==1 and s[j:].startswith((fallback, collector+fallback)):
        s=s[:i]+managed+s[j:]
    elif (s[:i]==legacy or s[:i].endswith('\n'+legacy)) and s[j:].startswith(fallback) and domain not in s:
        s=s[:i-len(legacy)]+domain+managed+s[j:]
    else:
        raise SystemExit('file_domain_already_configured')
elif domain in s:
    raise SystemExit('file_domain_already_configured')
else:
    s+='\n'+domain+managed+fallback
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
