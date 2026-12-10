#!/bin/bash
set -Eeuo pipefail
[[ "${1:-}" == --apply && $# == 1 ]] || { echo 'Use --apply to install the five VPS missing-metric checks.' >&2; exit 2; }
root="$(cd "$(dirname "$0")/.." && pwd)"
candidate="$root/infra/network-observatory/grafana/provisioning/alerting/availability.yaml"
orb -m nyannyan -u root python3 - "$candidate" <<'PY'
import os, pathlib, shutil, subprocess, sys, time
source=pathlib.Path(sys.argv[1])
target=pathlib.Path('/var/lib/casaos/apps/network-observatory/grafana/provisioning/alerting/availability.yaml')
new=source.read_text()
previous=new
for svc in ('caddy','xray','frps','haproxy','subscription'):
    clause=f' or label_replace(absent_over_time(vps_systemd_service_up{{job=\\"vps\\",service=\\"{svc}\\"}}[5m]), \\"signal\\", \\"systemd\\", \\"job\\", \\".*\\")'
    if previous.count(clause)!=1: raise SystemExit('candidate clause mismatch')
    previous=previous.replace(clause,'')
if target.is_symlink() or target.read_text()!=previous: raise SystemExit('live Grafana rule differs from expected baseline')
backup=pathlib.Path('/DATA/AppData/network-observatory/backups')/('vps-alerting-'+time.strftime('%Y%m%dT%H%M%SZ',time.gmtime()))
backup.mkdir(mode=0o700)
shutil.copy2(target,backup/'availability.yaml')
stage=target.with_suffix('.yaml.new')
try:
    stage.write_text(new); os.chmod(stage,0o644); os.replace(stage,target)
    subprocess.run(['docker','restart','amadeus-network-observatory-grafana-1'],check=True,timeout=45,stdout=subprocess.DEVNULL)
except BaseException:
    shutil.copy2(backup/'availability.yaml',target)
    subprocess.run(['docker','restart','amadeus-network-observatory-grafana-1'],check=False,timeout=45,stdout=subprocess.DEVNULL)
    raise
print('VPS_ALERTING_INSTALLED backup='+str(backup))
PY
