#!/usr/bin/env bash
set -euo pipefail

APP_DIR="${ANO_APP_DIR:-/var/lib/casaos/apps/network-observatory}"
RUNTIME_ENV="${ANO_RUNTIME_ENV:-/DATA/AppData/network-observatory/runtime.env}"
cd "$APP_DIR"
[[ -s "$RUNTIME_ENV" ]] || { echo "Missing runtime configuration: $RUNTIME_ENV" >&2; exit 2; }

# macOS copies can leave AppleDouble sidecars beside Grafana YAML files;
# Grafana treats `._*.yaml` as provisioning files and refuses to start.
if [[ -d "$APP_DIR/grafana/provisioning" ]]; then
	find "$APP_DIR/grafana/provisioning" -type f \( -name '._*' -o -name '.DS_Store' \) -delete
fi

dc=(docker compose --env-file "$RUNTIME_ENV" -f "$APP_DIR/compose.yaml")
"${dc[@]}" config --quiet
if [[ "${ANO_SKIP_IMAGE_PULL:-0}" == "1" ]]; then
  for image in grafana/loki:3.7.8 grafana/alloy:v1.22.0 grafana/grafana:13.3.0; do
    docker image inspect "$image" >/dev/null || {
      echo "Required pinned image is not cached: $image" >&2
      exit 2
    }
  done
else
  "${dc[@]}" pull loki
  "${dc[@]}" pull alloy
  "${dc[@]}" pull grafana
fi
"${dc[@]}" up -d --build --remove-orphans
"${dc[@]}" ps
