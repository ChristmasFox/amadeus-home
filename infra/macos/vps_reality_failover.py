"""Health-based selection for M204's private Mihomo group. No SSH or remote reconfiguration."""
import http.client
import json
import os
from pathlib import Path
import socket
import subprocess
import tempfile
from datetime import datetime, timezone
from urllib.parse import quote, urlencode

GROUP = 'Reality 自动切换'
LABELS = ('主用', '备用一', '备用二', 'TLS/WebSocket')
URL = 'https://www.gstatic.com/generate_204'
TLS_ROUTE_ID = 3
RECOVERY_ROUNDS = 3
MIN_INTERVAL = 240
MAX_INTERVAL = 540
SOCKET = Path('/var/run/clash-verge-service/users') / str(os.getuid()) / 'verge-mihomo.sock'
OUTBOX = r"""
import json, sys
from pathlib import Path
sys.path.insert(0,'/var/lib/casaos/apps/network-observatory/alert-bridge')
from alert_bridge import deliver_to_dir, compute_idempotency_key
directory=Path('/DATA/AppData/openclaw/notifications')
if not directory.is_dir() or directory.is_symlink(): raise SystemExit(1)
for item in json.load(sys.stdin):
    if item.get('source')!='vps-reality-failover' or not item['eventKey'].startswith('vps-reality-failover:'):
        raise SystemExit(2)
    item['idempotencyKey']=compute_idempotency_key(item['eventKey'])
    deliver_to_dir(item,str(directory))
"""


def send(events):
    subprocess.run(['orb', '-m', 'nyannyan', '-u', 'root', 'setpriv', '--reuid', '1000',
                    '--regid', '1000', '--clear-groups', 'python3', '-B', '-c', OUTBOX],
                   input=json.dumps(events), text=True, check=True, timeout=15, capture_output=True)


def event(now, code, title, summary, success):
    key = f'vps-reality-failover:{int(now)}:{code}'
    return {
        'version': 1, 'type': 'owner_notification', 'source': 'vps-reality-failover',
        'eventType': 'vps-reality-failover', 'eventKey': key,
        'headline': 'VPS Reality · ' + title, 'summary': summary, 'facts': [],
        'theme': 'worldline_convergence' if success else 'worldline_divergence',
        'severity': 'success' if success else 'warning',
        'significance': 'notable' if success else 'major',
        'occurredAt': datetime.fromtimestamp(now, timezone.utc).isoformat(),
    }


class Connection(http.client.HTTPConnection):
    def connect(self):
        if not SOCKET.is_socket() or SOCKET.is_symlink():
            raise OSError('local controller unavailable')
        self.sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        self.sock.settimeout(self.timeout)
        self.sock.connect(os.fspath(SOCKET))


class Controller:
    def __init__(self, config, primary):
        tls = primary.removesuffix('-Reality') + '-TLS'
        self.layouts = (
            (primary, primary + '-β', tls),
            (primary, primary + '-β'),
            (primary, primary + '-Backup'),
            (primary, primary + '-B1', primary + '-B2', tls),
        )
        self.nodes = None
        ruby = 'v=YAML.load_file(ARGV[0]); print JSON.generate(v.fetch("secret"))'
        self.secret = json.loads(subprocess.check_output(
            ['/usr/bin/ruby', '-ryaml', '-rjson', '-e', ruby, str(config)],
            timeout=8, stderr=subprocess.DEVNULL))
        if not isinstance(self.secret, str) or not self.secret:
            raise ValueError('invalid local controller')

    def request(self, name, *, target=None, delay=False):
        path = '/proxies/' + quote(name, safe='')
        if delay:
            path += '/delay?' + urlencode({'url': URL, 'timeout': 8000, 'expected': '204'})
        client = Connection('localhost', timeout=11 if delay else 4)
        headers = {'Authorization': 'Bearer ' + self.secret, 'Content-Type': 'application/json'}
        try:
            if target is None:
                client.request('GET', path, headers=headers)
            else:
                client.request('PUT', path, json.dumps({'name': self.nodes[target]}), headers)
            response = client.getresponse()
            raw = response.read(128 * 1024)
            if delay and response.status in (503, 504):
                return {}
            if response.status not in (200, 204):
                raise RuntimeError('controller rejected request')
            return json.loads(raw) if raw else {}
        finally:
            client.close()

    def selected(self):
        data = self.request(GROUP)
        members = tuple(data.get('all', ()))
        if self.nodes is None and members in self.layouts:
            self.nodes = members
        if data.get('type') != 'Selector' or members != self.nodes:
            raise ValueError('unexpected managed group')
        return self.nodes.index(data['now'])

    def check(self, slot):
        name = GROUP if slot is None else self.nodes[slot]
        return self.request(name, delay=True).get('delay', 0) > 0

    def select(self, expected, slot):
        if self.selected() != expected:
            raise RuntimeError('selection changed concurrently')
        self.request(GROUP, target=slot)
        if self.selected() != slot:
            raise RuntimeError('selection did not persist')


def health_streak(state, slot, healthy, now):
    # Never count a manual repeat, late run or clock jump as another healthy interval.
    wins = state.setdefault('wins', {})
    count, last = wins.get(str(slot), [0, 0])
    if not healthy:
        count, last = 0, now
    elif not count or now < last or now - last > MAX_INTERVAL:
        count, last = 1, now
    elif now - last >= MIN_INTERVAL:
        count, last = min(RECOVERY_ROUNDS, count + 1), now
    wins[str(slot)] = [count, last]
    return count


def route_id(nodes, index):
    return TLS_ROUTE_ID if nodes[index].endswith('-TLS') else index


def decide(state, api, primary, now):
    """Return selected slot, failure code (if any) and the notification for this round."""
    current = api.selected()
    labels = [LABELS[route_id(api.nodes, i)] for i in range(len(api.nodes))]
    ok, retries = primary
    state['selected'] = current
    primary_wins = health_streak(state, 0, ok and not retries, now)
    active_ok = ok if current == 0 else any(api.check(current) for _ in range(3))
    if active_ok and current == 0:
        return current, '', None

    skipped = []
    for candidate in range(len(api.nodes)):
        if candidate == current:
            if active_ok:
                break
            continue
        if candidate == 0 and primary_wins < RECOVERY_ROUNDS:
            continue
        available = api.check(candidate)
        if candidate > 0 and candidate < current:
            count = health_streak(state, candidate, available, now)
            if active_ok and count < RECOVERY_ROUNDS:
                continue
        if not available:
            skipped.append(labels[candidate])
            continue

        try:
            api.select(current, candidate)
            if not api.check(None) or api.selected() != candidate:
                raise RuntimeError('post-switch request failed')
        except (OSError, RuntimeError, ValueError, KeyError, http.client.HTTPException):
            # Never override an unrelated concurrent choice, even when the PUT timed out.
            actual = api.selected()
            if actual == candidate:
                api.select(candidate, current)
            if api.selected() != current:
                raise RuntimeError('unable to restore previous choice')
            skipped.append(labels[candidate])
            continue

        state['selected'] = candidate
        # A change between two standbys does not break consecutive primary samples.
        state['wins'] = {'0': state['wins']['0']} if candidate else {}
        code = f'switch-{current}-{candidate}'
        cause = (f'{labels[candidate]}连续 {RECOVERY_ROUNDS} 轮正常。' if active_ok else
                 f'{labels[current]}连续 3 次拨测失败。')
        detail = f'{"、".join(skipped)}未通过验证。' if skipped else ''
        title = '已切回主用' if candidate == 0 else '切换备用成功'
        message = (f'{cause}{detail}M204 自动组已从{labels[current]}切至{labels[candidate]}，'
                   '切换后 HTTPS 拨测通过。')
        if route_id(api.nodes, candidate) == TLS_ROUTE_ID:
            message += '当前仅支持 TCP。'
        return candidate, '', event(now, code, title, message, True)

    if not active_ok or skipped:
        reason = (f'{labels[current]}连续 3 次拨测失败。' if not active_ok else '恢复验证未通过。')
        code = f'failed-{current}'
        title = '切换备用失败' if not active_ok else '回切失败'
        return current, code, event(now, code, title,
            f'{reason}没有其他线路通过切换验证，M204 保留{labels[current]}，下轮重试。', False)
    return current, '', None


def save(path, state):
    fd, tmp = tempfile.mkstemp(prefix='.reality-', dir=path.parent)
    try:
        with os.fdopen(fd, 'w') as handle:
            json.dump(state, handle, ensure_ascii=False)
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(tmp, path)
    finally:
        Path(tmp).unlink(missing_ok=True)


def run(path, controller, primary, now, *, deliver=send, published=True):
    """Called once under the existing probe lock. Do not persist credentials or raw errors."""
    state = json.loads(path.read_text()) if path.exists() else {}
    pending = state.setdefault('pending', [])
    # Normally Grafana owns the original three-failure alert. Queue it locally if export failed.
    if not primary[0] and not published and not state.get('primary_failed'):
        pending.append(event(now, 'primary', '主用拨测失败',
                             'M204 经主用节点发起的 HTTPS 拨测连续 3 次失败，监控指标暂未上报。', False))
    state['primary_failed'] = not primary[0]
    try:
        api = controller()
        index, issue, note = decide(state, api, primary, now)
        slot = route_id(api.nodes, index)
    except (OSError, RuntimeError, ValueError, KeyError, TypeError, http.client.HTTPException,
            subprocess.SubprocessError):
        state['wins'] = {}
        slot, issue = -1, 'controller'
        note = event(now, issue, '切换状态无法确认',
                     'M204 未能读取或确认主备选择，请检查本机 Clash 和订阅。下轮重试。', False)
    if note and (not issue or issue != state.get('issue')):
        pending.append(note)
    elif not note and state.get('issue'):
        pending.append(event(now, 'healthy', '主备检查恢复', f'M204 当前使用{LABELS[slot]}，本轮检查通过。', True))
    state['issue'] = issue
    save(path, state)
    if pending:
        try:
            deliver(pending)
        except (OSError, RuntimeError, subprocess.SubprocessError):
            pass  # A later round retries the same keys. The owner outbox is idempotent.
        else:
            pending.clear()
            save(path, state)
    print(f'REALITY_ROUTE={slot} ISSUE={issue or "none"} NOTIFY_PENDING={len(pending)}', flush=True)
    return [
        f'm204_vps_reality_active_slot{{job="vps-reality"}} {slot}',
        f'm204_vps_reality_switch_error{{job="vps-reality"}} {int(bool(issue))}',
        f'm204_vps_reality_notice_pending{{job="vps-reality"}} {len(pending)}',
    ]
