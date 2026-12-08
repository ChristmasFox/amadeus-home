#!/usr/bin/env bash
# scripts/obs-push-job-metric.sh
# Non-blocking Prometheus text-exposition pusher for scheduled jobs and backups.
#
# Usage:
#   scripts/obs-push-job-metric.sh \
#     --job NAME --exit-code N --duration SECONDS \
#     [--artifact-bytes N] [--url URL] [--dry-run]
set -euo pipefail

JOB=''
EXIT_CODE=''
DURATION=''
ARTIFACT_BYTES=''
URL="${OBS_JOB_METRICS_URL:-}"
DRY_RUN=0

usage() {
  printf '%s\n' \
    'Usage: scripts/obs-push-job-metric.sh --job NAME --exit-code N --duration SECONDS [--artifact-bytes N] [--url URL] [--dry-run]'
}

while (($#)); do
  case "$1" in
    --job)
      shift
      JOB="${1:-}"
      ;;
    --exit-code)
      shift
      EXIT_CODE="${1:-}"
      ;;
    --duration)
      shift
      DURATION="${1:-}"
      ;;
    --artifact-bytes)
      shift
      ARTIFACT_BYTES="${1:-}"
      ;;
    --url)
      shift
      URL="${1:-}"
      ;;
    --dry-run)
      DRY_RUN=1
      ;;
    --help|-h)
      usage
      exit 0
      ;;
    *)
      printf 'obs-push-job-metric: unknown option: %s\n' "$1" >&2
      usage >&2
      exit 2
      ;;
  esac
  shift
done

if [[ ! "$JOB" =~ ^[a-z0-9][a-z0-9_-]{0,63}$ ]]; then
  printf 'obs-push-job-metric: invalid --job %q (expected ^[a-z0-9][a-z0-9_-]{0,63}$)\n' "$JOB" >&2
  exit 2
fi

if [[ ! "$EXIT_CODE" =~ ^[0-9]+$ ]]; then
  printf 'obs-push-job-metric: invalid --exit-code %q (expected non-negative integer)\n' "$EXIT_CODE" >&2
  exit 2
fi

if [[ ! "$DURATION" =~ ^[0-9]+([.][0-9]+)?$ ]]; then
  printf 'obs-push-job-metric: invalid --duration %q (expected non-negative number)\n' "$DURATION" >&2
  exit 2
fi

if [[ -n "$ARTIFACT_BYTES" && ! "$ARTIFACT_BYTES" =~ ^[0-9]+$ ]]; then
  printf 'obs-push-job-metric: invalid --artifact-bytes %q (expected non-negative integer)\n' "$ARTIFACT_BYTES" >&2
  exit 2
fi

EPOCH="$(date +%s)"

payload="amadeus_job_last_run_timestamp_seconds{job=\"${JOB}\"} ${EPOCH}
amadeus_job_duration_seconds{job=\"${JOB}\"} ${DURATION}
amadeus_job_exit_code{job=\"${JOB}\"} ${EXIT_CODE}"

if [[ "$EXIT_CODE" == "0" ]]; then
  payload="${payload}
amadeus_job_last_success_timestamp_seconds{job=\"${JOB}\"} ${EPOCH}"
fi

if [[ -n "$ARTIFACT_BYTES" ]]; then
  payload="${payload}
amadeus_backup_artifact_bytes{job=\"${JOB}\"} ${ARTIFACT_BYTES}"
fi

payload="${payload}
"

if ((DRY_RUN)); then
  printf '%s' "$payload"
  exit 0
fi

if [[ -z "$URL" ]]; then
  exit 0
fi

if ! command -v curl >/dev/null 2>&1; then
  printf 'obs-push-job-metric: warning: curl not found; skipping metric push for job=%s\n' "$JOB" >&2
  exit 0
fi

if ! curl -fsS \
  --connect-timeout 2 \
  --max-time 3 \
  -X POST \
  -H 'Content-Type: text/plain; version=0.0.4; charset=utf-8' \
  --data-binary "$payload" \
  "$URL" >/dev/null 2>&1; then
  printf 'obs-push-job-metric: warning: failed to push metrics for job=%s (fail-open)\n' "$JOB" >&2
fi

exit 0
