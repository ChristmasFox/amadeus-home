#!/usr/bin/env bash
# Preserve the launchd and command-line entry point.
set -euo pipefail
exec python3 "$(dirname "$0")/backup-pubg-telemetry-archive.py" "$@"
