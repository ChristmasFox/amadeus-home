import json
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from reality_failover import FORMATS, MANAGED, PRIMARY, listeners, local_runtime, subscription
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'subscription'))
from amadeus_gateway_subscription import render_clash_delivery

HOSTS = ['a.example.test', 'b.example.test', 'c.example.test']
NODE = 'test-Reality'
NODE_LIST = """proxies:
  - name: "test-Reality"
    type: vless
    uuid: dummy
    servername: a.example.test
    reality-opts:
      public-key: dummy
  - name: "test-TLS"
    type: vless
    uuid: dummy
    network: ws
"""
POLICY = """proxy-groups:
- name: 默认节点
  type: select
  proxies:
  - US美国
- interval: 300
  name: US美国
  type: url-test
  tolerance: 50
  proxies:
  - "test-Reality"
  - "test-TLS"
rule-providers:
  unchanged: {}
rules:
- MATCH,默认节点
"""


class GatewayTest(unittest.TestCase):
    def setUp(self):
        import socket
        loopback = socket.gethostbyname('localhost')
        self.base = {'tag': PRIMARY, 'listen': loopback, 'port': 24443, 'protocol': 'vless',
                     'settings': {'clients': [{'id': str(i), 'email': f'user{i}'} for i in range(7)]},
                     'streamSettings': {'security': 'reality', 'sockopt': {'acceptProxyProtocol': True},
                                        'realitySettings': {'target': HOSTS[0]+':443', 'serverNames': HOSTS[:1]}}}
        self.cfg = {'inbounds': [self.base, {'tag': 'tls', 'port': 10000}]}
        self.ha = ('frontend tcp\n    use_backend xray_reality if { req.ssl_sni -i a.example.test }\n'
                   '    default_backend web\nbackend xray_reality\n'
                   f'    server xray {loopback}:24443 send-proxy-v2\nbackend web\n    mode tcp\n')

    def test_routes_keep_identities_loopback_and_default(self):
        out, ha = listeners(json.dumps(self.cfg), self.ha, HOSTS)
        entries = json.loads(out)['inbounds']
        self.assertEqual(entries[:2], self.cfg['inbounds'])
        self.assertEqual(ha.count('send-proxy-v2'), 3)
        self.assertEqual(ha.count('default_backend web'), 1)
        for i, entry in enumerate(entries[2:], 1):
            self.assertEqual(entry['listen'],self.base['listen'])
            self.assertEqual(entry['settings'],self.base['settings'])
            self.assertEqual(entry['port'],24443+i)
            self.assertEqual(entry['streamSettings']['realitySettings']['serverNames'],[HOSTS[i]])
            self.assertIn(f'req.ssl_sni -i {HOSTS[i]}', ha)
        with self.assertRaises(ValueError):
            listeners(out,ha,HOSTS)

    def test_invalid_and_unsafe_routes(self):
        for targets in [HOSTS[:2], HOSTS[:2]+HOSTS[:1], HOSTS[:2]+['bad\\nname'],
                        HOSTS[:2]+['invalid /path']]:
            with self.assertRaises(ValueError):
                listeners(json.dumps(self.cfg),self.ha,targets)
        with self.assertRaises(ValueError):
            listeners(json.dumps(self.cfg),self.ha.replace('send-proxy-v2',''),HOSTS)
        self.cfg['inbounds'][1]['port'] = 24444
        with self.assertRaises(ValueError):
            listeners(json.dumps(self.cfg),self.ha,HOSTS)

    def test_subscription_shapes(self):
        for managed in (NODE,'someone-else'):
            text = subscription('clash.yaml', NODE_LIST+POLICY, HOSTS, managed)
            self.assertIn('  unchanged: {}',text)
            self.assertEqual(text.count('uuid: dummy'),4)
            self.assertEqual(text.count('type: fallback'), int(managed!=NODE))
            self.assertEqual(text.count('  type: select'), 3 if managed==NODE else 1)
            self.assertIn('MATCH,默认节点',text)
            self.assertIn('test-Reality-B2',render_clash_delivery(text.encode()).decode())
        simple = subscription('clash.yaml', NODE_LIST, HOSTS, 'someone-else')
        delivered = render_clash_delivery(simple.encode()).decode()
        self.assertIn('  type: fallback',delivered)
        self.assertIn('- MATCH,代理',delivered)
        self.assertEqual(delivered.count('rules:\n'),1)
        self.assertIn('expected-status: "204"',delivered)
        with self.assertRaises(ValueError):
            subscription('clash.yaml',simple,HOSTS,NODE)

    def test_other_clients_preserve_urls_and_tls(self):
        for key in FORMATS[1:]:
            option = 'sni=' if key == 'shadowrocket.txt' else 'obfs-host='
            base = 'vless='+option+HOSTS[0]+', tag='+NODE
            tls = 'vless=unmodified-TLS'
            old = base+'\n'+tls+'\n'
            updated = subscription(key,old,HOSTS,NODE).splitlines()
            self.assertEqual(updated[0],base)
            self.assertEqual(updated[-1],tls)
            self.assertEqual(len(updated),4)
            self.assertIn(HOSTS[2],updated[2])

    def test_compiled_config(self):
        compiled = NODE_LIST.replace('\n  ','\n').replace('"','') + POLICY
        changed = local_runtime(compiled,HOSTS,NODE)
        self.assertEqual(changed.count('uuid: dummy'),4)
        self.assertIn('name: '+MANAGED,changed)
        self.assertEqual(changed.split('rule-providers:')[1],compiled.split('rule-providers:')[1])


if __name__ == '__main__':
    unittest.main()
