"""Render a three-route Reality deployment using only the current listener's credentials.

The operator supplies all hostnames at deployment time. Pure transformations
keep private data on the gateway and reject unexpected layouts before writes.
"""
import copy
import ipaddress
import json
import re

PRIMARY = 'vless-reality-443-in'
MANAGED = 'Reality 自动切换'
PROBE_URL = 'https://www.gstatic.com/generate_204'
FORMATS = ('clash.yaml', 'qx.conf', 'server.snippet', 'shadowrocket.txt')


def require(ok, reason):
    if not ok:
        raise ValueError(reason)


def validate_hosts(hosts):
    require(len(hosts) == len(set(hosts)) == 3, 'expected three distinct targets')
    for host in hosts:
        require(len(host) <= 253 and re.fullmatch(
            r'(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}', host),
            'invalid DNS hostname')


def listeners(xray, haproxy, hosts):
    validate_hosts(hosts)
    obj = json.loads(xray)
    incoming = obj['inbounds']
    primary = [x for x in incoming if x.get('tag') == PRIMARY]
    require(len(primary) == 1 and xray.count(PRIMARY) == 1, 'unexpected primary routing')
    base = primary[0]
    stream = base['streamSettings']
    r = stream['realitySettings']
    require(base['protocol'] == 'vless' and ipaddress.ip_address(base['listen']).is_loopback
            and stream['security'] == 'reality' and stream['sockopt']['acceptProxyProtocol']
            and r['serverNames'] == [hosts[0]] and r['target'] == hosts[0] + ':443'
            and 'dest' not in r, 'unexpected Reality configuration')
    clients = base['settings']['clients']
    require(bool(clients) and len({x['email'] for x in clients}) == len({x['id'] for x in clients})
            == len(clients), 'ambiguous usage identities')
    address = base['listen']
    port = base['port']
    rule = 'use_backend xray_reality if { req.ssl_sni -i ' + hosts[0] + ' }'
    server = f'server xray {address}:{port} send-proxy-v2'
    require(haproxy.count(rule) == haproxy.count(hosts[0]) == 1, 'unexpected HAProxy route')
    backend = re.search(r'(?m)^backend xray_reality[ \t]*\n((?:[ \t]+[^\n]*\n|\n)*)', haproxy + '\n')
    require(backend and backend[1].strip() == server, 'unexpected HAProxy backend')
    extra_rules, backends = [], []
    for index, host in enumerate(hosts[1:], 1):
        tag = PRIMARY + f'-b{index}'
        target = f'xray_reality_b{index}'
        require(host not in haproxy and target not in haproxy and host not in xray
                and tag not in xray and all(x.get('port') != port + index for x in incoming)
                and port + index <= 65535, 'backup route collision')
        backup = copy.deepcopy(base)
        backup.update(tag=tag, port=port + index)
        backup['streamSettings']['realitySettings'].update(target=host + ':443', serverNames=[host])
        incoming.append(backup)
        extra_rules.append(rule.replace('xray_reality', target).replace(hosts[0], host))
        backends.append(f'backend {target}\n    server xray {address}:{port + index} send-proxy-v2')
    updated = haproxy.replace(rule, '\n    '.join([rule, *extra_rules]))
    return json.dumps(obj, ensure_ascii=False, indent=2) + '\n', updated.rstrip() + '\n\n' + '\n\n'.join(backends) + '\n'


def group(name, members, kind):
    lines = ['- name: ' + name, '  type: ' + kind]
    if kind == 'fallback':
        lines += ['  url: ' + PROBE_URL, '  expected-status: "204"', '  interval: 300',
                  '  timeout: 8000', '  lazy: true']
    lines += ['  proxies:', *['  - ' + json.dumps(n, ensure_ascii=False) for n in members]]
    return '\n'.join(lines) + '\n'


def clash(text, hosts, managed_node):
    # Preserve the full original node and all policy outside the one regional group.
    pattern = r'(?m)^  - name: ("[^"\n]+")\s*$'
    nodes = list(re.finditer(pattern, text))
    require(text.startswith('proxies:\n') and len(nodes) == 2, 'unexpected node count')
    primary, tls = (json.loads(n[1]) for n in nodes)
    require(primary.endswith('-Reality') and tls == primary[:-8] + '-TLS', 'unexpected pair')
    src = text[nodes[0].start():nodes[1].start()]
    require(src.count(hosts[0]) == 1 and '    servername:' in src and '    reality-opts:' in src,
            'missing primary settings')
    backups = [primary + '-B1', primary + '-B2']
    copies = ''.join(src.replace(primary, name, 1).replace(hosts[0], host)
                     for name, host in zip(backups, hosts[1:]))
    text = text[:nodes[1].start()] + copies + text[nodes[1].start():]
    members = [primary, *backups, tls]
    if '\nproxy-groups:' not in text:
        require(primary != managed_node and '\nrules:' not in text, 'missing managed policy')
        return (text.rstrip() + '\nmode: rule\nproxy-groups:\n'
                + group('代理', [MANAGED, *members, 'DIRECT'], 'select')
                + group(MANAGED, members, 'fallback') + 'rules:\n- MATCH,代理\n')

    return replace_region(text, members, primary == managed_node)


def replace_region(text, members, managed):
    start = text.index('\nproxy-groups:\n') + len('\nproxy-groups:\n')
    end = text.index('\nrule-providers:', start) + 1
    policy = text[start:end]
    blocks = re.split(r'(?m)(?=^- )', policy)
    matches = [s for s in blocks if re.search(r'(?m)^(?:- |  )name: US美国\s*$', s)]
    require(len(matches) == 1 and '  type: url-test\n' in matches[0]
            and all(matches[0].count(n) == 1 for n in (members[0], members[-1])), 'unexpected regional group')
    if managed:
        # Keep manual choices outside the group controlled by the probe.
        replacement = group('US美国', [MANAGED, *members], 'select') + group(MANAGED, members, 'select')
    else:
        replacement = group('US美国', members, 'fallback')
    icon = re.search(r'(?m)^  icon: .+$', matches[0])
    if icon:
        replacement = replacement.replace('  proxies:', icon[0] + '\n  proxies:', 1)
    return text[:start] + policy.replace(matches[0], replacement) + text[end:]


def subscription(filename, text, hosts, managed_node):
    validate_hosts(hosts)
    require(filename in FORMATS and text.count(hosts[0]) == 1 and MANAGED not in text
            and not any(h in text for h in hosts[1:]) and '-Reality-B' not in text,
            'unrecognized or already updated subscription')
    if filename == 'clash.yaml':
        return clash(text, hosts, managed_node)
    lines = text.splitlines()
    key = 'sni=' if filename == 'shadowrocket.txt' else 'obfs-host='
    require(len(lines) == 2 and lines[0].endswith('-Reality') and lines[1].endswith('-TLS')
            and key + hosts[0] in lines[0], 'unexpected node subscription')
    standbys = [lines[0].replace(hosts[0], host) + f'-B{i}' for i, host in enumerate(hosts[1:], 1)]
    return '\n'.join([lines[0], *standbys, lines[1]]) + '\n'


def local_runtime(text, hosts, primary):
    """Retain all settings added by Verge, including the TUN and local-only rules."""
    validate_hosts(hosts)
    start = '\n- name: ' + primary + '\n'
    tls = primary.removesuffix('-Reality') + '-TLS'
    finish = '\n- name: ' + tls + '\n'
    require(text.count(start) == text.count(finish) == 1 and text.count(hosts[0]) == 1
            and MANAGED not in text and primary + '-B' not in text, 'unexpected Verge profile')
    offset = text.index(start)
    end = text.index(finish, offset)
    node = text[offset:end]
    require(hosts[0] in node and '\n  reality-opts:' in node and node.count('\n- ') == 1,
            'unexpected Verge node')
    backups = [primary + '-B1', primary + '-B2']
    copies = ''.join(node.replace(primary, name, 1).replace(hosts[0], host)
                     for name, host in zip(backups, hosts[1:]))
    return replace_region(text[:end] + copies + text[end:], [primary, *backups, tls], True)
