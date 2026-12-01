#!/usr/bin/env bash
set -euo pipefail
for variable in ANO_ROUTER_IP ANO_SSH_KEY; do
  [[ -n "${!variable:-}" ]] || { echo "Set $variable in the local shell." >&2; exit 2; }
done
ROUTER_TARGET="root@$ANO_ROUTER_IP"
ssh -i "$ANO_SSH_KEY" -o IdentitiesOnly=yes -o BatchMode=yes -o StrictHostKeyChecking=yes \
  "$ROUTER_TARGET" 'set -e
    for service in ano-capture ano-transfer ano-snapshot ano-openclash-log ano-route-sampler; do
      /etc/init.d/$service stop 2>/dev/null || true
      /etc/init.d/$service disable 2>/dev/null || true
    done
    [ -s /etc/ano/backups/system.pre-ano ] || { echo "Router backup is missing" >&2; exit 2; }
    cp -p /etc/ano/backups/system.pre-ano /etc/config/system
    uci revert system 2>/dev/null || true
    if [ -s /etc/ano/backups/openclash.pre-ano ]; then
      cp -p /etc/ano/backups/openclash.pre-ano /etc/config/openclash
      uci revert openclash 2>/dev/null || true
    fi
    /etc/init.d/log restart
    rm -f /etc/hotplug.d/iface/99-ano-snapshot
    rm -f /etc/init.d/ano-capture /etc/init.d/ano-transfer /etc/init.d/ano-snapshot /etc/init.d/ano-openclash-log /etc/init.d/ano-route-sampler
    rm -f /usr/sbin/ano-capture-loop /usr/sbin/ano-transfer-loop /usr/sbin/ano-snapshot-once /usr/sbin/ano-snapshot-loop /usr/sbin/ano-openclash-log-loop /usr/sbin/ano-route-sampler.uc
    rm -f /etc/ano/config /etc/ano/route-sampler.conf /etc/ano/router-ingest-token /etc/ano/curl.conf /etc/ano/server.crt /tmp/ano/route-sampler-auth.conf /tmp/ano/route-sampler-probe-auth.conf
    rm -rf /tmp/ano /tmp/ano-stage
    echo "ANO router candidate removed; tcpdump package and saved backup were retained."'
