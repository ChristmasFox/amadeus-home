#!/bin/sh
set -u

. /etc/ano/config
QUEUE=/tmp/ano/snapshot-queue
mkdir -p "$QUEUE" /tmp/ano/snapshot-work
umask 077

trigger="${1:-scheduled}"
case "$trigger" in scheduled|interface_event|service_event|manual) ;; *) trigger=manual ;; esac
snapshot_id="$(date -u '+%Y%m%dT%H%M%SZ')-$$"
captured_at="$(date -u '+%Y-%m-%dT%H:%M:%SZ')"
work="/tmp/ano/snapshot-work/$snapshot_id"
mkdir -p "$work"

capture_section() {
  name="$1"
  shift
  file="$work/$name"
  if "$@" > "$file" 2>&1; then status=ok; else status=unavailable; fi
  encoded=$(base64 < "$file" | tr -d '\n')
  digest=$(sha256sum "$file" | awk '{print $1}')
  printf '"%s":{"status":"%s","encoding":"base64","sha256":"%s","data_base64":"%s"}' \
    "$name" "$status" "$digest" "$encoded"
}

system_info() {
  printf 'utc='; date -u '+%Y-%m-%dT%H:%M:%SZ'
  printf 'uptime='; cat /proc/uptime
  printf 'loadavg='; cat /proc/loadavg
  printf 'memory='; cat /proc/meminfo
  printf 'filesystem='; df -k /overlay /tmp
  ubus call system board 2>/dev/null || true
}
interfaces() {
  ip address show
  ip -s link show
  bridge link show 2>/dev/null || true
}
routes4() { ip -4 route show table all; ip -4 rule show; }
routes6() { ip -6 route show table all; ip -6 rule show; }
firewall_state() { nft -a list ruleset; }
conntrack_state() {
  printf 'count='; cat /proc/sys/net/netfilter/nf_conntrack_count 2>/dev/null || echo unavailable
  printf 'max='; cat /proc/sys/net/netfilter/nf_conntrack_max 2>/dev/null || echo unavailable
  cat /proc/net/stat/nf_conntrack 2>/dev/null || true
}
dns_state() {
  printf '%s\n' '--- resolver file ---'
  cat /tmp/resolv.conf.d/resolv.conf.auto 2>/dev/null || true
  printf '%s\n' '--- resolver processes ---'
  pidof dnsmasq unbound 2>/dev/null || true
}
openclash_state() {
  printf 'openclash_package='; apk info -v luci-app-openclash 2>/dev/null || echo unavailable
  printf 'openclash_enabled='; uci -q get openclash.config.enable 2>/dev/null || echo unavailable
  printf 'mode='; uci -q get openclash.config.en_mode 2>/dev/null || echo unavailable
  printf 'dns_mode='; uci -q get openclash.config.dns_mode 2>/dev/null || echo unavailable
  printf 'mihomo_pid='; pidof mihomo 2>/dev/null || echo stopped
  printf 'openclash_log_bytes='; wc -c < /tmp/openclash.log 2>/dev/null || echo unavailable
}

first=1
section_hash_input="$work/section-hashes"
: > "$section_hash_input"
{
  printf '{"schema_version":1,"snapshot_id":"%s","source_device":"immortalwrt","captured_at":"%s","trigger":"%s","collector_version":"ano-openwrt-v1","sections":{' "$snapshot_id" "$captured_at" "$trigger"
  for section in system interfaces routes_v4 routes_v6 firewall conntrack dns openclash; do
    [ "$first" -eq 1 ] || printf ','
    first=0
    case "$section" in
      system) capture_section "$section" system_info ;;
      interfaces) capture_section "$section" interfaces ;;
      routes_v4) capture_section "$section" routes4 ;;
      routes_v6) capture_section "$section" routes6 ;;
      firewall) capture_section "$section" firewall_state ;;
      conntrack) capture_section "$section" conntrack_state ;;
      dns) capture_section "$section" dns_state ;;
      openclash) capture_section "$section" openclash_state ;;
    esac
    sha256sum "$work/$section" 2>/dev/null | awk '{print $1}' >> "$section_hash_input"
  done
  printf '}}\n'
} > "$work/$snapshot_id.json"

current_hash=$(sha256sum "$section_hash_input" | awk '{print $1}')
previous_hash=$(cat /tmp/ano/last-snapshot-hash 2>/dev/null || true)
if [ -n "$previous_hash" ] && [ "$previous_hash" != "$current_hash" ] && [ "$trigger" = scheduled ]; then
  trigger=service_event
  # Preserve the reason for a new snapshot without copying unfiltered router configuration.
  sed -i "s/\"trigger\":\"scheduled\"/\"trigger\":\"service_event\"/" "$work/$snapshot_id.json"
fi
sed -i "s/\"sections\":/\"state_hash\":\"$current_hash\",\"previous_state_hash\":\"$previous_hash\",\"sections\":/" "$work/$snapshot_id.json"
printf '%s\n' "$current_hash" > /tmp/ano/last-snapshot-hash

size=$(wc -c < "$work/$snapshot_id.json")
if [ "$size" -gt 2097152 ]; then
  logger -t ano-snapshot "snapshot_too_large id=$snapshot_id bytes=$size"
  rm -rf "$work"
  exit 1
fi
mv "$work/$snapshot_id.json" "$QUEUE/$snapshot_id.json"
queued=$(du -sk "$QUEUE" | awk '{print $1 * 1024}')
while [ "$queued" -gt 16777216 ]; do
  oldest=$(ls -1 "$QUEUE"/*.json 2>/dev/null | sort | head -n 1)
  [ -n "$oldest" ] || break
  rm -f "$oldest"
  logger -t ano-snapshot "snapshot_queue_drop_oldest id=$(basename "$oldest" .json)"
  queued=$(du -sk "$QUEUE" | awk '{print $1 * 1024}')
done
rm -rf "$work"
logger -t ano-snapshot "snapshot_queued id=$snapshot_id trigger=$trigger bytes=$size"
