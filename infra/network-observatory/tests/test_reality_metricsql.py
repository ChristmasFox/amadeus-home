"""Check Reality alert expressions against an isolated VictoriaMetrics instance."""
import json
from pathlib import Path
import subprocess
import sys

RULES = Path(__file__).resolve().parents[1] / 'grafana/provisioning/alerting/vps-reality.yaml'
REMOTE = r'''
import json, os, socket, subprocess, sys, tempfile, time, urllib.parse, urllib.request
rules=json.load(sys.stdin); host=socket.gethostbyname('localhost')
with tempfile.TemporaryDirectory(prefix='reality-metrics-test-') as root:
    binary=os.path.join(root,'vm')
    subprocess.run(['docker','cp','amadeus-network-observatory-victoriametrics-1:/victoria-metrics-prod',binary],check=True,stdout=subprocess.DEVNULL)
    os.chmod(binary,0o700)
    with socket.socket() as sock: sock.bind((host,0)); port=sock.getsockname()[1]
    url='http://'+host+':'+str(port)
    process=subprocess.Popen([binary,'-storageDataPath='+os.path.join(root,'data'),'-httpListenAddr='+host+':'+str(port),'-search.latencyOffset=0s','-memory.allowedBytes=67108864'],stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
    try:
        for _ in range(100):
            try: urllib.request.urlopen(url+'/health',timeout=.5).read(); break
            except OSError: time.sleep(.1)
        else: raise RuntimeError('disposable VictoriaMetrics did not start')
        now=int(time.time())
        def query(name, at):
            args=urllib.parse.urlencode({'query':rules[name],'time':at})
            return json.load(urllib.request.urlopen(url+'/api/v1/query?'+args))['data']['result']
        def ingest(rows):
            req=urllib.request.Request(url+'/api/v1/import/prometheus',data=('\n'.join(rows)+'\n').encode(),method='POST')
            urllib.request.urlopen(req).read(); urllib.request.urlopen(url+'/internal/force_flush').read()
        def write(success, value, stamp, subscription=1, failures=None):
            rows=[f'm204_vps_reality_probe_success{{job="vps-reality"}} {success} {stamp*1000}',f'm204_vps_subscription_probe_success{{job="vps-reality"}} {subscription} {stamp*1000}',f'm204_vps_reality_probe_timestamp_seconds{{job="vps-reality"}} {value} {stamp*1000}']
            if failures is not None:
                rows.extend(f'm204_vps_probe_failed_attempts{{job="vps-reality",probe="{probe}"}} {count} {stamp*1000}'
                            for probe,count in zip(('reality','subscription'),failures))
            ingest(rows)
        def route(stamp, switch, pending, job='vps-reality'):
            ingest([f'm204_vps_reality_switch_error{{job="{job}"}} {switch} {stamp*1000}',
                    f'm204_vps_reality_notice_pending{{job="{job}"}} {pending} {stamp*1000}'])
        def check_route(at, expected):
            values=[]
            for uid in ('vps-reality-switch-error','vps-reality-notice-pending'):
                results=query(uid,at)
                assert len(results)<=1, uid
                values.append(float(results[0]['value'][1]) if results else None)
            assert tuple(values)==expected, (at,values,expected)
        route(now,1,9,'unrelated')
        check_route(now,(None,None))
        for offset,values in [(1,(0,0)), (301,(1,0)), (601,(1,3)), (901,(0,1)), (1201,(0,0))]:
            route(now+offset,*values)
            check_route(now+offset,values)
            check_route(now+offset+295,values)
        check_route(now+1802,(None,None))
        assert len(query('vps-reality-probe-stale',now)) == 1
        write(1,now,now)
        assert not query('vps-reality-probe-failed',now)
        assert not query('vps-subscription-probe-failed',now)
        assert not query('vps-reality-probe-stale',now)
        write(0,now+1,now+1,subscription=0)
        assert not query('vps-reality-probe-failed',now+1)
        assert not query('vps-subscription-probe-failed',now+1)
        write(1,now+2,now+2,failures=(1,2))
        assert not query('vps-reality-probe-failed',now+2)
        assert not query('vps-subscription-probe-failed',now+2)
        write(1,now+3,now+3,subscription=0,failures=(0,3))
        assert not query('vps-reality-probe-failed',now+3)
        assert len(query('vps-subscription-probe-failed',now+3)) == 1
        write(0,now+4,now+4,failures=(3,0))
        assert len(query('vps-reality-probe-failed',now+4)) == 1
        assert not query('vps-subscription-probe-failed',now+4)
        assert len(query('vps-reality-probe-failed',now+330)) == 1
        write(1,now+331,now+331,failures=(0,0))
        assert not query('vps-reality-probe-failed',now+331)
        assert not query('vps-subscription-probe-failed',now+331)
        assert len(query('vps-reality-probe-stale',now+932)) == 1
        print('REALITY_ALERT_EXPRESSIONS=passed')
    finally:
        process.terminate(); process.wait(timeout=10)
'''


def main():
    ruby = 'require "yaml"; require "json"; puts JSON.generate(YAML.load_file(ARGV[0]))'
    parsed = subprocess.run(['ruby', '-e', ruby, str(RULES)], check=True, text=True, capture_output=True)
    config = json.loads(parsed.stdout)
    rules = {rule['uid']: rule['data'][0]['model']['expr'] for group in config['groups'] for rule in group['rules']}
    result = subprocess.run(['orb', '-m', 'nyannyan', '-u', 'root', 'python3', '-c', REMOTE],
                            input=json.dumps(rules), text=True)
    return result.returncode


if __name__ == '__main__':
    sys.exit(main())
