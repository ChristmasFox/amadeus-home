#!/bin/sh
set -u

. /etc/ano/config
QUEUE=/tmp/ano/queue
CAPTURE_LOG=/tmp/ano/capture.log
mkdir -p "$QUEUE" /tmp/ano/quarantine
umask 077
stop_requested=0
capture_pid=""

request_stop() {
  stop_requested=1
  if [ -n "$capture_pid" ] && kill -0 "$capture_pid" 2>/dev/null; then
    stop_reason=shutdown
    kill -INT "$capture_pid" 2>/dev/null || true
  fi
}
trap 'request_stop' INT TERM

now_utc() { date -u '+%Y-%m-%dT%H:%M:%SZ'; }
queue_bytes() { du -sk "$QUEUE" 2>/dev/null | awk '{print $1 * 1024}'; }

trim_queue() {
  while [ "$(queue_bytes)" -gt "$ANO_QUEUE_LIMIT_BYTES" ]; do
    oldest=$(ls -1t "$QUEUE"/*.pcap 2>/dev/null | tail -n 1)
    [ -n "$oldest" ] || break
    size=$(wc -c < "$oldest" 2>/dev/null || echo 0)
    rm -f "$oldest" "$oldest.meta"
    logger -t ano-capture "queue_full_drop_oldest bytes=$size file=$(basename "$oldest")"
  done
}

trim_quarantine() {
  while [ "$(du -sk /tmp/ano/quarantine 2>/dev/null | awk '{print $1 * 1024}')" -gt 25165824 ]; do
    oldest=$(ls -1t /tmp/ano/quarantine/*.pcap 2>/dev/null | tail -n 1)
    [ -n "$oldest" ] || break
    rm -f "$oldest"
  done
}

while :; do
  [ "$stop_requested" -eq 0 ] || exit 0
  if [ ! -d "/sys/class/net/$ANO_CAPTURE_INTERFACE" ]; then
    logger -t ano-capture "interface_unavailable name=$ANO_CAPTURE_INTERFACE"
    sleep 10
    continue
  fi

  started=$(now_utc)
  capture_id="$(date -u '+%Y%m%dT%H%M%SZ')-$$"
  file="$QUEUE/$capture_id.pcap.open"
  stats="$QUEUE/$capture_id.stats"
  (
    # 48,000 512-byte blocks is a hard 24 MiB ceiling per open file.
    ulimit -f 48000 2>/dev/null || exit 125
    exec tcpdump -n -U -i "$ANO_CAPTURE_INTERFACE" -s "$ANO_SNAPLEN" -B 2048 \
      -w "$file" > /dev/null 2> "$stats"
  ) &
  capture_pid=$!
  if [ "$stop_requested" -eq 1 ]; then
    stop_reason=shutdown
    kill -INT "$capture_pid" 2>/dev/null || true
  fi
  elapsed_seconds=0
  stop_reason=time
  while kill -0 "$capture_pid" 2>/dev/null; do
    sleep 1
    elapsed_seconds=$((elapsed_seconds + 1))
    size=$(wc -c < "$file" 2>/dev/null || echo 0)
    if [ "$size" -ge "$ANO_SEGMENT_BYTES" ]; then
      stop_reason=size
      kill -INT "$capture_pid" 2>/dev/null || true
      break
    fi
    if [ "$elapsed_seconds" -ge "$ANO_SEGMENT_SECONDS" ]; then
      kill -INT "$capture_pid" 2>/dev/null || true
      break
    fi
  done
  wait "$capture_pid" 2>/dev/null || true
  ended=$(now_utc)
  size=$(wc -c < "$file" 2>/dev/null || echo 0)
  validation="/tmp/ano/$capture_id.validate"
  valid_capture=0
  # tcpdump prints a packet-count summary when capturing live, but not when reading
  # a saved PCAP. A successful full-file read plus bytes beyond the global header
  # proves this segment contains at least one complete packet.
  if [ "$size" -gt 24 ] && tcpdump -r "$file" -n -q >/dev/null 2>"$validation"; then
    valid_capture=1
  fi
  rm -f "$validation"
  if [ "$size" -gt 24 ] && [ "$valid_capture" -eq 1 ]; then
    final="$QUEUE/$capture_id.pcap"
    mv "$file" "$final"
    dropped=$(awk '/packets dropped by kernel/ {print $1; exit}' "$stats")
    [ -n "$dropped" ] || dropped=unknown
    {
      printf '%s\n' "$started"
      printf '%s\n' "$ended"
      printf '%s\n' "$dropped"
      printf '%s\n' "$stop_reason"
    } > "$final.meta"
    logger -t ano-capture "segment_closed id=$capture_id bytes=$size stop=$stop_reason dropped=$dropped"
    trim_queue
  else
    [ -f "$file" ] && mv "$file" "/tmp/ano/quarantine/$capture_id.invalid.pcap"
    trim_quarantine
    logger -t ano-capture "segment_invalid id=$capture_id bytes=$size"
  fi
  rm -f "$stats"
  [ "$stop_requested" -eq 0 ] || exit 0
  sleep 1
done
