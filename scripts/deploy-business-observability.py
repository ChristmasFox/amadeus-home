#!/usr/bin/env python3
"""Deploy the reminder bridge, public probes, or their rules with checkpoints."""
import argparse
import base64
import json
from pathlib import Path
import subprocess

ROOT = Path(__file__).resolve().parents[1]
FILES = {
    'bridge': ['infra/network-observatory/alert-bridge/alert_bridge.py'],
    'probes': ['infra/network-observatory/alloy/config.alloy', 'infra/network-observatory/alloy/blackbox.yml'],
    'reality': ['infra/network-observatory/grafana/provisioning/alerting/vps-reality.yaml'],
    'rules': ['infra/network-observatory/grafana/provisioning/alerting/availability.yaml',
              'infra/network-observatory/grafana/provisioning/alerting/vps-reality.yaml'],
}

REMOTE = r'''
import base64, datetime, hashlib, json, os, pathlib, shutil, subprocess, sys, tempfile, time, urllib.parse, urllib.request
p=json.load(sys.stdin); stage=p['stage']; apply=p['apply']; payload=p['files']
root=pathlib.Path('/var/lib/casaos/apps/network-observatory')
backup_root=pathlib.Path('/DATA/AppData/network-observatory/backups')
outbox=pathlib.Path('/DATA/AppData/openclaw/notifications')
if stage == "probes":
    import fcntl
    sys.path.insert(0, str(root / "scripts"))
    from alloy_guard import Guard, LOCK
    if apply:
        lock = open(LOCK, "a")
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    guard = Guard()

def call(*args, **kw): return subprocess.run(args,check=True,**kw)
def docker(*args): return subprocess.check_output(['docker',*args],text=True).strip()
def digest(data): return hashlib.sha256(data).hexdigest()
def get(item, key): return base64.b64decode(payload[item][key],validate=True)
def exact(path, expected):
    if path.is_symlink() or not path.is_file() or digest(path.read_bytes())!=digest(expected):
        raise RuntimeError('live baseline changed: '+str(path))
def running(name):
    if docker('inspect',name,'--format','{{.State.Running}}')!='true': raise RuntimeError('container is not running: '+name)
def vm_query(query):
    address=docker('inspect','amadeus-network-observatory-victoriametrics-1','--format','{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}')
    url='http://'+address+':8428/api/v1/query?'+urllib.parse.urlencode({'query':query})
    with urllib.request.build_opener(urllib.request.ProxyHandler({})).open(url,timeout=5) as response:
        return json.load(response)['data']['result']
def atomic(path, data):
    fd,name=tempfile.mkstemp(prefix='.'+path.name+'.',dir=path.parent)
    try:
        with os.fdopen(fd,'wb') as f:
            os.fchmod(f.fileno(),0o644); f.write(data); f.flush(); os.fsync(f.fileno())
        os.replace(name,path)
    finally:
        pathlib.Path(name).unlink(missing_ok=True)
def checkpoint():
    path=backup_root/('business-health-'+stage+'-'+datetime.datetime.now(datetime.timezone.utc).strftime('%Y%m%dT%H%M%SZ'))
    path.mkdir(mode=0o700); return path
def compose(*args):
    call('docker','compose','-f',str(root/'compose.yaml'),'-f',str(root/'compose.live.yaml'),
         '--env-file','/DATA/AppData/network-observatory/runtime.env',*args,
         cwd=root,stdout=subprocess.DEVNULL,stderr=subprocess.PIPE,timeout=300)
def verify_bridge_image(ref, expected_id):
    result=subprocess.run(['docker','image','inspect',ref,'--format','{{.Id}}'],
                          capture_output=True,text=True,timeout=15)
    if result.returncode or result.stdout.strip()!=expected_id:
        raise RuntimeError('bridge image missing or changed; no safe rollback to that image')
def check_probe_series():
    expected={'integrations/blackbox/immich_public','integrations/blackbox/emby_public','integrations/blackbox/vps_derp_public'}
    result=vm_query('probe_success{job=~"integrations/blackbox/(immich_public|emby_public|vps_derp_public)"}')
    return expected.issubset({x['metric'].get('job') for x in result})
def wait_running(name):
    for _ in range(45):
        try: running(name); return
        except (RuntimeError,subprocess.CalledProcessError): time.sleep(1)
    raise RuntimeError('container did not start: '+name)

def install_reality_alerts():
    """Append only the failover group. Removing YAML alone leaves provisioned rules in Grafana."""
    import sqlite3
    name='amadeus-network-observatory-grafana-1'
    running(name)
    mounts=json.loads(docker('inspect',name,'--format','{{json .Mounts}}'))
    sources={v['Destination']:pathlib.Path(v['Source']) for v in mounts}
    if sources.get('/etc/grafana/provisioning')!=root/'grafana/provisioning':
        raise RuntimeError('unexpected Grafana provisioning mount')
    db=sources['/var/lib/grafana']/'grafana.db'
    target=root/'grafana/provisioning/alerting/vps-reality.yaml'
    additions={'vps-reality-switch-error','vps-reality-notice-pending'}
    required={'vps-reality-probe-failed','vps-subscription-probe-failed','vps-reality-probe-stale'}
    candidate=get('reality','candidate')
    marker=b'\n  - orgId: 1\n    name: vps-reality-failover\n'
    original,sep,group=candidate.partition(marker)
    if not sep or group.count(b'- uid: ')!=len(additions) or not all(
            b'- uid: '+uid.encode()+b'\n' in group for uid in additions):
        raise RuntimeError('unexpected Reality failover group')
    def rule_ids():
        with sqlite3.connect(db.as_uri()+'?mode=ro',uri=True,timeout=4) as conn:
            conn.execute('PRAGMA query_only=ON')
            return {row[0] for row in conn.execute('SELECT uid FROM alert_rule WHERE org_id=1')}
    def reload_rules(data, expected):
        # Explicitly remove only our two UIDs on rollback, then restore byte-identical YAML.
        provision=data
        if data==original:
            provision+=b'\ndeleteRules:\n'+b''.join(b'  - orgId: 1\n    uid: '+uid.encode()+b'\n' for uid in sorted(additions))
        atomic(target,provision)
        started=datetime.datetime.now(datetime.timezone.utc).isoformat()
        call('docker','restart',name,timeout=45,stdout=subprocess.DEVNULL,stderr=subprocess.PIPE)
        for _ in range(45):
            result=call('docker','logs','--since',started,name,capture_output=True,text=True,timeout=5)
            lines=[line for line in (result.stdout+result.stderr).splitlines() if 'logger=provisioning.alerting' in line]
            if any('level=error' in line for line in lines):
                raise RuntimeError('Grafana alert provisioning failed')
            if any('finished to provision alerting' in line for line in lines):
                health=subprocess.run(['docker','exec',name,'curl','-fsS','--max-time','3',
                                       'http://localhost:3000/api/health'],capture_output=True,text=True,timeout=6)
                if health.returncode==0 and json.loads(health.stdout)['database']=='ok' and rule_ids()==expected:
                    if provision!=data:
                        exact(target,provision)
                        atomic(target,data)
                    return
            time.sleep(1)
        raise RuntimeError('Grafana did not load the expected rule set')
    rollback=p.get('rollback')
    before,after=(candidate,original) if rollback else (original,candidate)
    exact(target,before)
    installed=rule_ids()
    if not required<=installed or (installed & additions)!=(additions if rollback else set()):
        raise RuntimeError('unexpected installed Reality rules')
    if rollback:
        saved=pathlib.Path(rollback).resolve(strict=True)
        if saved.parent!=backup_root.resolve() or not saved.name.startswith('business-health-reality-'):
            raise RuntimeError('invalid Reality checkpoint')
        exact(saved/target.name,original)
    else:
        for signal in ('switch_error','notice_pending'):
            result=vm_query('last_over_time(m204_vps_reality_'+signal+'{job="vps-reality"}[10m])')
            if len(result)!=1: raise RuntimeError('missing or ambiguous Reality metric: '+signal)
    print(('ROLLBACK_' if rollback else '')+'PREFLIGHT reality ready',flush=True)
    if not apply: return
    if not rollback:
        saved=checkpoint()
        shutil.copy2(target,saved/target.name)
        exact(saved/target.name,original)
    print('REALITY_CHECKPOINT='+str(saved),flush=True)
    exact(target,before)
    try:
        reload_rules(after,installed-additions if rollback else installed|additions)
    except BaseException:
        reload_rules(before,installed)
        raise
    print(('ROLLED_BACK' if rollback else 'APPLIED')+' reality checkpoint='+str(saved),flush=True)

running('amadeus-network-observatory-victoriametrics-1')
if stage=='reality':
    install_reality_alerts()
    sys.exit(0)
if p.get('rollback'):
    saved=pathlib.Path(p['rollback']).resolve(strict=True)
    if saved.parent!=backup_root.resolve() or not saved.name.startswith('business-health-'+stage+'-'):
        raise RuntimeError('invalid checkpoint')
    if stage=='bridge':
        name='amadeus-network-observatory-alert-bridge-1'; running(name)
        source=root/'alert-bridge/alert_bridge.py'; live=root/'compose.live.yaml'
        exact(source,get('bridge','candidate'))
        original=(saved/'compose.live.yaml').read_text()
        anchor='      ALERT_BRIDGE_OUTBOX_DIR: /outbox\n'
        image=json.loads((saved/'image.json').read_text())
        expected=(original if image.get('mode')=='update' else
                  original.replace(anchor,anchor+'      ALERT_BRIDGE_REMINDER_STATE_DIR: /outbox/.grafana-reminders\n'))
        if original.count(anchor)!=1 or live.read_text()!=expected:
            raise RuntimeError('current bridge configuration changed')
        alarms=vm_query('grafana_alerting_alerts{state=~"alerting|pending"}')
        if list(outbox.glob('*.pending.json')) or len(alarms)!=2 or any(float(x['value'][1])!=0 for x in alarms):
            raise RuntimeError('resolve active alerts and pending messages before bridge rollback')
        if not image['id'].startswith('sha256:') or not image['ref'].startswith('local/amadeus-network-observatory-alert-bridge:'):
            raise RuntimeError('invalid saved bridge image')
        verify_bridge_image(image.get('recoveryRef',image['id']),image['id'])
        print('ROLLBACK_PREFLIGHT bridge ready',flush=True)
        if not apply: sys.exit(0)
        atomic(source,(saved/'alert_bridge.py').read_bytes()); atomic(live,original.encode())
        call('docker','tag',image['id'],image['ref'],stdout=subprocess.DEVNULL,stderr=subprocess.PIPE,timeout=20)
        compose('up','-d','--no-build','--no-deps','alert-bridge'); wait_running(name)
    elif stage=='rules':
        name='amadeus-network-observatory-grafana-1'; running(name)
        availability=root/'grafana/provisioning/alerting/availability.yaml'; reality=root/'grafana/provisioning/alerting/vps-reality.yaml'
        exact(availability,get('availability','candidate')); exact(reality,get('reality','candidate'))
        print('ROLLBACK_PREFLIGHT rules ready',flush=True)
        if not apply: sys.exit(0)
        atomic(availability,(saved/'availability.yaml').read_bytes()); reality.unlink()
        call('docker','restart',name,stdout=subprocess.DEVNULL,stderr=subprocess.PIPE,timeout=45); wait_running(name)
    else:
        name='amadeus-network-observatory-alloy-1'; running(name)
        config=root/'alloy/config.alloy'; modules=root/'alloy/blackbox.yml'
        if (root/'grafana/provisioning/alerting/vps-reality.yaml').exists():
            raise RuntimeError('roll back Grafana rules before public probes')
        exact(root/'grafana/provisioning/alerting/availability.yaml',get('availability_base','base'))
        before=(saved/'config.alloy').read_text(); candidate=get('config','candidate').decode()
        anchor='      {\n        name    = "collector_tcp",\n        address = "collector:8443",\n        module  = "tcp_connect",\n      },'
        start='      {\n        name    = "immich_public",'
        first=candidate.index(start); last=candidate.index('\n    ],',first)
        expected=before.replace(anchor,anchor+'\n'+candidate[first:last])
        if before.count(anchor)!=1 or config.read_text()!=expected: raise RuntimeError('current Alloy configuration changed')
        exact(modules,get('modules','candidate'))
        guard.plan(before.encode(), (saved/'blackbox.yml').read_bytes(), p['alloy_review'], apply)
        print('ROLLBACK_PREFLIGHT probes ready',flush=True)
        if not apply: sys.exit(0)
        atomic(config,before.encode()); atomic(modules,(saved/'blackbox.yml').read_bytes())
        call('docker','restart',name,stdout=subprocess.DEVNULL,stderr=subprocess.PIPE,timeout=45); wait_running(name)
        guard.finish()
    print('ROLLED_BACK '+stage+' checkpoint='+str(saved),flush=True)
    sys.exit(0)
if stage=='bridge':
    name='amadeus-network-observatory-alert-bridge-1'; running(name)
    source=root/'alert-bridge/alert_bridge.py'; live=root/'compose.live.yaml'
    update=p.get('update_expected_sha')
    if update:
        if source.is_symlink() or not source.is_file() or digest(source.read_bytes())!=update:
            raise RuntimeError('live bridge version changed')
    else:
        exact(source,get('bridge','base'))
    if live.is_symlink() or not live.is_file() or not outbox.is_dir():
        raise RuntimeError('bridge compose file or outbox unavailable')
    before=live.read_text(); anchor='      ALERT_BRIDGE_OUTBOX_DIR: /outbox\n'
    if before.count(anchor)!=1 or (('ALERT_BRIDGE_REMINDER_STATE_DIR' in before) != bool(update)):
        raise RuntimeError('unexpected bridge compose override')
    state_path=outbox/'.grafana-reminders'
    if ((state_path.exists() != bool(update)) or state_path.is_symlink()
            or (update and not state_path.is_dir()) or list(outbox.glob('*.pending.json'))):
        raise RuntimeError('existing reminder state or pending notifications need review')
    alarms=vm_query('grafana_alerting_alerts{state=~"alerting|pending"}')
    if len(alarms)!=2 or any(float(x['value'][1])!=0 for x in alarms):
        raise RuntimeError('Grafana has active or pending alerts')
    user=docker('inspect',name,'--format','{{.Config.User}}')
    if user!='1000:1000': raise RuntimeError('unexpected bridge user')
    image_id=docker('inspect',name,'--format','{{.Image}}')
    image_ref=docker('inspect',name,'--format','{{.Config.Image}}')
    if not image_id.startswith('sha256:') or not image_ref.startswith('local/amadeus-network-observatory-alert-bridge:'):
        raise RuntimeError('unexpected bridge image')
    verify_bridge_image(image_ref,image_id)
    print('PREFLIGHT bridge ready',flush=True)
    if not apply: sys.exit(0)
    saved=checkpoint(); shutil.copy2(source,saved/'alert_bridge.py'); shutil.copy2(live,saved/'compose.live.yaml')
    # Compose replaces the live tag. Keep the old OCI index reachable for rollback.
    recovery_ref=image_ref.split(':')[0]+':rollback-'+image_id.split(':')[1]
    call('docker','tag',image_id,recovery_ref,stdout=subprocess.DEVNULL,stderr=subprocess.PIPE,timeout=20)
    verify_bridge_image(recovery_ref,image_id)
    (saved/'image.json').write_text(json.dumps({'id':image_id,'ref':image_ref,'recoveryRef':recovery_ref,
                                               'mode':'update' if update else 'install'}))
    try:
        atomic(source,get('bridge','candidate'))
        if not update:
            atomic(live,before.replace(anchor,anchor+'      ALERT_BRIDGE_REMINDER_STATE_DIR: /outbox/.grafana-reminders\n').encode())
        compose('config','-q'); compose('up','-d','--build','--no-deps','alert-bridge')
        wait_running(name)
        environment=docker('inspect',name,'--format','{{json .Config.Env}}')
        if 'ALERT_BRIDGE_REMINDER_STATE_DIR=/outbox/.grafana-reminders' not in json.loads(environment):
            raise RuntimeError('bridge reminder configuration missing')
    except BaseException:
        atomic(source,(saved/'alert_bridge.py').read_bytes()); atomic(live,(saved/'compose.live.yaml').read_bytes())
        try:
            verify_bridge_image(recovery_ref,image_id)
            call('docker','tag',image_id,image_ref,stdout=subprocess.DEVNULL,stderr=subprocess.PIPE,timeout=20)
            compose('up','-d','--no-build','--no-deps','alert-bridge')
        except Exception: print('ROLLBACK bridge failed; checkpoint='+str(saved),file=sys.stderr)
        raise
    print('APPLIED bridge checkpoint='+str(saved),flush=True)
elif stage=='probes':
    name='amadeus-network-observatory-alloy-1'; running(name)
    config=root/'alloy/config.alloy'; modules=root/'alloy/blackbox.yml'
    exact(modules,get('modules','base'))
    if config.is_symlink() or not config.is_file(): raise RuntimeError('unsafe Alloy config path')
    before=config.read_text(); candidate=get('config','candidate').decode()
    anchor='      {\n        name    = "collector_tcp",\n        address = "collector:8443",\n        module  = "tcp_connect",\n      },'
    start='      {\n        name    = "immich_public",'
    if before.count(anchor)!=1 or any(x in before for x in ('immich_public','emby_public','vps_derp_public')):
        raise RuntimeError('unexpected live Alloy target configuration')
    first=candidate.index(start); last=candidate.index('\n    ],',first)
    new=before.replace(anchor,anchor+'\n'+candidate[first:last])
    guard.plan(new.encode(), get('modules','candidate'), p['alloy_review'], apply)
    print('PREFLIGHT probes ready',flush=True)
    if not apply: sys.exit(0)
    saved=checkpoint(); shutil.copy2(config,saved/'config.alloy'); shutil.copy2(modules,saved/'blackbox.yml')
    try:
        atomic(config,new.encode()); atomic(modules,get('modules','candidate'))
        call('docker','exec',name,'alloy','fmt','/etc/alloy/config.alloy',stdout=subprocess.DEVNULL,stderr=subprocess.PIPE,timeout=20)
        call('docker','restart',name,stdout=subprocess.DEVNULL,stderr=subprocess.PIPE,timeout=45)
        wait_running(name)
        for _ in range(30):
            if check_probe_series(): break
            time.sleep(5)
        else: raise RuntimeError('new public probe series did not appear')
        guard.finish()
    except BaseException:
        atomic(config,(saved/'config.alloy').read_bytes()); atomic(modules,(saved/'blackbox.yml').read_bytes())
        subprocess.run(['docker','restart',name],stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL,timeout=45)
        raise
    print('APPLIED probes checkpoint='+str(saved),flush=True)
elif stage=='rules':
    name='amadeus-network-observatory-grafana-1'; running(name)
    availability=root/'grafana/provisioning/alerting/availability.yaml'
    reality=root/'grafana/provisioning/alerting/vps-reality.yaml'
    exact(availability,get('availability','base'))
    if reality.exists() or reality.is_symlink() or not check_probe_series(): raise RuntimeError('rules already installed or public probe metrics absent')
    for metric in ('m204_vps_reality_probe_success','m204_vps_subscription_probe_success','m204_vps_reality_probe_timestamp_seconds'):
        if len(vm_query(metric+'{job="vps-reality"}'))!=1: raise RuntimeError('Reality probe metric absent: '+metric)
    print('PREFLIGHT rules ready',flush=True)
    if not apply: sys.exit(0)
    saved=checkpoint(); shutil.copy2(availability,saved/'availability.yaml')
    try:
        atomic(availability,get('availability','candidate')); atomic(reality,get('reality','candidate'))
        call('docker','restart',name,stdout=subprocess.DEVNULL,stderr=subprocess.PIPE,timeout=45)
        wait_running(name)
        for _ in range(45):
            result=subprocess.run(['docker','logs','--since','90s',name],capture_output=True,text=True,timeout=5)
            lines=[x for x in result.stdout.splitlines()+result.stderr.splitlines() if 'logger=provisioning.alerting' in x]
            if any('level=error' in x for x in lines): raise RuntimeError('Grafana alert provisioning failed')
            if any('finished to provision alerting' in x for x in lines): break
            time.sleep(1)
        else: raise RuntimeError('Grafana alert provisioning did not finish')
    except BaseException:
        atomic(availability,(saved/'availability.yaml').read_bytes()); reality.unlink(missing_ok=True)
        subprocess.run(['docker','restart',name],stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL,timeout=45)
        raise
    print('APPLIED rules checkpoint='+str(saved),flush=True)
'''


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('stage', choices=FILES)
    parser.add_argument('--alloy-review', metavar='SHA256')
    parser.add_argument('--apply', action='store_true')
    parser.add_argument('--rollback-checkpoint', help='checkpoint to restore; defaults to preview')
    parser.add_argument('--update-expected-sha', help='update the installed bridge only if its SHA-256 matches')
    args = parser.parse_args()
    if args.update_expected_sha and (args.stage != 'bridge' or args.rollback_checkpoint or len(args.update_expected_sha) != 64 or any(x not in '0123456789abcdef' for x in args.update_expected_sha)):
        parser.error('--update-expected-sha requires bridge and a lowercase SHA-256')
    base_ref = subprocess.check_output(['git', '-C', str(ROOT), 'merge-base', 'HEAD', 'origin/main'], text=True).strip()
    names = {'bridge': ['bridge'], 'probes': ['config', 'modules'], 'reality': ['reality'], 'rules': ['availability', 'reality']}[args.stage]
    files = {}
    for name, path in zip(names, FILES[args.stage]):
        candidate = (ROOT / path).read_bytes()
        baseline = subprocess.run(['git', '-C', str(ROOT), 'show', base_ref+':'+path], capture_output=True)
        files[name] = {'candidate': base64.b64encode(candidate).decode(),
                       'base': base64.b64encode(baseline.stdout if baseline.returncode == 0 else b'').decode()}
    if args.stage == 'probes' and args.rollback_checkpoint:
        path = 'infra/network-observatory/grafana/provisioning/alerting/availability.yaml'
        baseline = subprocess.check_output(['git', '-C', str(ROOT), 'show', base_ref+':'+path])
        files['availability_base'] = {'base': base64.b64encode(baseline).decode()}
    payload = {'stage': args.stage, 'alloy_review': args.alloy_review, 'apply': args.apply, 'rollback': args.rollback_checkpoint,
               'update_expected_sha': args.update_expected_sha, 'files': files}
    result = subprocess.run(['orb', '-m', 'nyannyan', '-u', 'root', 'python3', '-c', REMOTE],
                            input=json.dumps(payload), text=True, timeout=480)
    raise SystemExit(result.returncode)


if __name__ == '__main__':
    main()
