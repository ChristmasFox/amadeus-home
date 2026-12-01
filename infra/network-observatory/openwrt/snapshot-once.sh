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
  signature="$work/$name.signature"
  if signature_section "$name" > "$signature" 2>/dev/null; then
    digest=$(sha256sum "$signature" | awk '{print $1}')
  else
    digest=$(sha256sum "$file" | awk '{print $1}')
  fi
  printf '"%s":{"status":"%s","encoding":"base64","sha256":"%s","data_base64":"%s"}' \
    "$name" "$status" "$digest" "$encoded"
}

# Keep volatile counters in the snapshot data, but exclude them from the hashes
# used for change events so normal traffic does not trigger a false state change.
openclash_core_process() {
  for process in mihomo clash_meta clash; do
    if pidof "$process" >/dev/null 2>&1; then
      printf '%s\n' "$process"
      return 0
    fi
  done
  printf '%s\n' stopped
}

signature_section() {
  case "$1" in
    system)
      cat /etc/openwrt_release 2>/dev/null || true
      ubus call system board 2>/dev/null || true
      ;;
    interfaces)
      ip -o link show
      ip -o address show | sed -E 's/ valid_lft [^ ]+ preferred_lft [^ ]+//g'
      ;;
    routes_v4) routes4 ;;
    routes_v6) routes6 ;;
    firewall)
      nft -a list ruleset | sed -E 's/counter packets [0-9]+ bytes [0-9]+/counter/g; s/expires [0-9]+s/expires <dynamic>/g; s/[[:space:]]+handle [0-9]+//g'
      ;;
    conntrack)
      printf '%s\n' 'summary-only; volatile occupancy excluded from change detection'
      ;;
    dns)
      cat /tmp/resolv.conf.d/resolv.conf.auto 2>/dev/null || true
      if pidof dnsmasq >/dev/null 2>&1; then echo dnsmasq=running; else echo dnsmasq=stopped; fi
      if pidof unbound >/dev/null 2>&1; then echo unbound=running; else echo unbound=stopped; fi
      ;;
    openclash)
      apk info -v luci-app-openclash 2>/dev/null || true
      printf 'openclash_enabled='; uci -q get openclash.config.enable 2>/dev/null || echo unavailable
      printf 'mode='; uci -q get openclash.config.en_mode 2>/dev/null || echo unavailable
      printf 'dns_mode='; uci -q get openclash.config.dns_mode 2>/dev/null || echo unavailable
      printf 'log_level='; uci -q get openclash.config.log_level 2>/dev/null || echo unavailable
      core_process=$(openclash_core_process)
      printf 'core_process=%s\n' "$core_process"
      if [ "$core_process" = stopped ]; then echo mihomo_running=no; else echo mihomo_running=yes; fi
      ;;
    *) return 1 ;;
  esac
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
  printf 'log_level='; uci -q get openclash.config.log_level 2>/dev/null || echo unavailable
  core_process=$(openclash_core_process)
  printf 'core_process=%s\n' "$core_process"
  if [ "$core_process" = stopped ]; then echo mihomo_running=no; else echo mihomo_running=yes; fi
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
    if [ -s "$work/$section.signature" ]; then
      sha256sum "$work/$section.signature" | awk '{print $1}' >> "$section_hash_input"
    else
      sha256sum "$work/$section" 2>/dev/null | awk '{print $1}' >> "$section_hash_input"
    fi
  done
  printf '}}\n'
} > "$work/$snapshot_id.json"

current_hash=$(sha256sum "$section_hash_input" | awk '{print $1}')
previous_hash=$(cat /tmp/ano/last-snapshot-hash 2>/dev/null || true)
previous_snapshot_id=$(cat /tmp/ano/last-snapshot-id 2>/dev/null || true)
if [ -n "$previous_hash" ] && [ "$previous_hash" != "$current_hash" ] && [ "$trigger" = scheduled ]; then
  trigger=service_event
  # Preserve the reason for a new snapshot without copying unfiltered router configuration.
  sed -i "s/\"trigger\":\"scheduled\"/\"trigger\":\"service_event\"/" "$work/$snapshot_id.json"
fi
sed -i "s/\"sections\":/\"state_hash\":\"$current_hash\",\"previous_state_hash\":\"$previous_hash\",\"previous_snapshot_id\":\"$previous_snapshot_id\",\"sections\":/" "$work/$snapshot_id.json"
printf '%s\n' "$current_hash" > /tmp/ano/last-snapshot-hash
printf '%s\n' "$snapshot_id" > /tmp/ano/last-snapshot-id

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
