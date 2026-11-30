#!/bin/sh
set -eu

STAGE=/tmp/ano-stage
. /etc/ano/config

command -v tcpdump >/dev/null 2>&1 || {
  echo "tcpdump must be installed and validated before applying router configuration" >&2
  exit 2
}
command -v curl >/dev/null 2>&1 || { echo "curl is required" >&2; exit 2; }
command -v sha256sum >/dev/null 2>&1 || { echo "sha256sum is required" >&2; exit 2; }
command -v base64 >/dev/null 2>&1 || { echo "base64 is required" >&2; exit 2; }
[ -s /etc/ano/router-ingest-token ] || { echo "router token is missing" >&2; exit 2; }
[ -s /etc/ano/server.crt ] || { echo "collector certificate is missing" >&2; exit 2; }
[ -f "$STAGE/capture-loop.sh" ] || { echo "staged runtime scripts are missing" >&2; exit 2; }

mkdir -p /etc/ano/backups /usr/sbin /etc/hotplug.d/iface /tmp/ano/queue /tmp/ano/snapshot-queue
if [ ! -s /etc/ano/backups/system.pre-ano ]; then
  cp -p /etc/config/system /etc/ano/backups/system.pre-ano
fi

for path in /usr/sbin/ano-capture-loop /usr/sbin/ano-transfer-loop /usr/sbin/ano-snapshot-once /usr/sbin/ano-snapshot-loop \
  /etc/init.d/ano-capture /etc/init.d/ano-transfer /etc/init.d/ano-snapshot /etc/hotplug.d/iface/99-ano-snapshot; do
  rm -f "$path"
done
install -m 0750 "$STAGE/capture-loop.sh" /usr/sbin/ano-capture-loop
install -m 0750 "$STAGE/transfer-loop.sh" /usr/sbin/ano-transfer-loop
install -m 0750 "$STAGE/snapshot-once.sh" /usr/sbin/ano-snapshot-once
install -m 0750 "$STAGE/snapshot-loop.sh" /usr/sbin/ano-snapshot-loop
install -m 0755 "$STAGE/init.d/ano-capture" /etc/init.d/ano-capture
install -m 0755 "$STAGE/init.d/ano-transfer" /etc/init.d/ano-transfer
install -m 0755 "$STAGE/init.d/ano-snapshot" /etc/init.d/ano-snapshot
install -m 0755 "$STAGE/hotplug.d/iface/99-ano-snapshot" /etc/hotplug.d/iface/99-ano-snapshot
chmod 0600 /etc/ano/config /etc/ano/router-ingest-token
chmod 0644 /etc/ano/server.crt

uci set system.@system[0].log_remote='1'
uci set system.@system[0].log_ip="$ANO_HOST_ADDRESS"
uci set system.@system[0].log_port='5514'
uci set system.@system[0].log_proto='udp'
uci commit system
/etc/init.d/log restart

/etc/init.d/ano-capture enable
/etc/init.d/ano-transfer enable
/etc/init.d/ano-snapshot enable
/etc/init.d/ano-transfer start
/etc/init.d/ano-snapshot start
/etc/init.d/ano-capture start

rm -rf "$STAGE"
echo "ANO router candidate installed; forwarding rules and OpenClash settings were not changed."
