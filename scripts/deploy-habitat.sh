#!/usr/bin/env bash
set -euo pipefail
if [[ "$#" -ne 1 || "$1" != --apply ]]; then
  printf '%s\n' 'Usage: bash scripts/deploy-habitat.sh --apply' >&2
  exit 2
fi

repo=$(cd "$(dirname "$0")/.." && pwd)
export COPYFILE_DISABLE=1
tar -cf - -C "$repo" apps/habitat infra/docker/casaos/habitat/compose.yaml scripts/habitat-device-map.py |
  orb -m nyannyan -u root sh -c '
    set -eu
    test "${1:-}" = --apply
    umask 077
    data=/DATA/AppData/habitat
    target=/opt/amadeus/habitat
    test -s "$data/secrets/ha_token"
    test -s "$data/secrets/service_token"
    test ! -e "$target"
    test -z "$(ss -H -ltn "sport = :18812")"
    test -z "$(docker ps -aq --filter label=com.docker.compose.project=habitat)"
    stage=$(mktemp -d /opt/amadeus/.habitat-stage.XXXXXXXX)
    tar --no-same-owner --no-same-permissions -xf - -C "$stage"
    docker exec -i habitat-ha-home-assistant-1 python3 -B - /config/.storage \
      < "$stage/scripts/habitat-device-map.py" > "$stage/devices.json"
    install -d -m 0700 "$stage/runtime" "$data/state"
    mv "$stage/apps/habitat" "$stage/runtime/app"
    mv "$stage/infra/docker/casaos/habitat/compose.yaml" "$stage/runtime/compose.yaml"
    docker compose -f "$stage/runtime/compose.yaml" config --quiet
    mv "$stage/devices.json" "$data/devices.json"
    mv "$stage/runtime" "$target"
    docker compose -f "$target/compose.yaml" up -d --wait --wait-timeout 60
  ' deploy-habitat --apply
