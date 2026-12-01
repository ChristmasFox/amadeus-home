#!/bin/sh
set -eu

STAGE=/tmp/ano-stage
. /etc/ano/config

command -v tcpdump >/dev/null 2>&1 || {
  echo "tcpdump must be installed and validated before applying router configuration" >&2
  exit 2
}
command -v curl >/dev/null 2>&1 || { echo "curl is required" >&2; exit 2; }
command -v ucode >/dev/null 2>&1 || { echo "ucode is required for route sampling" >&2; exit 2; }
command -v sha256sum >/dev/null 2>&1 || { echo "sha256sum is required" >&2; exit 2; }
command -v base64 >/dev/null 2>&1 || { echo "base64 is required" >&2; exit 2; }
[ -s /etc/ano/router-ingest-token ] || { echo "router token is missing" >&2; exit 2; }
[ -s /etc/ano/server.crt ] || { echo "collector certificate is missing" >&2; exit 2; }
[ -f "$STAGE/capture-loop.sh" ] || { echo "staged runtime scripts are missing" >&2; exit 2; }
[ -f "$STAGE/openclash-log-loop.sh" ] || { echo "OpenClash log forwarder is missing" >&2; exit 2; }
[ -f "$STAGE/route-sampler.uc" ] || { echo "route sampler is missing" >&2; exit 2; }
[ -f "$STAGE/init.d/ano-route-sampler" ] || { echo "route sampler service definition is missing" >&2; exit 2; }

mkdir -p /etc/ano/backups /usr/sbin /etc/hotplug.d/iface /tmp/ano/queue /tmp/ano/snapshot-queue
if [ ! -s /etc/ano/backups/system.pre-ano ]; then
  cp -p /etc/config/system /etc/ano/backups/system.pre-ano
fi
if [ -s /etc/config/openclash ] && [ ! -s /etc/ano/backups/openclash.pre-ano ]; then
  cp -p /etc/config/openclash /etc/ano/backups/openclash.pre-ano
fi

copy_mode() {
  source="$1"
  target="$2"
  mode="$3"
  cp "$source" "$target"
  chmod "$mode" "$target"
}

# Stop old processes before replacing their script files. `start` alone is a no-op
# for an already-running procd instance and would leave its old loop in memory.
for service in ano-capture ano-transfer ano-snapshot ano-openclash-log ano-route-sampler; do
  [ -x "/etc/init.d/$service" ] && "/etc/init.d/$service" stop 2>/dev/null || true
done

# Older capture loops did not trap procd's stop signal, so their tcpdump child
# could outlive the supervisor. Reap only tcpdump processes writing ANO .open
# segments, then quarantine those unindexed partial files rather than leaving a
# duplicate capture or treating an interrupted segment as complete.
mkdir -p /tmp/ano/quarantine
for pid in $(pidof tcpdump 2>/dev/null); do
  [ -r "/proc/$pid/cmdline" ] || continue
  command_line=$(tr '\000' ' ' < "/proc/$pid/cmdline" 2>/dev/null || true)
  case "$command_line" in
    *"/tmp/ano/queue/"*.pcap.open*) kill -INT "$pid" 2>/dev/null || true ;;
  esac
done
for pid in $(pidof tail 2>/dev/null); do
  [ -r "/proc/$pid/cmdline" ] || continue
  command_line=$(tr '\000' ' ' < "/proc/$pid/cmdline" 2>/dev/null || true)
  case "$command_line" in
    *"tail -n 0 -F -s 1 /tmp/openclash.log"*) kill "$pid" 2>/dev/null || true ;;
  esac
done
sleep 1
for file in /tmp/ano/queue/*.pcap.open; do
  [ -s "$file" ] || continue
  name=$(basename "$file" .pcap.open)
  mv "$file" "/tmp/ano/quarantine/$name.maintenance-interrupted.pcap"
  logger -t ano-capture "maintenance_interrupted_segment id=$name"
done

for path in /usr/sbin/ano-capture-loop /usr/sbin/ano-transfer-loop /usr/sbin/ano-snapshot-once /usr/sbin/ano-snapshot-loop /usr/sbin/ano-openclash-log-loop /usr/sbin/ano-route-sampler.uc \
	  /etc/init.d/ano-capture /etc/init.d/ano-transfer /etc/init.d/ano-snapshot /etc/init.d/ano-openclash-log /etc/init.d/ano-route-sampler /etc/hotplug.d/iface/99-ano-snapshot; do
  rm -f "$path"
done
copy_mode "$STAGE/capture-loop.sh" /usr/sbin/ano-capture-loop 0750
copy_mode "$STAGE/transfer-loop.sh" /usr/sbin/ano-transfer-loop 0750
copy_mode "$STAGE/snapshot-once.sh" /usr/sbin/ano-snapshot-once 0750
copy_mode "$STAGE/snapshot-loop.sh" /usr/sbin/ano-snapshot-loop 0750
copy_mode "$STAGE/openclash-log-loop.sh" /usr/sbin/ano-openclash-log-loop 0750
copy_mode "$STAGE/route-sampler.uc" /usr/sbin/ano-route-sampler.uc 0750
copy_mode "$STAGE/init.d/ano-capture" /etc/init.d/ano-capture 0755
copy_mode "$STAGE/init.d/ano-transfer" /etc/init.d/ano-transfer 0755
copy_mode "$STAGE/init.d/ano-snapshot" /etc/init.d/ano-snapshot 0755
copy_mode "$STAGE/init.d/ano-openclash-log" /etc/init.d/ano-openclash-log 0755
copy_mode "$STAGE/init.d/ano-route-sampler" /etc/init.d/ano-route-sampler 0755
copy_mode "$STAGE/hotplug.d/iface/99-ano-snapshot" /etc/hotplug.d/iface/99-ano-snapshot 0755
chmod 0600 /etc/ano/config /etc/ano/router-ingest-token
chmod 0644 /etc/ano/server.crt
if [ ! -s /etc/ano/route-sampler.conf ]; then
	cat > /etc/ano/route-sampler.conf <<'ROUTE_CONFIG'
ANO_ROUTE_DETAIL_CLIENT_IP=
ANO_ROUTE_DETAIL_CLIENT_ID=gaming-pc
ROUTE_CONFIG
fi
chmod 0600 /etc/ano/route-sampler.conf

uci set system.@system[0].log_remote='1'
uci set system.@system[0].log_ip="$ANO_HOST_ADDRESS"
uci set system.@system[0].log_port='5514'
uci set system.@system[0].log_proto='udp'
uci commit system
/etc/init.d/log restart

/etc/init.d/ano-capture enable
/etc/init.d/ano-transfer enable
/etc/init.d/ano-snapshot enable
/etc/init.d/ano-openclash-log enable
/etc/init.d/ano-route-sampler enable
/etc/init.d/ano-transfer start
/etc/init.d/ano-snapshot start
/etc/init.d/ano-openclash-log start
/etc/init.d/ano-route-sampler start
/etc/init.d/ano-capture start

# Set the core to low-volume warning output without restarting or starting OpenClash.
# This takes effect only on the next start initiated by the router owner.
if [ -s /etc/config/openclash ]; then
  log_level=$(uci -q get openclash.config.log_level 2>/dev/null || true)
  case "$log_level" in
    0|debug|silent|"")
      uci set openclash.config.log_level=warning
      uci commit openclash
      logger -t ano-openclash-log "OpenClash core log level set to warning for future starts"
      ;;
  esac
fi

rm -rf "$STAGE"
echo "ANO router candidate installed; routes, forwarding policy, DNS policy and firewall rules were not changed."
