#!/bin/bash
set -Eeuo pipefail
[[ "${1:-}" == --apply && $# == 1 ]] || { echo 'Use --apply to update backup alert wording.' >&2; exit 2; }
root="$(cd "$(dirname "$0")/.." && pwd)"
candidate="$root/infra/network-observatory/grafana/provisioning/alerting/jobs-deadman.yaml"
orb -m nyannyan -u root python3 - "$candidate" <<'PY'
import os, pathlib, shutil, subprocess, sys, time
source=pathlib.Path(sys.argv[1]); target=pathlib.Path('/var/lib/casaos/apps/network-observatory/grafana/provisioning/alerting/jobs-deadman.yaml')
new=source.read_text()
old=new.replace('Lab service configuration and database backup has not succeeded in over 8 days', 'Full HomeLab backup has not succeeded in over 8 days')
old=old.replace('The scheduled Lab service backup is stale or has not reported. Avalon media, Mac state, and VPS state are not covered.', 'Dead-man alert triggered: time() - amadeus_job_last_success_timestamp_seconds{job=\\"full-homelab-backup\\"} > 691200 or no success metric reported.')
if old==new or target.is_symlink() or target.read_text()!=old: raise SystemExit('live backup alert differs from expected baseline')
backup=pathlib.Path('/DATA/AppData/network-observatory/backups')/('backup-alert-'+time.strftime('%Y%m%dT%H%M%SZ',time.gmtime()))
backup.mkdir(mode=0o700); shutil.copy2(target,backup/'jobs-deadman.yaml')
stage=target.with_suffix('.yaml.new')
try:
    stage.write_text(new); os.chmod(stage,0o644); os.replace(stage,target)
    subprocess.run(['docker','restart','amadeus-network-observatory-grafana-1'],check=True,timeout=45,stdout=subprocess.DEVNULL)
except BaseException:
    shutil.copy2(backup/'jobs-deadman.yaml',target)
    subprocess.run(['docker','restart','amadeus-network-observatory-grafana-1'],check=False,timeout=45,stdout=subprocess.DEVNULL)
    raise
print('BACKUP_ALERT_UPDATED backup='+str(backup))
PY
