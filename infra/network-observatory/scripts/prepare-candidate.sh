#!/usr/bin/env bash
set -euo pipefail
umask 077

if [[ -z "${ANO_HOST_ADDRESS:-}" || -z "${ANO_ROUTER_IP:-}" ]]; then
  echo "Set ANO_HOST_ADDRESS and ANO_ROUTER_IP for this local environment." >&2
  exit 2
fi
python3 - "$ANO_HOST_ADDRESS" "$ANO_ROUTER_IP" <<'PY'
import ipaddress, sys
for value in sys.argv[1:]:
    ipaddress.ip_address(value)
PY

APP_DIR="${ANO_APP_DIR:-/var/lib/casaos/apps/network-observatory}"
DATA_DIR="${ANO_DATA_DIR:-/DATA/AppData/network-observatory}"
SECRETS_DIR="$DATA_DIR/secrets"
ARCHIVE_ROOT="${ANO_ARCHIVE_MOUNT:-/Volumes/Avalon}"
ARCHIVE_DIR="$ARCHIVE_ROOT/Amadeus/network-observatory"
RUNTIME_ENV="$DATA_DIR/runtime.env"

[[ -f "$APP_DIR/compose.yaml" ]] || { echo "Missing compose.yaml in $APP_DIR" >&2; exit 2; }
mountpoint -q /Volumes || { echo "OrbStack /Volumes share is not mounted" >&2; exit 2; }
[[ -d "$ARCHIVE_ROOT" ]] || { echo "Avalon path is unavailable: $ARCHIVE_ROOT" >&2; exit 2; }
[[ -w "$ARCHIVE_ROOT" ]] || { echo "Archive mount is not writable" >&2; exit 2; }
command -v openssl >/dev/null || { echo "openssl is required" >&2; exit 2; }

mkdir -p "$DATA_DIR" "$SECRETS_DIR" "$ARCHIVE_DIR" \
  "$DATA_DIR/loki" "$DATA_DIR/victoriametrics" "$DATA_DIR/alloy" "$DATA_DIR/grafana" "$DATA_DIR/state" \
  "$ARCHIVE_DIR/pcap" "$ARCHIVE_DIR/snapshots" "$ARCHIVE_DIR/manifests/pcap" \
  "$ARCHIVE_DIR/manifests/snapshots" "$ARCHIVE_DIR/indexes" "$ARCHIVE_DIR/quarantine" \
  "$APP_DIR"

MARKER_SECRET="$SECRETS_DIR/archive-volume-marker"
MARKER_ON_VOLUME="$ARCHIVE_DIR/.ano-volume-id"
if [[ -e "$MARKER_SECRET" || -e "$MARKER_ON_VOLUME" ]]; then
  [[ -f "$MARKER_SECRET" && -f "$MARKER_ON_VOLUME" ]] || {
    echo "Archive identity marker is incomplete; refusing to initialize it automatically" >&2
    exit 2
  }
  cmp -s "$MARKER_SECRET" "$MARKER_ON_VOLUME" || {
    echo "Archive identity mismatch; refusing writes" >&2
    exit 2
  }
else
  openssl rand -hex 32 > "$MARKER_SECRET"
  install -m 0644 "$MARKER_SECRET" "$MARKER_ON_VOLUME"
fi

create_secret() {
  local path="$1"
  local kind="$2"
  [[ -s "$path" ]] && return
  case "$kind" in
    token|password) openssl rand -hex 32 > "$path" ;;
    *) echo "Unknown secret type" >&2; return 2 ;;
  esac
  chmod 0600 "$path"
}
create_secret "$SECRETS_DIR/router-ingest-token" token
create_secret "$SECRETS_DIR/grafana-admin-password" password

if [[ ! -s "$SECRETS_DIR/tls-server.crt" || ! -s "$SECRETS_DIR/tls-server.key" ]]; then
  rm -f "$SECRETS_DIR/tls-server.crt" "$SECRETS_DIR/tls-server.key"
  openssl req -x509 -newkey rsa:3072 -nodes -days 365 \
    -keyout "$SECRETS_DIR/tls-server.key" \
    -out "$SECRETS_DIR/tls-server.crt" \
    -subj "/CN=amadeus-network-observatory" \
    -addext "subjectAltName=IP:$ANO_HOST_ADDRESS,IP:127.0.0.1,DNS:localhost"
  chmod 0600 "$SECRETS_DIR/tls-server.key"
  chmod 0644 "$SECRETS_DIR/tls-server.crt"
fi

for pair in "10001:$DATA_DIR/loki" "10002:$DATA_DIR/victoriametrics" "473:$DATA_DIR/alloy" "472:$DATA_DIR/grafana" "10000:$DATA_DIR/state"; do
  uid="${pair%%:*}"
  path="${pair#*:}"
  chown -R "$uid:$uid" "$path"
  chmod 0750 "$path"
done
chown -R 10000:10000 "$ARCHIVE_DIR/pcap" "$ARCHIVE_DIR/snapshots" \
  "$ARCHIVE_DIR/manifests" "$ARCHIVE_DIR/indexes" "$ARCHIVE_DIR/quarantine"
chmod 0750 "$ARCHIVE_DIR/pcap" "$ARCHIVE_DIR/snapshots" \
  "$ARCHIVE_DIR/manifests" "$ARCHIVE_DIR/indexes" "$ARCHIVE_DIR/quarantine"
# Compose's local file-backed secrets preserve source-file permissions. The secrets directory
# itself is private to root; 0444 lets only the specific containers mounting each secret read it.
chmod 0444 "$SECRETS_DIR/router-ingest-token" "$SECRETS_DIR/grafana-admin-password" \
  "$SECRETS_DIR/archive-volume-marker" "$SECRETS_DIR/tls-server.key"

cat > "$RUNTIME_ENV" <<EOF
ANO_DATA_DIR=$DATA_DIR
ANO_ARCHIVE_DIR=$ARCHIVE_DIR
ANO_SECRETS_DIR=$SECRETS_DIR
ANO_ROUTER_IP=$ANO_ROUTER_IP
ANO_HOST_ADDRESS=$ANO_HOST_ADDRESS
ANO_MAX_PCAP_BYTES=25165824
ANO_PCAP_QUOTA_BYTES=21474836480
ANO_SNAPSHOT_QUOTA_BYTES=2147483648
ANO_QUARANTINE_QUOTA_BYTES=536870912
EOF
chmod 0600 "$RUNTIME_ENV"

printf 'Prepared ANO candidate paths and secrets.\nRuntime env: %s\nArchive marker: %s\n' \
  "$RUNTIME_ENV" "$MARKER_ON_VOLUME"
