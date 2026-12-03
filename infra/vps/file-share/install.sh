#!/bin/bash
set -Eeuo pipefail
ROOT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../../.." && pwd)"
usage() { echo 'Usage: infra/vps/file-share/install.sh --dry-run|--apply' >&2; }
case "${1:-}" in
  --dry-run) echo 'Would install expiring file-share CLI, Caddy route, and hourly cleanup timer on amadeus-gateway.'; exit 0 ;;
  --apply) ;;
  *) usage; exit 2 ;;
esac
scp -q "$ROOT_DIR/infra/vps/file-share/amadeus-file-share.py" "$ROOT_DIR/infra/vps/file-share/install-remote.sh" \
  "$ROOT_DIR/infra/vps/file-share/share.caddy.example" \
  "$ROOT_DIR/infra/vps/systemd/amadeus-file-share-cleanup.service.example" \
  "$ROOT_DIR/infra/vps/systemd/amadeus-file-share-cleanup.timer.example" \
  amadeus-gateway:/tmp/
ssh amadeus-gateway 'sudo install -o root -g root -m 0600 /tmp/amadeus-file-share-cleanup.service.example /tmp/amadeus-file-share-cleanup.service && sudo install -o root -g root -m 0600 /tmp/amadeus-file-share-cleanup.timer.example /tmp/amadeus-file-share-cleanup.timer && sudo install -o root -g root -m 0600 /tmp/share.caddy.example /tmp/share.caddy && sudo bash /tmp/install-remote.sh --apply'
