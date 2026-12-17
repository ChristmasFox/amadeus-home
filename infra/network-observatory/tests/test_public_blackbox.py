"""Exercise candidate Alloy blackbox modules with an isolated VictoriaMetrics."""
import json
from pathlib import Path
import subprocess
import sys

MODULES = Path(__file__).resolve().parents[1] / 'alloy/blackbox.yml'
REMOTE = r"""
import http.server, json, os, pathlib, socket, subprocess, sys, tempfile, threading, time, urllib.parse, urllib.request, uuid
modules=sys.stdin.read()
loopback=socket.gethostbyname('localhost')
def free_port():
    with socket.socket() as s:
        s.bind((loopback,0)); return s.getsockname()[1]
class BadResponse(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        self.send_response(302 if self.path == '/redirect' else 200)
        if self.path == '/redirect':
            self.send_header('Location', '/healthy')
        self.send_header('Content-Type', 'application/json')
        self.end_headers()
        reply = {'version': '2026.11.3', 'settings': {'disableUserRegistration': self.path != '/open'}}
        if self.path == '/missing':
            del reply['version']
        self.wfile.write(json.dumps(reply).encode())
    def log_message(self,*args): pass
http=http.server.HTTPServer((loopback,0),BadResponse)
thread=threading.Thread(target=http.serve_forever,daemon=True); thread.start()
name='amadeus-blackbox-test-'+uuid.uuid4().hex
started=False
with tempfile.TemporaryDirectory(prefix='blackbox-test-') as tmp:
    root=pathlib.Path(tmp); vm=root/'vm'; port=free_port(); alloy_port=free_port()
    while alloy_port == port: alloy_port=free_port()
    subprocess.run(['docker','cp','amadeus-network-observatory-victoriametrics-1:/victoria-metrics-prod',str(vm)],check=True,stdout=subprocess.DEVNULL)
    os.chmod(vm,0o700)
    (root/'blackbox.yml').write_text(modules)
    config='''prometheus.exporter.blackbox "test" {
  config_file = "/config/blackbox.yml"
  targets = [
    { name = "bitwarden_public", address = "https://vault.nyannyan.top/api/config", module = "bitwarden_public_config" },
    { name = "immich_public", address = "https://immich.nyannyan.top/api/server/ping", module = "immich_public_ping" },
    { name = "emby_public", address = "https://emby.nyannyan.top/System/Info/Public", module = "emby_public_info" },
    { name = "vps_derp_public", address = "https://sub.nyannyan.top/generate_204", module = "vps_derp_public" },
    { name = "invalid_immich", address = "http://'''+loopback+':'+str(http.server_port)+'''/", module = "immich_public_ping" },
    { name = "vault_open", address = "http://'''+loopback+':'+str(http.server_port)+'''/open", module = "bitwarden_public_config" },
    { name = "vault_missing", address = "http://'''+loopback+':'+str(http.server_port)+'''/missing", module = "bitwarden_public_config" },
    { name = "vault_redirect", address = "http://'''+loopback+':'+str(http.server_port)+'''/redirect", module = "bitwarden_public_config" },
    { name = "vault_healthy", address = "http://'''+loopback+':'+str(http.server_port)+'''/healthy", module = "bitwarden_public_config" },
  ]
}
prometheus.scrape "test" {
  targets = prometheus.exporter.blackbox.test.targets
  scrape_interval = "15s"
  forward_to = [prometheus.remote_write.test.receiver]
}
prometheus.remote_write "test" {
  endpoint {
    url = "http://'''+loopback+':'+str(port)+'''/api/v1/write"
  }
}
'''
    (root/'config.alloy').write_text(config)
    process=subprocess.Popen([str(vm),'-storageDataPath='+str(root/'data'),'-httpListenAddr='+loopback+':'+str(port),'-search.latencyOffset=0s','-memory.allowedBytes=67108864'],stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
    try:
        for _ in range(100):
            try:
                urllib.request.urlopen('http://'+loopback+':'+str(port)+'/health',timeout=1).read(); break
            except OSError: time.sleep(.1)
        else: raise RuntimeError('test database did not start')
        subprocess.run(['docker','run','-d','--network','host','--memory','160m','--cpus','0.5','--name',name,'-v',str(root)+':/config:ro','grafana/alloy:v1.22.0','run','--server.http.listen-addr='+loopback+':'+str(alloy_port),'/config/config.alloy'],check=True,stdout=subprocess.DEVNULL)
        started=True
        expected={'bitwarden_public':'1','immich_public':'1','emby_public':'1','vps_derp_public':'1','invalid_immich':'0'}
        expected['vault_healthy']='1'
        expected['vault_redirect']='0'
        expected['vault_missing']='0'
        expected['vault_open']='0'
        actual={}
        for _ in range(60):
            state=subprocess.run(['docker','inspect','-f','{{.State.Running}}',name],capture_output=True,text=True)
            if state.returncode or state.stdout.strip()!='true':
                subprocess.run(['docker','logs','--tail','20',name],check=False)
                raise RuntimeError('candidate Alloy exited')
            try:
                urllib.request.urlopen('http://'+loopback+':'+str(port)+'/internal/force_flush',timeout=2).read()
                result=json.load(urllib.request.urlopen('http://'+loopback+':'+str(port)+'/api/v1/query?query=probe_success',timeout=2))['data']['result']
                actual={x['metric'].get('job','').rsplit('/',1)[-1]:x['value'][1] for x in result}
                if all(actual.get(k)==v for k,v in expected.items()):
                    print('BLACKBOX_PUBLIC_AND_BAD_BODY=passed'); break
            except (OSError,ValueError,KeyError): pass
            time.sleep(1)
        else: raise RuntimeError('candidate probes did not reach expected states: '+str(actual))
    finally:
        if started: subprocess.run(['docker','rm','-f',name],stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
        process.terminate(); process.wait(timeout=10)
        http.shutdown(); http.server_close(); thread.join(timeout=5)
"""


def main():
    result = subprocess.run(['orb', '-m', 'nyannyan', '-u', 'root', 'python3', '-c', REMOTE],
                            input=MODULES.read_text(), text=True)
    return result.returncode


if __name__ == '__main__':
    sys.exit(main())
