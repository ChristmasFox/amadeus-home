#!/usr/bin/env bash
set -euo pipefail

if [[ "$(uname -s)" != "Darwin" ]]; then
  printf '%s\n' 'performance_os_egress_sandbox_requires_macos' >&2
  exit 2
fi

if ! command -v sandbox-exec >/dev/null 2>&1; then
  printf '%s\n' 'performance_os_egress_sandbox_unavailable' >&2
  exit 2
fi

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd -P)"
node_bin="$(command -v node)"
sandbox_profile='(version 1)(allow default)(deny network-outbound)(deny network-inbound)(deny network-bind)'

sandbox-exec -p "$sandbox_profile" "$node_bin" \
  "$repo_root/scripts/performance/assert-network-denied.mjs"

exec sandbox-exec -p "$sandbox_profile" "$node_bin" \
  "$repo_root/scripts/performance/run-benchmark.mjs" "$@"
