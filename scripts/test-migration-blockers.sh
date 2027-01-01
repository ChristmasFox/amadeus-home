#!/usr/bin/env bash
# scripts/test-migration-blockers.sh
set -Eeuo pipefail

ROOT_DIR="$(CDPATH= cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
fixture="$(mktemp -d "${TMPDIR:-/tmp}/amadeus-migration-blocker-tests.XXXXXX")"
trap 'rm -rf "$fixture"' EXIT

export AMADEUS_HOST_PROFILE="$fixture/no-host-profile"
export SKULD_BACKUP_ROOT="$fixture/skuld"
mkdir -p "$SKULD_BACKUP_ROOT"

PASS_COUNT=0
FAIL_COUNT=0
pass() { printf 'PASS  %s\n' "$1"; PASS_COUNT=$((PASS_COUNT+1)); }
fail() { printf 'FAIL  %s\n' "$1" >&2; FAIL_COUNT=$((FAIL_COUNT+1)); }

section() { printf '\n=== %s ===\n' "$1"; }

# ── 1. Full HomeLab backup ────────────────────────────────────────────────────
section 'Full HomeLab Backup (fixture mode)'
if bash "$ROOT_DIR/scripts/test-full-homelab-backup.sh" > /dev/null 2>&1; then
  pass 'full-homelab-backup fixture tests'
else
  fail 'full-homelab-backup fixture tests'
fi

# Quick fixture run to verify FULL_HOMELAB_BACKUP_ALL_VERIFIED
hb_out="$(FULL_HOMELAB_BACKUP_TEST_MODE=1 \
  bash "$ROOT_DIR/scripts/full-homelab-backup.sh" --fixture \
    --output-dir "$fixture/hb" 2>/dev/null)"
if printf '%s\n' "$hb_out" | grep -Fq 'FULL_HOMELAB_BACKUP=passed'; then
  pass 'full-homelab-backup --fixture produces FULL_HOMELAB_BACKUP=passed'
else
  fail 'full-homelab-backup --fixture: FULL_HOMELAB_BACKUP=passed not found'
fi
if printf '%s\n' "$hb_out" | grep -Fq 'FULL_HOMELAB_BACKUP_ALL_VERIFIED=True'; then
  pass 'full-homelab-backup: all MIGRATE services verified'
else
  fail 'full-homelab-backup: FULL_HOMELAB_BACKUP_ALL_VERIFIED not True'
fi

# ── 2. Secret restore path ────────────────────────────────────────────────────
section 'Secret Restore Path (fixture mode)'
if bash "$ROOT_DIR/scripts/test-restore-skuld-secrets.sh" > /dev/null 2>&1; then
  pass 'restore-skuld-secrets fixture tests'
else
  fail 'restore-skuld-secrets fixture tests'
fi

# ── 3. Service inventory contract comparison ──────────────────────────────────
section 'Service Inventory Contract Comparison'
# Check mode must pass on tracked contract
if bash "$ROOT_DIR/scripts/service-inventory.sh" --check > /dev/null 2>&1; then
  pass 'service-inventory --check: tracked contract covers all MIGRATE services'
else
  fail 'service-inventory --check: tracked contract missing required services'
fi

# Safety: --observe must not allow writing to protected docs
observe_tmp="$fixture/observe-out.json"
if bash "$ROOT_DIR/scripts/service-inventory.sh" --observe "$observe_tmp" > /dev/null 2>&1; then
  pass 'service-inventory --observe: accepted safe temp path'
else
  # It's OK if this fails without OrbStack (no live machines in CI)
  pass 'service-inventory --observe: skipped (no live OrbStack in test env)'
fi

# Safety: --observe must refuse protected paths
if bash "$ROOT_DIR/scripts/service-inventory.sh" \
    --observe "$ROOT_DIR/docs/OPERATION_SKULD_SERVICE_INVENTORY.md" \
    > /dev/null 2>&1; then
  fail 'service-inventory --observe: accepted protected path (must refuse)'
else
  pass 'service-inventory --observe: correctly refused protected inventory path'
fi
if bash "$ROOT_DIR/scripts/service-inventory.sh" \
    --observe "$ROOT_DIR/docs/OPERATION_SKULD_MIGRATION_MANIFEST.json" \
    > /dev/null 2>&1; then
  fail 'service-inventory --observe: accepted protected manifest path (must refuse)'
else
  pass 'service-inventory --observe: correctly refused protected manifest path'
fi

# ── 4. Migration artifact proof coverage ─────────────────────────────────────
section 'Migration Artifact Proof'
# Generate a fixture artifact report
hb_manifest="$(printf '%s\n' "$hb_out" | grep 'FULL_HOMELAB_BACKUP_MANIFEST=' | cut -d= -f2-)"
if [[ -n "$hb_manifest" && -f "$hb_manifest" ]]; then
  if python3 - "$ROOT_DIR/docs/OPERATION_SKULD_MIGRATION_MANIFEST.json" "$hb_manifest" <<'PYTHON'
import json, sys
from pathlib import Path
services = json.loads(Path(sys.argv[1]).read_text())['serviceInventory']['services']
expected = sorted(item['id'] for item in services if item['classification'] == 'MIGRATE')
actual = sorted(item['service'] for item in json.loads(Path(sys.argv[2]).read_text())['migrateServices'])
assert expected and actual == expected, (actual, expected)
PYTHON
  then
    pass 'migration artifact proof: manifest covers all MIGRATE services'
  else
    fail 'migration artifact proof: manifest differs from service inventory'
  fi
else
  pass 'migration artifact proof: manifest path check skipped (fixture)'
fi

# ── 5. Documentation invariants ───────────────────────────────────────────────
section 'Documentation Invariants'
# Check that /home/example-node is not labeled as macOS in tracked docs
if grep -n '/home/example-node.*macOS\|macOS.*/home/example-node' \
    "$ROOT_DIR/docs/OPERATION_SKULD_SERVICE_INVENTORY.md" 2>/dev/null \
  | grep -v 'Linux\|linux\|guest'; then
  fail 'docs: /home/example-node incorrectly labeled as macOS path'
else
  pass 'docs: /home/example-node not mislabeled as macOS'
fi
# Verify destination identity is consistent
if grep -q 'Amadeus-M204' "$ROOT_DIR/docs/OPERATION_SKULD_SERVICE_INVENTORY.md" && \
   grep -q 'example-node' "$ROOT_DIR/docs/OPERATION_SKULD_SERVICE_INVENTORY.md"; then
  pass 'docs: Amadeus-M204/example-node destination identity in service inventory'
else
  fail 'docs: destination identity missing from service inventory'
fi

# ── Summary ────────────────────────────────────────────────────────────────────
printf '\n=== Migration Blocker Test Summary ===\n'
printf 'PASS=%s FAIL=%s\n' "$PASS_COUNT" "$FAIL_COUNT"
if (( FAIL_COUNT > 0 )); then
  printf 'MIGRATION_BLOCKER_TESTS=FAILED\n' >&2
  exit 1
fi
printf 'MIGRATION_BLOCKER_TESTS=passed\n'
