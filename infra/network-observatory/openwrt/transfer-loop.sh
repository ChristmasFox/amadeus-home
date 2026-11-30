#!/bin/sh
set -u

. /etc/ano/config
PCAP_QUEUE=/tmp/ano/queue
SNAPSHOT_QUEUE=/tmp/ano/snapshot-queue
mkdir -p "$PCAP_QUEUE" "$SNAPSHOT_QUEUE"
umask 077

upload_pcap() {
  file="$1"
  meta="$file.meta"
  [ -s "$meta" ] || return 1
  started=$(sed -n '1p' "$meta")
  ended=$(sed -n '2p' "$meta")
  dropped=$(sed -n '3p' "$meta")
  stop_reason=$(sed -n '4p' "$meta")
  capture_id=$(basename "$file" .pcap)
  size=$(wc -c < "$file")
  sha=$(sha256sum "$file" | awk '{print $1}')
  response=$(curl --config /etc/ano/curl.conf --fail --silent --show-error \
    --connect-timeout 5 --max-time 180 --retry 2 --retry-delay 2 --retry-connrefused \
    -X PUT \
    -H "X-ANO-Source-Size: $size" \
    -H "X-ANO-SHA256: $sha" \
    -H "X-ANO-Interface: $ANO_CAPTURE_INTERFACE" \
    -H "X-ANO-Profile: br-lan-all-packets-snaplen-$ANO_SNAPLEN-v1" \
    -H "X-ANO-Snaplen: $ANO_SNAPLEN" \
    -H "X-ANO-Started-At: $started" \
    -H "X-ANO-Ended-At: $ended" \
    -H "X-ANO-Dropped: $dropped" \
    -H "X-ANO-Stop-Reason: $stop_reason" \
    --data-binary "@$file" \
    "https://$ANO_HOST_ADDRESS:8443/v1/pcap/$capture_id" 2>/tmp/ano/curl-error)
  case "$response" in
    *'"status": "verified"'*)
      rm -f "$file" "$meta"
      logger -t ano-transfer "pcap_verified id=$capture_id bytes=$size sha256=$sha"
      return 0
      ;;
    *)
      logger -t ano-transfer "pcap_transfer_retry id=$capture_id response_rejected"
      return 1
      ;;
  esac
}

upload_snapshot() {
  file="$1"
  snapshot_id=$(basename "$file" .json)
  size=$(wc -c < "$file")
  sha=$(sha256sum "$file" | awk '{print $1}')
  response=$(curl --config /etc/ano/curl.conf --fail --silent --show-error \
    --connect-timeout 5 --max-time 60 --retry 2 --retry-delay 2 --retry-connrefused \
    -X PUT -H "Content-Type: application/json" \
    -H "X-ANO-Source-Size: $size" -H "X-ANO-SHA256: $sha" \
    --data-binary "@$file" \
    "https://$ANO_HOST_ADDRESS:8443/v1/snapshot/$snapshot_id" 2>/tmp/ano/curl-error)
  case "$response" in
    *'"status": "verified"'*)
      rm -f "$file"
      logger -t ano-transfer "snapshot_verified id=$snapshot_id bytes=$size sha256=$sha"
      return 0
      ;;
    *)
      logger -t ano-transfer "snapshot_transfer_retry id=$snapshot_id response_rejected"
      return 1
      ;;
  esac
}

while :; do
  for file in $(ls -1 "$PCAP_QUEUE"/*.pcap 2>/dev/null | sort); do
    [ -f "$file" ] || continue
    upload_pcap "$file" || break
  done
  for file in $(ls -1 "$SNAPSHOT_QUEUE"/*.json 2>/dev/null | sort); do
    [ -f "$file" ] || continue
    upload_snapshot "$file" || break
  done
  sleep 30
done
