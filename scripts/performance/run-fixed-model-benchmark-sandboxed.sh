#!/usr/bin/env bash
set -euo pipefail

if [[ "$(uname -s)" != "Darwin" ]]; then
  printf '%s\n' 'performance_model_egress_sandbox_requires_macos' >&2
  exit 2
fi

if ! command -v sandbox-exec >/dev/null 2>&1; then
  printf '%s\n' 'performance_model_egress_sandbox_unavailable' >&2
  exit 2
fi

if [[ $# -lt 4 || "$1" != "--proxy-port" || "$3" != "--" ]]; then
  printf '%s\n' 'usage: run-fixed-model-benchmark-sandboxed.sh --proxy-port PORT -- COMMAND [ARGS...]' >&2
  exit 2
fi

proxy_port="$2"
if [[ ! "$proxy_port" =~ ^[0-9]{1,5}$ ]] || (( proxy_port < 1 || proxy_port > 65535 )); then
  printf '%s\n' 'performance_model_egress_proxy_port_invalid' >&2
  exit 2
fi
shift 3

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd -P)"
node_bin="$(command -v node)"
sandbox_profile="(version 1)(allow default)(deny network-outbound)(allow network-outbound (remote tcp \"localhost:${proxy_port}\"))(deny network-inbound)(deny network-bind)(deny network-outbound (remote unix-socket))(deny network-bind (local unix-socket))(deny system-socket (socket-domain AF_UNIX))(deny appleevent-send)(deny mach-lookup)"

sandbox-exec -p "$sandbox_profile" "$node_bin" \
  "$repo_root/scripts/performance/assert-model-egress-policy.mjs" --proxy-port "$proxy_port"

exec sandbox-exec -p "$sandbox_profile" "$@"
