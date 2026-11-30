#!/bin/sh
set -u
umask 077

LOG_FILE=/tmp/openclash.log
MAX_LINE_BYTES=700
MAX_MESSAGES_PER_MINUTE=120
window_start=$(date +%s)
sent=0
suppressed=0
FIFO="/tmp/ano/openclash-log.$$.fifo"
tail_pid=""
mkdir -p /tmp/ano
rm -f "$FIFO"
mkfifo "$FIFO" || exit 1

cleanup() {
  if [ -n "$tail_pid" ]; then
    kill "$tail_pid" 2>/dev/null || true
    wait "$tail_pid" 2>/dev/null || true
    tail_pid=""
  fi
  rm -f "$FIFO"
}
trap 'cleanup; exit 0' INT TERM

tail -n 0 -F -s 1 "$LOG_FILE" > "$FIFO" 2>/dev/null &
tail_pid=$!

while IFS= read -r line; do
  [ -n "$line" ] || continue

  now=$(date +%s)
  if [ "$now" -ge "$((window_start + 60))" ]; then
    if [ "$suppressed" -gt 0 ]; then
      logger -p user.notice -t openclash "ANO filtered or rate-limited $suppressed OpenClash log lines"
    fi
    window_start=$now
    sent=0
    suppressed=0
  fi

  if ! printf '%s\n' "$line" | grep -Eiq '\[(info|warning|warn|error)\]'; then
    continue
  fi

  # Drop lines that mention secret-bearing fields instead of guessing how to parse
  # every OpenClash/plugin log format. Redact URL user-info on the remaining lines.
  if printf '%s\n' "$line" | grep -Eiq '(password|passwd|psk|secret|access[_-]?token|token|api[_-]?key|authorization|cookie|uuid|subscription|private[_-]?key)'; then
    suppressed=$((suppressed + 1))
    continue
  fi

  safe=$(printf '%s\n' "$line" | sed -E 's#(https?://)[^/@[:space:]]+:[^/@[:space:]]+@#\1<redacted>@#g' | cut -c "1-$MAX_LINE_BYTES")
  if [ "$sent" -ge "$MAX_MESSAGES_PER_MINUTE" ]; then
    suppressed=$((suppressed + 1))
    continue
  fi

  case "$line" in
    *[Ee][Rr][Rr][Oo][Rr]*) priority=user.err ;;
    *[Ww][Aa][Rr][Nn]*) priority=user.warning ;;
    *) priority=user.info ;;
  esac
  logger -p "$priority" -t openclash "$safe"
  sent=$((sent + 1))
done < "$FIFO"
cleanup
