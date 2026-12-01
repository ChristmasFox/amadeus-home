#!/usr/bin/env bash
set -euo pipefail

for variable in ANO_ROUTER_IP ANO_SSH_KEY; do
	[[ -n "${!variable:-}" ]] || { echo "Set $variable in the local shell; do not put it in Git." >&2; exit 2; }
done

python3 - "$ANO_ROUTER_IP" "${ANO_ROUTE_DETAIL_CLIENT_IP:-}" "${ANO_ROUTE_DETAIL_CLIENT_ID:-gaming-pc}" <<'PY'
import ipaddress, re, sys

ipaddress.ip_address(sys.argv[1])
if sys.argv[2]:
    ipaddress.ip_address(sys.argv[2])
if not re.fullmatch(r"[A-Za-z0-9_-]{1,32}", sys.argv[3]):
    raise SystemExit("ANO_ROUTE_DETAIL_CLIENT_ID must use 1-32 letters, digits, '_' or '-'.")
PY
[[ -r "$ANO_SSH_KEY" ]] || { echo "SSH identity is not readable" >&2; exit 2; }

ROUTER_TARGET="root@$ANO_ROUTER_IP"
SSH=(ssh -i "$ANO_SSH_KEY" -o IdentitiesOnly=yes -o BatchMode=yes -o StrictHostKeyChecking=yes)
OPENWRT_DIR="$(cd "$(dirname "$0")/../openwrt" && pwd)"
TEMP_DIR="$(mktemp -d /tmp/ano-route-sampler.XXXXXX)"
trap 'rm -rf "$TEMP_DIR"' EXIT

cat > "$TEMP_DIR/route-sampler.conf" <<EOF
ANO_ROUTE_DETAIL_CLIENT_IP=${ANO_ROUTE_DETAIL_CLIENT_IP:-}
ANO_ROUTE_DETAIL_CLIENT_ID=${ANO_ROUTE_DETAIL_CLIENT_ID:-gaming-pc}
EOF
chmod 0600 "$TEMP_DIR/route-sampler.conf"

"${SSH[@]}" "$ROUTER_TARGET" 'command -v ucode >/dev/null && command -v curl >/dev/null && test -s /etc/ano/config && uci -q get openclash.config.config_path >/dev/null'
"${SSH[@]}" "$ROUTER_TARGET" 'umask 077; mkdir -p /tmp/ano-route-stage /etc/ano'
tar --format=ustar -czf - -C "$OPENWRT_DIR" route-sampler.uc init.d/ano-route-sampler |
	"${SSH[@]}" "$ROUTER_TARGET" 'tar -xzf - -C /tmp/ano-route-stage'
"${SSH[@]}" "$ROUTER_TARGET" 'umask 077; cat > /etc/ano/route-sampler.conf' < "$TEMP_DIR/route-sampler.conf"

"${SSH[@]}" "$ROUTER_TARGET" 'set -eu; cp /tmp/ano-route-stage/route-sampler.uc /usr/sbin/ano-route-sampler.uc; cp /tmp/ano-route-stage/init.d/ano-route-sampler /etc/init.d/ano-route-sampler; chmod 0750 /usr/sbin/ano-route-sampler.uc; chmod 0755 /etc/init.d/ano-route-sampler; chmod 0600 /etc/ano/route-sampler.conf; rm -rf /tmp/ano-route-stage; /etc/init.d/ano-route-sampler enable; if ubus call service list '\''{"name":"ano-route-sampler"}'\'' 2>/dev/null | grep -q '\''"running": true'\''; then /etc/init.d/ano-route-sampler restart; else /etc/init.d/ano-route-sampler start; fi; sleep 2; ubus call service list '\''{"name":"ano-route-sampler"}'\'' 2>/dev/null | grep -q '\''"running": true'\'''

if [[ -n "${ANO_ROUTE_DETAIL_CLIENT_IP:-}" ]]; then
	printf 'Route sampler installed and filtered detailed events to the configured client label.\n'
else
	printf 'Route sampler installed in aggregate-only mode; no client address is stored.\n'
fi
