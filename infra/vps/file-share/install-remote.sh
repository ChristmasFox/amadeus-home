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
python3 - <<'PY'
from pathlib import Path
import re
p=Path('/etc/caddy/Caddyfile')
s=p.read_text()
start='# BEGIN amadeus-file-share\n'
end='# END amadeus-file-share\n'
if start in s or end in s:
    if s.count(start)!=1 or s.count(end)!=1: raise SystemExit('file_share_marker_mismatch')
else:
    block='sub.nyannyan.top {\n'
    if s.count(block)!=1: raise SystemExit('expected_exactly_one_sub_domain_site')
    snippet=Path('/tmp/share.caddy').read_text()
    if not snippet.endswith('\n'): snippet+='\n'
    s=s.replace(block,block+start+snippet+end,1)
# Remove the one-off link route and its scheduled cleanup from the previous handoff.
s=re.sub(r'\n\t@kurisu_temp_[A-Za-z0-9_-]+ path /[A-Za-z0-9_-]+/kurisu-v1-reference\.wav\n\thandle @kurisu_temp_[A-Za-z0-9_-]+ \{.*?\n\t\}\n','\n',s,flags=re.S)
p.write_text(s)
PY
caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile
systemctl daemon-reload
systemctl enable --now amadeus-file-share-cleanup.timer
systemctl reload caddy
systemctl stop 'kurisu-temp-download-cleanup-vxMRQG_5LEnIsj80kNTOFZCU7rqwK7z5.timer' 2>/dev/null || true
rm -f /etc/caddy/Caddyfile.pre-kurisu-download-vxMRQG_5LEnIsj80kNTOFZCU7rqwK7z5
rm -rf /var/lib/caddy/temporary-downloads/vxMRQG_5LEnIsj80kNTOFZCU7rqwK7z5
rm -f /run/kurisu-download-cleanup-vxMRQG_5LEnIsj80kNTOFZCU7rqwK7z5.sh /tmp/amadeus-file-share.py /tmp/amadeus-file-share-cleanup.service /tmp/amadeus-file-share-cleanup.timer /tmp/share.caddy
