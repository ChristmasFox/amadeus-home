#!/usr/bin/env bash
set -euo pipefail

apply=0
rollback=""
while [[ $# -gt 0 ]]; do
	case "$1" in
		--apply) apply=1 ;;
		--rollback) rollback="${2:?specify a previous route backup}"; shift ;;
		*) echo "Usage: $0 [--rollback route-XXXXXX] [--apply]" >&2; exit 2 ;;
	esac
	shift
done
[[ -z "$rollback" || "$rollback" =~ ^route-[a-zA-Z0-9]{6}$ ]] || exit 2
: "${ANO_ROUTER_IP:?Set ANO_ROUTER_IP locally}"
: "${ANO_SSH_KEY:?Set ANO_SSH_KEY locally}"
[[ -r "$ANO_SSH_KEY" ]] || { echo "SSH identity is not readable" >&2; exit 2; }
host="${ANO_ROUTE_DETAIL_CLIENT_HOST:-}"
address="${ANO_ROUTE_DETAIL_CLIENT_IP:-}"
label="${ANO_ROUTE_DETAIL_CLIENT_ID:-gaming-pc}"
python3 - "$ANO_ROUTER_IP" "$address" "$label" "$host" <<'PY'
import ipaddress, re, sys
_, router, address, label, host = sys.argv
ipaddress.ip_address(router)
if address:
    ipaddress.ip_address(address)
if not re.fullmatch(r"[A-Za-z0-9_-]{1,32}", label):
    raise SystemExit("Invalid pseudonymous client label")
if host and (address or not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9-]{0,62}\.local", host)):
    raise SystemExit("Use either a single .local hostname or a fixed address")
PY

ssh_cmd=(ssh -i "$ANO_SSH_KEY" -o IdentitiesOnly=yes -o BatchMode=yes -o StrictHostKeyChecking=yes "root@$ANO_ROUTER_IP")
src="$(cd "$(dirname "$0")/../openwrt" && pwd)"
"${ssh_cmd[@]}" 'set -e; command -v ucode >/dev/null; command -v curl >/dev/null; test -s /etc/ano/config; uci -q get openclash.config.config_path >/dev/null'
if [[ -n "$rollback" ]]; then
	"${ssh_cmd[@]}" "cd /etc/ano/backups/$rollback && sha256sum -c after.sha256 >/dev/null && sha256sum -c before.sha256 >/dev/null"
elif [[ -n "$host" ]]; then
	"${ssh_cmd[@]}" "ucode -DROUTE_MODE=resolve -DROUTE_CONFIG= -DROUTE_DETAIL_HOST=$host -DROUTE_DETAIL_IP= -DROUTE_DETAIL_ID=$label -DROUTE_FIXTURE= -" < "$src/route-sampler.uc" | grep -qx resolved || {
		echo "The named PC must resolve during initial verification." >&2; exit 1;
	}
	echo "Verified mDNS response for the configured host."
fi
if [[ "$apply" != 1 ]]; then
	echo "Preview only. Use --apply to change the route sampler."
	exit 0
fi

stage=$("${ssh_cmd[@]}" 'umask 077; mktemp -d /tmp/route-stage.XXXXXX')
[[ "$stage" =~ ^/tmp/route-stage\.[A-Za-z0-9]{6}$ ]] || exit 2
trap '"${ssh_cmd[@]}" "rm -rf $stage"' EXIT
if [[ -z "$rollback" ]]; then
	COPYFILE_DISABLE=1 tar --format=ustar -czf - -C "$src" route-sampler.uc init.d/ano-route-sampler |
		"${ssh_cmd[@]}" "tar -xzf - -C $stage"
	"${ssh_cmd[@]}" "umask 077; cat > $stage/route-sampler.conf" <<EOF
ANO_ROUTE_DETAIL_CLIENT_IP=$address
ANO_ROUTE_DETAIL_CLIENT_HOST=$host
ANO_ROUTE_DETAIL_CLIENT_ID=$label
EOF
fi
"${ssh_cmd[@]}" "sh -s -- $stage ${rollback:-none}" <<'REMOTE'
set -eu
umask 077
stage=$1
service=/etc/init.d/ano-route-sampler
program=/usr/sbin/ano-route-sampler.uc
config=/etc/ano/route-sampler.conf
root=/etc/ano/backups
mkdir -p "$root"
exec 9>/var/lock/ano-route-deploy.lock
flock -n 9
for path in "$program" "$service" "$config"; do
	[ ! -L "$path" ] || exit 1
done
if [ "$2" != none ]; then
	stage=$root/$2
	(cd "$stage" && sha256sum -c after.sha256 >/dev/null && sha256sum -c before.sha256 >/dev/null)
fi
sh -n "$stage/init.d/ano-route-sampler"
backup=$(mktemp -d "$root/route-XXXXXX")
mkdir "$backup/init.d"
if [ -f "$service" ] || [ -f "$program" ] || [ -f "$config" ]; then
	cp -p "$service" "$backup/init.d/ano-route-sampler"
	cp -p "$program" "$backup/route-sampler.uc"
	cp -p "$config" "$backup/route-sampler.conf"
	(cd "$backup" && sha256sum init.d/ano-route-sampler route-sampler.uc route-sampler.conf >before.sha256)
	echo "Backup ${backup##*/}"
	if cmp -s "$service" "$stage/init.d/ano-route-sampler" && cmp -s "$program" "$stage/route-sampler.uc" && cmp -s "$config" "$stage/route-sampler.conf"; then
		echo "Configuration is current."
		exit 0
	fi
fi

install_from() {
	cp "$1/route-sampler.uc" "$program.new" && chmod 0750 "$program.new" &&
	cp "$1/init.d/ano-route-sampler" "$service.new" && chmod 0755 "$service.new" &&
	cp "$1/route-sampler.conf" "$config.new" && chmod 0600 "$config.new" &&
	mv -f "$program.new" "$program" && mv -f "$config.new" "$config" && mv -f "$service.new" "$service" &&
	{ "$service" enabled || "$service" enable; } &&
	{ if "$service" running; then "$service" restart; else "$service" start; fi; } &&
	sleep 3 && "$service" running
}
if install_from "$stage"; then
	sha256sum "$service" "$program" "$config" >"$backup/after.sha256"
	echo "Verified route sampler running."
else
	echo "Route sampler verification failed" >&2
	if [ -f "$backup/before.sha256" ]; then
		install_from "$backup" || echo "Backup recovery failed" >&2
	fi
	exit 1
fi
REMOTE
