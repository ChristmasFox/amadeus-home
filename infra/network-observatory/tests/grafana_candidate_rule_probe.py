"""Evaluate candidate Grafana rules with disposable isolated Grafana and VictoriaMetrics."""
import base64
import json
from pathlib import Path
import subprocess
import sys

alerting = Path(__file__).resolve().parents[1] / 'grafana/provisioning/alerting'
bridge_path = Path(__file__).resolve().parents[1] / 'alert-bridge/alert_bridge.py'
habitat_dashboard = alerting.parent / 'habitat-dashboards/habitat-overview.json'
habitat_provider = alerting.parent / 'dashboards/habitat.yaml'
ruby = 'require "yaml"; require "json"; puts JSON.generate(YAML.load_file(ARGV[0]))'
configs = [json.loads(subprocess.run(['ruby', '-e', ruby, str(alerting / name)], check=True, capture_output=True, text=True).stdout)
           for name in ('availability.yaml', 'vps-reality.yaml', 'blackbox-alerts.yaml', 'habitat.yaml', 'lab-memory.yaml', 'rules.yaml')]
failover = {'vps-reality-switch-error', 'vps-reality-notice-pending'}
selected = failover | {'lab-memory-pipeline','vps-daily-usage-warn', 'm204-service-down', 'openwrt-probe-unavailable', 'm204-snapshot-stale', 'owner-outbox-stuck',
            'vps-reality-probe-failed', 'vps-reality-probe-stale', 'vps-subscription-probe-failed', 'ano-blackbox-probe-failed', 'habitat-unavailable'}
rules = [r for config in configs for g in config['groups'] for r in g['rules'] if r['uid'] in selected]
assert len(rules) == len(selected)
confirmed_probes = {'vps-reality-probe-failed', 'vps-subscription-probe-failed'}
for rule in rules:
    if rule['uid'] in confirmed_probes:
        assert rule['for'] == '0s'
    elif rule['uid'] in failover:
        assert rule['for'] == '6m' and rule['noDataState'] == 'KeepLast'
        assert rule['data'][-1]['model']['expression'] == '$B > 0'
        rule['for'] = '20s'  # Preserve a pending window in the accelerated test.
    else:
        rule['for'] = '0s'  # Accelerate unrelated rules.
policies = json.loads(subprocess.run(['ruby', '-e', ruby, str(alerting / 'policies.yaml')],
                                     check=True, text=True, capture_output=True).stdout)['policies'][0]
assert policies['receiver'] == 'amadeus-alert-bridge' and policies['repeat_interval'] == '4h'
probe_route, = [route for route in policies['routes'] if 'VPSSubscriptionProbeFailed' in route['object_matchers'][0][-1]]
probe_route['receiver'] = 'receiver'
assert probe_route['group_wait'] == '0s'

remote = r'''
import os, subprocess, sys, tempfile
with tempfile.TemporaryDirectory(prefix='ano-rule-test-') as root:
    for d in ('bin','conf','public','data/plugins-bundled'):
        os.makedirs(root+'/'+d, exist_ok=True)
    copies=[('grafana-1:/usr/share/grafana/bin/grafana','bin/grafana'),('grafana-1:/usr/share/grafana/conf/defaults.ini','conf/defaults.ini'),('grafana-1:/usr/share/grafana/public/emails','public/emails'),('grafana-1:/usr/share/grafana/public/views','public/views'),('grafana-1:/usr/share/grafana/data/plugins-bundled/prometheus','data/plugins-bundled/prometheus'),('victoriametrics-1:/victoria-metrics-prod','bin/vm')]
    for source,destination in copies:
        subprocess.run(['docker','cp','amadeus-network-observatory-'+source,root+'/'+destination],check=True,stdout=subprocess.DEVNULL)
    for binary in ('grafana','vm'): os.chmod(root+'/bin/'+binary,0o700)
    result=subprocess.run(['unshare','-n','python3','-c',sys.stdin.read(),root])
    sys.exit(result.returncode)
'''
inner = r'''
import base64,json,os,secrets,socket,subprocess,sys,threading,time,urllib.error,urllib.request
from http.server import BaseHTTPRequestHandler,ThreadingHTTPServer
root=sys.argv[1]
rules=json.loads(base64.b64decode('RULES_BASE64'))
habitat_provider=json.loads(base64.b64decode('HABITAT_PROVIDER_BASE64'))
habitat_dashboard=base64.b64decode('HABITAT_DASHBOARD_BASE64')
probe_route=json.loads(base64.b64decode('PROBE_ROUTE_BASE64'))
open(root+'/alert_bridge.py','wb').write(base64.b64decode('BRIDGE_BASE64'))
sys.path.insert(0,root)
from alert_bridge import AlertBridgeServer, BridgeConfig
subprocess.run(['ip','link','set','lo','up'],check=True,stdout=subprocess.DEVNULL)
host=socket.gethostbyname('localhost')
def port():
    with socket.socket() as sock:
        sock.bind((host,0)); return sock.getsockname()[1]
vmport,grafport=port(),port()
token=secrets.token_hex(16)
open(root+'/token','w').write(token)
bridge=AlertBridgeServer(BridgeConfig(bind=host,port=0,token_file=root+'/token',outbox_dir=root+'/outbox',
                                     reminder_state_dir=root+'/reminders'))
threading.Thread(target=bridge.serve_forever,daemon=True).start()
class Receiver(BaseHTTPRequestHandler):
    events=[]
    def log_message(self,*args): pass
    def do_POST(self):
        body=self.rfile.read(int(self.headers['Content-Length']))
        address='http://'+host+':'+str(bridge.server_address[1])+'/webhook/grafana'
        req=urllib.request.Request(address,data=body,headers={'Content-Type':'application/json','Authorization':'Bearer '+token},method='POST')
        try:
            with urllib.request.build_opener(urllib.request.ProxyHandler({})).open(req,timeout=5) as response:
                result=json.load(response)
            if result['accepted']+result['deduplicated'] != len(json.loads(body)['alerts']): raise ValueError('bridge did not accept alerts')
        except Exception:
            self.send_response(502); self.end_headers(); return
        Receiver.events.append(json.loads(body))
        self.send_response(200); self.end_headers()
receiver=ThreadingHTTPServer((host,0),Receiver)
threading.Thread(target=receiver.serve_forever,daemon=True).start()
provision=root+'/conf/provisioning'
for d in ('alerting','datasources','dashboards','plugins','notifiers','access-control'): os.makedirs(provision+'/'+d)
url=lambda p: 'http://'+host+':'+str(p)
open(provision+'/datasources/synthetic.yaml','w').write(json.dumps({'apiVersion':1,'datasources':[{'name':'synthetic','uid':'ano-vm','type':'prometheus','access':'proxy','url':url(vmport),'jsonData':{'httpMethod':'POST','timeInterval':'10s'}}]}))
open(provision+'/alerting/rules.yaml','w').write(json.dumps({'apiVersion':1,'groups':[{'orgId':1,'name':'candidate-test','folder':'Synthetic','interval':'10s','rules':rules}]}))
open(provision+'/alerting/contacts.yaml','w').write(json.dumps({'apiVersion':1,'contactPoints':[{'orgId':1,'name':'receiver','receivers':[{'uid':'webhook','type':'webhook','settings':{'url':url(receiver.server_port)+'/alerts'}}]}],'policies':[{'orgId':1,'receiver':'receiver','group_by':['alertname'],'group_wait':'1s','group_interval':'2s','repeat_interval':'1h','routes':[probe_route]}]}))
fixtures=root+'/habitat-dashboards'
os.mkdir(fixtures)
open(fixtures+'/habitat-overview.json','wb').write(habitat_dashboard)
habitat_provider["providers"][0]["options"]["path"]=fixtures
open(provision+'/dashboards/habitat.yaml','w').write(json.dumps(habitat_provider))
admin_password=secrets.token_hex(16)
env={'PATH':'/usr/bin:/bin','HOME':root,'GF_PATHS_DATA':root+'/data','GF_PATHS_LOGS':root+'/logs','GF_PATHS_PLUGINS':root+'/plugins','GF_PATHS_PROVISIONING':provision,'GF_SERVER_HTTP_ADDR':host,'GF_SERVER_HTTP_PORT':str(grafport),'GF_SECURITY_ADMIN_PASSWORD':admin_password,'GF_UNIFIED_ALERTING_MIN_INTERVAL':'10s','GF_ANALYTICS_REPORTING_ENABLED':'false','GF_ANALYTICS_CHECK_FOR_UPDATES':'false','GF_ANALYTICS_CHECK_FOR_PLUGIN_UPDATES':'false','GF_PLUGINS_PREINSTALL_DISABLED':'true','GF_NEWS_NEWS_FEED_ENABLED':'false','GOMEMLIMIT':'192MiB'}
log=open(root+'/grafana.log','w+')
vm=subprocess.Popen([root+'/bin/vm','-storageDataPath='+root+'/vmdata','-httpListenAddr='+host+':'+str(vmport),'-search.latencyOffset=0s','-memory.allowedBytes=67108864'],stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
graf=None
opener=urllib.request.build_opener(urllib.request.ProxyHandler({}))
def wait_http(address,proc):
    for _ in range(300):
        try: opener.open(address,timeout=.5).read(); return
        except (OSError,urllib.error.HTTPError):
            if proc.poll() is not None: raise RuntimeError('process exited')
            time.sleep(.1)
    raise RuntimeError('startup timeout')
def write(ssh,probe,stale,backlog):
    timestamp=int(time.time()) - (240 if stale else 0)
    reality_timestamp=int(time.time()) - (601 if stale else 0)
    body=('m204_service_up{job="m204",service="ssh"} '+str(ssh)+'\n'+'m204_openwrt_probe_unavailable{job="m204"} '+str(probe)+'\n'+'m204_snapshot_timestamp_seconds{job="m204"} '+str(timestamp)+'\n'+'ano_owner_outbox_oldest_pending_seconds{job="alert-bridge"} '+str(backlog)+'\n'+'m204_vps_reality_probe_success{job="vps-reality"} '+str(ssh)+'\n'+'m204_vps_subscription_probe_success{job="vps-reality"} '+str(ssh)+'\n'+'m204_vps_reality_probe_timestamp_seconds{job="vps-reality"} '+str(reality_timestamp)+'\n'+'probe_success{job="integrations/blackbox/emby_public"} '+str(ssh)+'\n').encode()
    body+=f'vps_daily_usage_bytes{{job="vps"}} {40000000000 if probe else 14500000000}\n'.encode()
    body+=(''.join(f'm204_vps_probe_failed_attempts{{job="vps-reality",probe="{name}"}} {3 if ssh==0 else 0}\n'
                  for name in ('reality','subscription'))).encode()
    body+=(f'm204_vps_reality_switch_error{{job="vps-reality"}} {probe}\n'
           f'm204_vps_reality_notice_pending{{job="vps-reality"}} {2 * probe}\n').encode()
    body+=(f'lab_memory_ready{{job="LabMemory-index"}} 1\n'
           f'lab_memory_ready{{job="LabMemory-facts"}} 1\n'
           f'lab_memory_ready{{job="LabMemory-daily"}} {ssh}\n').encode()
    # Both probes and both service signals can fail together, with one incident.
    body+=(''.join(f'habitat_probe_success{{job="integrations/blackbox/habitat_{name}"}} {ssh}\n'
                  for name in ('ready','ha_ingress')) + f'up{{job="habitat"}} {ssh}\n' +
           f'habitat_ha_ready{{job="habitat"}} {ssh}\n').encode()
    opener.open(urllib.request.Request(url(vmport)+'/api/v1/import/prometheus',data=body,method='POST'),timeout=5).read()
    opener.open(url(vmport)+'/internal/force_flush',timeout=5).read()
def received(status):
    return {a.get('labels',{}).get('alertname') for event in Receiver.events for a in event.get('alerts',[]) if a.get('status')==status}
expected={'ScheduledJobFailed','VpsDailyUsageWarn','M204ServiceDown','OpenWrtProbeUnavailable','M204SnapshotStale','OwnerOutboxStuck','VPSRealityProbeFailed','VPSRealityProbeStale','VPSSubscriptionProbeFailed','VPSRealitySwitchError','VPSRealityNoticePending','BlackboxProbeFailed','HabitatUnavailable'}
def await_events(status,deadline):
    while time.monotonic()<deadline:
        actual=received(status)
        if expected <= actual: return
        time.sleep(.2)
    raise RuntimeError(status+' missing; seen '+repr(received(status)))
try:
    wait_http(url(vmport)+'/health',vm)
    write(0,1,True,301)
    graf=subprocess.Popen([root+'/bin/grafana','server','--homepath',root,'--config',root+'/conf/defaults.ini'],env=env,stdout=log,stderr=log)
    wait_http(url(grafport)+'/api/health',graf)
    auth='Basic '+base64.b64encode(('admin:'+admin_password).encode()).decode()
    def grafana_get(path):
        req=urllib.request.Request(url(grafport)+path,headers={'Authorization':auth})
        with opener.open(req,timeout=5) as response:
            return json.load(response)
    for _ in range(60):
        try:
            board=grafana_get('/api/dashboards/uid/habitat-overview')['dashboard']
            source=json.loads(habitat_dashboard)
            assert board['title']==source['title'] and board['panels']
            assert [(p['id'],p['title']) for p in board['panels']]==[(p['id'],p['title']) for p in source['panels']]
            break
        except urllib.error.HTTPError as error:
            if error.code != 404: raise
            time.sleep(.2)
    else:
        raise AssertionError("Habitat dashboard was not provisioned")
    print('PASS Grafana provisioned the Habitat dashboard',flush=True)
    await_events('firing',time.monotonic()+120)
    firing=[json.load(open(root+'/outbox/'+name)) for name in os.listdir(root+'/outbox') if name.endswith('.pending.json')]
    assert len(firing)==len(expected) and sum(event['severity']=='error' for event in firing)==6
    assert sum(event['severity']=='warning' for event in firing)==7
    assert sum('LabMemory-daily' in event['headline'] for event in firing)==1
    assert sum('VPS 流量达到预警线' in event['headline'] for event in firing)==1
    assert len([f for f in os.listdir(root+'/reminders') if f.endswith('.json')])==len(expected)-1
    for title in ('VPS Reality 主备切换持续异常','VPS Reality 通知积压'):
        assert sum(title in event['headline'] for event in firing)==1, title
    print('PASS',len(expected),'candidate rules: firing webhooks reached bridge outbox',flush=True)
    write(1,0,False,0)
    await_events('resolved',time.monotonic()+55)
    all_events=[json.load(open(root+'/outbox/'+name)) for name in os.listdir(root+'/outbox') if name.endswith('.pending.json')]
    assert len(all_events)==2*len(expected) and sum(event['severity']=='success' for event in all_events)==len(expected)
    for title in ('VPS Reality 主备检查已恢复','VPS Reality 本机通知积压已清零'):
        assert sum(title in event['headline'] for event in all_events)==1, title
    assert sum("Habitat 家居控制链路异常" in event["headline"] for event in all_events)==1
    assert sum("Habitat 家居控制链路已恢复" in event["headline"] for event in all_events)==1
    assert sum('LabMemory-daily' in event['headline'] and event['severity']=='success' for event in all_events)==1
    bridge.reminders.due(bridge.dispatch_event, time.time()+15000)
    assert all(json.load(open(root+'/reminders/'+f))['status']=='resolved'
               for f in os.listdir(root+'/reminders') if f.endswith('.json'))
    print('PASS',len(expected),'candidate rules: recovery webhooks reached bridge outbox',flush=True)
finally:
    for proc in (graf,vm):
        if proc is None: continue
        proc.terminate()
        try: proc.wait(timeout=5)
        except subprocess.TimeoutExpired: proc.kill(); proc.wait()
    receiver.shutdown(); receiver.server_close()
    bridge.shutdown(); bridge.server_close()
    log.flush(); log.seek(0)
    if not expected <= received('resolved'):
        print('grafana diagnostic:', '\n'.join(x for x in log.read().splitlines() if 'error' in x.lower() or 'ngalert' in x.lower())[-5000:],file=sys.stderr)
    log.close()
'''
inner = inner.replace('HABITAT_DASHBOARD_BASE64', base64.b64encode(habitat_dashboard.read_bytes()).decode())
provider = subprocess.check_output(['ruby', '-e', ruby, str(habitat_provider)])
inner = inner.replace('HABITAT_PROVIDER_BASE64', base64.b64encode(provider).decode())
inner = inner.replace('RULES_BASE64', base64.b64encode(json.dumps(rules).encode()).decode())
inner = inner.replace('PROBE_ROUTE_BASE64', base64.b64encode(json.dumps(probe_route).encode()).decode())
inner = inner.replace('BRIDGE_BASE64', base64.b64encode(bridge_path.read_bytes()).decode())
result = subprocess.run(['orb','-m','nyannyan','-u','root','python3','-c',remote],input=inner,text=True)
sys.exit(result.returncode)
