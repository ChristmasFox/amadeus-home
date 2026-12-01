#!/usr/bin/env bash
set -euo pipefail

for variable in ANO_HOST_ADDRESS ANO_ROUTER_IP ANO_SSH_KEY; do
  [[ -n "${!variable:-}" ]] || { echo "Set $variable in the local shell; do not put it in Git." >&2; exit 2; }
done
python3 - "$ANO_HOST_ADDRESS" "$ANO_ROUTER_IP" <<'PY'
import ipaddress, sys
for value in sys.argv[1:]:
    ipaddress.ip_address(value)
PY
[[ -r "$ANO_SSH_KEY" ]] || { echo "SSH identity is not readable" >&2; exit 2; }

ROUTER_TARGET="root@$ANO_ROUTER_IP"
SSH=(ssh -i "$ANO_SSH_KEY" -o IdentitiesOnly=yes -o BatchMode=yes -o StrictHostKeyChecking=yes)
OPENWRT_DIR="$(cd "$(dirname "$0")/../openwrt" && pwd)"
SECRETS_DIR="/DATA/AppData/network-observatory/secrets"
BACKUP_DIR="${ANO_ROUTER_BACKUP_DIR:-$(pwd)/work/router-backups/$(date -u '+%Y%m%dT%H%M%SZ')}"
TEMP_DIR="$(mktemp -d /tmp/ano-router-deploy.XXXXXX)"
trap 'rm -rf "$TEMP_DIR"' EXIT

mkdir -p "$BACKUP_DIR"
chmod 0700 "$BACKUP_DIR"
"${SSH[@]}" "$ROUTER_TARGET" 'if [ -s /etc/ano/backups/system.pre-ano ]; then cat /etc/ano/backups/system.pre-ano; else cat /etc/config/system; fi' > "$BACKUP_DIR/system.pre-ano"
chmod 0600 "$BACKUP_DIR/system.pre-ano"

# Install only the small packet-capture utility if absent; do not change router packages otherwise.
"${SSH[@]}" "$ROUTER_TARGET" 'command -v tcpdump >/dev/null 2>&1 || apk add tcpdump'
# The snapshot envelope uses base64 to preserve arbitrary command output as valid JSON.
"${SSH[@]}" "$ROUTER_TARGET" 'command -v base64 >/dev/null 2>&1 || apk add coreutils-base64'

# Ensure the generated certificate covers the address used by OpenWrt.
orb -m nyannyan -u root cat "$SECRETS_DIR/tls-server.crt" | openssl x509 -checkip "$ANO_HOST_ADDRESS" -noout >/dev/null

"${SSH[@]}" "$ROUTER_TARGET" 'umask 077; mkdir -p /etc/ano /tmp/ano-stage'
orb -m nyannyan -u root cat "$SECRETS_DIR/tls-server.crt" | "${SSH[@]}" "$ROUTER_TARGET" 'umask 077; cat > /etc/ano/server.crt'
orb -m nyannyan -u root cat "$SECRETS_DIR/router-ingest-token" | "${SSH[@]}" "$ROUTER_TARGET" 'umask 077; cat > /etc/ano/router-ingest-token'
orb -m nyannyan -u root cat "$SECRETS_DIR/router-ingest-token" | "${SSH[@]}" "$ROUTER_TARGET" 'umask 077; token=$(cat); printf "%s\n" "cacert = \"/etc/ano/server.crt\"" "header = \"Authorization: Bearer $token\"" > /etc/ano/curl.conf; unset token'

cat > "$TEMP_DIR/config" <<EOF
ANO_HOST_ADDRESS=$ANO_HOST_ADDRESS
ANO_ROUTER_IP=$ANO_ROUTER_IP
ANO_CAPTURE_INTERFACE=br-lan
ANO_SNAPLEN=96
ANO_SEGMENT_SECONDS=300
ANO_SEGMENT_BYTES=6291456
ANO_QUEUE_LIMIT_BYTES=209715200
EOF
"${SSH[@]}" "$ROUTER_TARGET" 'umask 077; cat > /etc/ano/config' < "$TEMP_DIR/config"

# A short sample is kept outside the persistent queue. It checks capture support and timestamps;
# capture starts without requiring a device inventory or a client to be online.
"${SSH[@]}" "$ROUTER_TARGET" 'mkdir -p /tmp/ano/sample; tcpdump -n -U -i br-lan -s 96 -B 1024 -c 100 -w /tmp/ano/sample/probe.pcap >/dev/null 2>/tmp/ano/sample/probe.stats & p=$!; sleep 10; kill -INT "$p" 2>/dev/null || true; wait "$p" 2>/dev/null || true; test -s /tmp/ano/sample/probe.pcap; test "$(wc -c < /tmp/ano/sample/probe.pcap)" -ge 24; tcpdump -r /tmp/ano/sample/probe.pcap -n -q -c 1 >/dev/null 2>&1'
"${SSH[@]}" "$ROUTER_TARGET" 'rm -rf /tmp/ano/sample'

tar --format=ustar -czf - -C "$OPENWRT_DIR" \
	  capture-loop.sh transfer-loop.sh snapshot-once.sh snapshot-loop.sh openclash-log-loop.sh route-sampler.uc install-runtime.sh \
  init.d hotplug.d | "${SSH[@]}" "$ROUTER_TARGET" 'mkdir -p /tmp/ano-stage; tar -xzf - -C /tmp/ano-stage; chmod 0755 /tmp/ano-stage/install-runtime.sh; /tmp/ano-stage/install-runtime.sh'

printf 'Router candidate installed. Backup: %s\n' "$BACKUP_DIR/system.pre-ano"
