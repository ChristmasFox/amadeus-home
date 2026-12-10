#!/usr/bin/env python3
"""Deploy only accounting_service.py; never alter the accounting store or unit."""
import argparse
import base64
import hashlib
import json
from pathlib import Path
import shlex
import subprocess

ROOT = Path(__file__).resolve().parents[1]
SOURCE = ROOT / 'infra/vps/subscription/accounting_service.py'
REMOTE = r'''
import base64, hashlib, json, os, pathlib, sqlite3, subprocess, sys, time, urllib.request
p=json.load(sys.stdin)
service=pathlib.Path('/usr/local/libexec/amadeus-gateway-accounting/accounting_service.py')
store=pathlib.Path('/usr/local/libexec/amadeus-gateway-accounting/accounting_store.py')
unit=pathlib.Path('/etc/systemd/system/amadeus-gateway-accounting.service')
db=pathlib.Path('/var/lib/amadeus-accounting/subscription-accounts.sqlite')
def digest(path): return hashlib.sha256(path.read_bytes()).hexdigest()
def run(*cmd): return subprocess.check_output(cmd, text=True).strip()
def account_ids():
    with sqlite3.connect('file:'+str(db)+'?mode=ro', uri=True) as conn:
        return sorted(row[0] for row in conn.execute('SELECT account_id FROM accounts'))
for name,path in [('service',service),('store',store),('unit',unit)]:
    if path.is_symlink() or not path.is_file() or digest(path)!=p[name]: raise SystemExit('preflight mismatch: '+name)
if run('systemctl','is-active','amadeus-gateway-accounting.service')!='active': raise SystemExit('service not active')
candidate=base64.b64decode(p['candidate'], validate=True)
if hashlib.sha256(candidate).hexdigest()!=p['candidate_sha']: raise SystemExit('candidate mismatch')
compile(candidate, str(service), 'exec')
before=account_ids()
if not before: raise SystemExit('no accounting accounts')
if not p['apply']:
    print('VPS_PREFLIGHT=passed'); sys.exit(0)
backup=pathlib.Path('/var/backups/amadeus-vps-observability')
backup.mkdir(mode=0o700, parents=True, exist_ok=True)
checkpoint=backup/('accounting-service-'+time.strftime('%Y%m%dT%H%M%SZ',time.gmtime())+'.py')
fd=os.open(checkpoint, os.O_WRONLY|os.O_CREAT|os.O_EXCL, 0o600)
with os.fdopen(fd,'wb') as f: f.write(service.read_bytes()); f.flush(); os.fsync(f.fileno())
stage=service.with_name('.accounting_service.observability.new')
def install(data):
    fd=os.open(stage, os.O_WRONLY|os.O_CREAT|os.O_EXCL, 0o644)
    with os.fdopen(fd,'wb') as f: f.write(data); f.flush(); os.fsync(f.fileno())
    os.replace(stage,service)
try:
    install(candidate)
    subprocess.run(['systemctl','restart','amadeus-gateway-accounting.service'],check=True,timeout=30)
    ok=False
    for _ in range(20):
        try:
            if run('systemctl','is-active','amadeus-gateway-accounting.service')!='active': raise ValueError('inactive')
            pid=int(run('systemctl','show','amadeus-gateway-accounting.service','-p','MainPID','--value'))
            env=dict(x.split('=',1) for x in pathlib.Path('/proc/'+str(pid)+'/environ').read_bytes().decode().split('\0') if '=' in x)
            token=pathlib.Path(env['VPS_METRICS_TOKEN_FILE']).read_text().strip()
            port=int(env.get('ACCOUNTING_LISTEN_PORT','18796'))
            url='http://localhost:'+str(port)
            with urllib.request.urlopen(url+'/healthz', timeout=3) as resp:
                if json.load(resp).get('status')!='ok': raise ValueError('health')
            req=urllib.request.Request(url+'/metrics',headers={'Authorization':'Bearer '+token})
            with urllib.request.urlopen(req,timeout=5) as resp: metrics=resp.read().decode()
            for name in ('caddy','xray','frps','haproxy','subscription'):
                if 'vps_systemd_service_up{service="'+name+'"} ' not in metrics: raise ValueError('missing service metric')
            if account_ids()!=before or digest(store)!=p['store'] or digest(unit)!=p['unit']: raise ValueError('continuity')
            ok=True; break
        except Exception: time.sleep(1)
    if not ok: raise RuntimeError('post-deploy checks failed')
except BaseException:
    stage.unlink(missing_ok=True)
    install(checkpoint.read_bytes())
    subprocess.run(['systemctl','restart','amadeus-gateway-accounting.service'],check=False,timeout=30)
    print('VPS_ROLLBACK=attempted',file=sys.stderr)
    raise
print('VPS_DEPLOY=passed; checkpoint='+str(checkpoint))
'''

def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--apply', action='store_true')
    parser.add_argument('--expected-service', required=True)
    parser.add_argument('--expected-store', required=True)
    parser.add_argument('--expected-unit', required=True)
    args = parser.parse_args()
    candidate = SOURCE.read_bytes()
    payload = {'service': args.expected_service, 'store': args.expected_store,
               'unit': args.expected_unit, 'candidate': base64.b64encode(candidate).decode(),
               'candidate_sha': hashlib.sha256(candidate).hexdigest(), 'apply': args.apply}
    result = subprocess.run(['ssh', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=8',
                             'amadeus-gateway', 'python3 -c ' + shlex.quote(REMOTE)],
                            input=json.dumps(payload), text=True, timeout=90)
    raise SystemExit(result.returncode)

if __name__ == '__main__':
    main()
