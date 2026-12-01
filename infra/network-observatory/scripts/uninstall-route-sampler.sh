#!/usr/bin/env bash
set -euo pipefail

for variable in ANO_ROUTER_IP ANO_SSH_KEY; do
	[[ -n "${!variable:-}" ]] || { echo "Set $variable in the local shell; do not put it in Git." >&2; exit 2; }
done
python3 - "$ANO_ROUTER_IP" <<'PY'
import ipaddress, sys
ipaddress.ip_address(sys.argv[1])
PY
[[ -r "$ANO_SSH_KEY" ]] || { echo "SSH identity is not readable" >&2; exit 2; }

ssh -i "$ANO_SSH_KEY" -o IdentitiesOnly=yes -o BatchMode=yes -o StrictHostKeyChecking=yes "root@$ANO_ROUTER_IP" 'set -eu; if [ -x /etc/init.d/ano-route-sampler ]; then /etc/init.d/ano-route-sampler stop || true; /etc/init.d/ano-route-sampler disable || true; fi; rm -f /etc/init.d/ano-route-sampler /usr/sbin/ano-route-sampler.uc /etc/ano/route-sampler.conf /tmp/ano/route-sampler-auth.conf /tmp/ano/route-sampler-probe-auth.conf'
printf 'Route sampler removed; OpenClash and other ANO services were left running.\n'
