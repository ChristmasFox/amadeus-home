#!/usr/bin/env python3
"""Send a labeled synthetic incident, accelerated reminder, and recovery to the owner."""
import argparse
import hashlib
import json
from pathlib import Path
import subprocess

ROOT = Path(__file__).resolve().parents[1]
BRIDGE = ROOT / 'infra/network-observatory/alert-bridge/alert_bridge.py'

REMOTE = r'''
import datetime, hashlib, json, pathlib, socket, subprocess, sys, tempfile, threading, time, urllib.request, uuid
p=json.load(sys.stdin); source=pathlib.Path(p['source'])
live=pathlib.Path('/var/lib/casaos/apps/network-observatory/alert-bridge/alert_bridge.py')
if hashlib.sha256(source.read_bytes()).hexdigest()!=p['sha'] or hashlib.sha256(live.read_bytes()).hexdigest()!=p['sha']:
    raise SystemExit('live bridge does not match candidate')
outbox=pathlib.Path('/DATA/AppData/openclaw/notifications')
if list(outbox.glob('*.pending.json')): raise SystemExit('outbox is not empty')
sys.path.insert(0,str(source.parent))
import alert_bridge as bridge
host=socket.gethostbyname('localhost')
with tempfile.TemporaryDirectory(prefix='amadeus-reminder-e2e-') as root:
    root=pathlib.Path(root); token=root/'token'; token.write_text('test-token')
    cfg=bridge.BridgeConfig(bind=host,port=0,token_file=str(token),outbox_dir=str(outbox),reminder_state_dir=str(root/'state'))
    server=bridge.AlertBridgeServer(cfg); thread=threading.Thread(target=server.serve_forever,daemon=True); thread.start()
    now=datetime.datetime.now(datetime.timezone.utc).isoformat().replace('+00:00','Z')
    alert={'status':'firing','fingerprint':'e2e-reminder-'+uuid.uuid4().hex,'startsAt':now,
           'labels':{'alertname':'E2EReminderTest','severity':'warning','service':'演练'},
           'annotations':{'summary':'【演练】重复提醒链路测试，不代表真实故障'}}
    payload={'status':'firing','alerts':[alert]}; firing=bridge.build_outbox_events(payload)[0]
    incident=firing['idempotencyKey']; finished=False; enqueued=False
    def post(data):
        req=urllib.request.Request('http://'+host+':'+str(server.server_port)+'/webhook/grafana',
            data=json.dumps(data).encode(),headers={'Content-Type':'application/json','Authorization':'Bearer test-token'},method='POST')
        with urllib.request.build_opener(urllib.request.ProxyHandler({})).open(req,timeout=5) as response: return json.load(response)
    def sent(key):
        for _ in range(240):
            if (outbox/(key+'.sent.json')).is_file(): return
            if (outbox/(key+'.gateway-owned.pending.json')).exists(): raise RuntimeError('gateway accepted custody without delivery confirmation')
            time.sleep(.5)
        raise RuntimeError('test event did not reach sent state')
    def recover():
        alert['status']='resolved'; alert['endsAt']=datetime.datetime.now(datetime.timezone.utc).isoformat().replace('+00:00','Z')
        resolved={'status':'resolved','alerts':[alert]}; event=bridge.build_outbox_events(resolved)[0]
        post(resolved)
        return event['idempotencyKey']
    try:
        if post(payload)!={'accepted':1,'deduplicated':0}: raise RuntimeError('test firing not accepted')
        enqueued=True; sent(incident); print('E2E_FIRING=sent',flush=True)
        if post(payload)!={'accepted':0,'deduplicated':1}: raise RuntimeError('identical firing was not deduplicated')
        with server.reminders.lock:
            state=server.reminders._read(incident); state['next_due']=int(time.time())
            server.reminders._write(incident,state)
            server.reminders.due(server.dispatch_event,time.time())
            reminder=server.reminders._read(incident)['last_key']
        if reminder==incident: raise RuntimeError('reminder not created')
        sent(reminder); print('E2E_REPEAT=sent',flush=True)
        recovery=recover(); finished=True; sent(recovery); print('E2E_RECOVERY=sent',flush=True)
        with server.reminders.lock:
            if server.reminders._read(incident)['status']!='resolved': raise RuntimeError('incident did not resolve')
        print('E2E_DEDUPLICATION=passed',flush=True)
    finally:
        if enqueued and not finished:
            try: recover(); print('E2E_RECOVERY=queued_after_error',flush=True)
            except Exception: print('E2E_RECOVERY=failed',file=sys.stderr,flush=True)
        server.shutdown(); server.server_close(); thread.join(timeout=5)
'''


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--apply', action='store_true', help='send three labeled test notifications')
    args = parser.parse_args()
    if not args.apply:
        print('PLAN: send synthetic firing, reminder, and recovery through the real outbox')
        return
    payload = {'source': str(BRIDGE), 'sha': hashlib.sha256(BRIDGE.read_bytes()).hexdigest()}
    result = subprocess.run(['orb', '-m', 'nyannyan', '-u', 'root', 'setpriv', '--reuid', '1000',
                             '--regid', '1000', '--clear-groups', 'python3', '-c', REMOTE],
                            input=json.dumps(payload), text=True, timeout=420)
    raise SystemExit(result.returncode)


if __name__ == '__main__':
    main()
