#!/usr/bin/env python3
"""Test the configured Reality node without changing the active proxy selection."""
import argparse
from concurrent.futures import ThreadPoolExecutor, as_completed
import fcntl
import http.client
import json
import os
from pathlib import Path
import socket
import ssl
import subprocess
import tempfile
import time
import urllib.parse

CONFIG = Path.home() / 'Library/Application Support/io.github.clash-verge-rev.clash-verge-rev/clash-verge.yaml'
PROFILES = CONFIG.with_name('profiles.yaml')
CLIENT = '/Applications/Clash Verge.app/Contents/MacOS/verge-mihomo'
NODE = 'Amadeus-M204-Net-Core-Reality'
STATE = Path.home() / '.local/state/amadeus/vps-reality-probe'
FAILOVER = Path(__file__).with_name('reality-failover.enabled')
MAX_PROBE_ATTEMPTS = 3
REMOTE_PUSH = r'''
import socket, subprocess, sys, urllib.request
ip=subprocess.check_output(['docker','inspect','-f','{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}','amadeus-network-observatory-victoriametrics-1'],text=True).strip()
request=urllib.request.Request('http://'+ip+':8428/api/v1/import/prometheus',data=sys.stdin.buffer.read(),method='POST')
with urllib.request.build_opener(urllib.request.ProxyHandler({})).open(request,timeout=5) as response:
    if response.status not in (200,204): raise SystemExit('metric import failed')
'''


def load_node():
    ruby = ('x=YAML.load_file(ARGV[0]); p=x.fetch("proxies").find {|v| v["name"] == ARGV[1]}; '
            'abort unless p; print JSON.generate(p)')
    node = json.loads(subprocess.check_output(['/usr/bin/ruby', '-ryaml', '-rjson', '-e', ruby,
                                               str(CONFIG), NODE], stderr=subprocess.DEVNULL, timeout=10))
    if not isinstance(node, dict) or node.get('type') != 'vless' or not isinstance(node.get('reality-opts'), dict):
        raise ValueError('configured Reality node unavailable')
    return node


def probe(node):
    loopback = socket.gethostbyname('localhost')
    with socket.socket() as listener:
        listener.bind((loopback, 0))
        port = listener.getsockname()[1]
    config = {
        'mixed-port': port, 'bind-address': loopback, 'allow-lan': False, 'mode': 'rule',
        'log-level': 'silent', 'ipv6': False, 'proxies': [node],
        'proxy-groups': [{'name': 'probe', 'type': 'select', 'proxies': [node['name']]}],
        'rules': ['MATCH,probe'],
    }
    with tempfile.TemporaryDirectory(prefix='vps-reality-probe-') as directory:
        os.chmod(directory, 0o700)
        config_file = Path(directory) / 'config.json'
        fd = os.open(config_file, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        with os.fdopen(fd, 'w') as handle:
            json.dump(config, handle)
        process = subprocess.Popen([CLIENT, '-d', directory, '-f', str(config_file)],
                                   stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        try:
            deadline = time.monotonic() + 10
            while time.monotonic() < deadline:
                if process.poll() is not None:
                    raise RuntimeError('isolated client exited')
                try:
                    with socket.create_connection((loopback, port), timeout=0.2):
                        break
                except OSError:
                    time.sleep(0.1)
            else:
                raise TimeoutError('isolated client did not start')
            connection = http.client.HTTPSConnection(loopback, port, timeout=15, context=ssl.create_default_context())
            try:
                connection.set_tunnel('www.gstatic.com', 443)
                connection.request('GET', '/generate_204')
                response = connection.getresponse()
                response.read()
                return response.status == 204
            finally:
                connection.close()
        finally:
            process.terminate()
            try:
                process.wait(timeout=5)
            except subprocess.TimeoutExpired:
                process.kill()
                process.wait()


def probe_subscription():
    ruby = 'x=YAML.load_file(ARGV[0]); print JSON.generate((x["items"]||[]).map {|v| v["url"]}.compact)'
    urls = json.loads(subprocess.check_output(['/usr/bin/ruby', '-ryaml', '-rjson', '-e', ruby,
                                               str(PROFILES)], stderr=subprocess.DEVNULL, timeout=10))
    matches = []
    for url in urls:
        if not isinstance(url, str):
            continue
        parsed = urllib.parse.urlsplit(url)
        if (parsed.scheme == 'https' and parsed.hostname == 'sub.nyannyan.top'
                and parsed.port in (None, 443) and not parsed.username and not parsed.password and not parsed.fragment):
            matches.append(parsed)
    if len(matches) != 1:
        raise ValueError('private subscription is unavailable or ambiguous')
    parsed = matches[0]
    target = parsed.path or '/'
    if parsed.query:
        target += '?' + parsed.query
    connection = http.client.HTTPSConnection(parsed.hostname, 443, timeout=15, context=ssl.create_default_context())
    try:
        connection.request('GET', target, headers={'User-Agent': 'clash.meta'})
        response = connection.getresponse()
        body = response.read(1_048_577)
        return response.status == 200 and len(body) <= 1_048_576 and b'proxies:' in body and b'vless' in body
    finally:
        connection.close()


def run_probe(check):
    for attempt in range(1, MAX_PROBE_ATTEMPTS + 1):
        try:
            if check():
                return True, attempt - 1
        except (OSError, ValueError, KeyError, RuntimeError, subprocess.SubprocessError, http.client.HTTPException):
            pass
    return False, MAX_PROBE_ATTEMPTS


def probe_metrics(name, success, failures):
    return [
        f'm204_vps_{name}_probe_success{{job="vps-reality"}} {int(success)}',
        f'm204_vps_probe_failed_attempts{{job="vps-reality",probe="{name}"}} {failures}',
    ]


def push(lines):
    body = '\n'.join(lines) + '\n'
    subprocess.run(['orb', '-m', 'nyannyan', '-u', 'root', 'python3', '-c', REMOTE_PUSH],
                   input=body, text=True, check=True, timeout=20, stdout=subprocess.DEVNULL)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--push', action='store_true', help='publish the result to the local observatory')
    parser.add_argument('--apply', action='store_true', help='allow metric publication')
    args = parser.parse_args()
    if args.push and not args.apply:
        parser.error('--push requires --apply')
    STATE.mkdir(mode=0o700, parents=True, exist_ok=True)
    with (STATE / 'probe.lock').open('a') as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            print('REALITY_PROBE=already_running')
            return 1
        all_checks_ok = True
        export_failed = False
        primary_published = False
        with ThreadPoolExecutor(max_workers=2) as workers:
            pending = {
                workers.submit(run_probe, lambda: probe(load_node())): 'reality',
                workers.submit(run_probe, probe_subscription): 'subscription',
            }
            for completed, future in enumerate(as_completed(pending), start=1):
                name = pending[future]
                success, failures = future.result()
                if name == 'reality':
                    primary = (success, failures)
                all_checks_ok = all_checks_ok and success
                print(f'{name.upper()}_PROBE=' + ('passed' if success else 'failed'), flush=True)
                if args.push:
                    lines = probe_metrics(name, success, failures)
                    if completed == len(pending) and not export_failed:
                        lines.append(f'm204_vps_reality_probe_timestamp_seconds{{job="vps-reality"}} {int(time.time())}')
                    try:
                        push(lines)
                        if name == 'reality':
                            primary_published = True
                    except (OSError, subprocess.SubprocessError):
                        print('REALITY_PROBE_METRIC=unavailable', flush=True)
                        export_failed = True
        if args.apply and args.push and FAILOVER.is_file():
            # Publish the independent primary result first, even when a backup works.
            from vps_reality_failover import Controller, run
            lines = run(STATE / 'failover.json', lambda: Controller(CONFIG, NODE), primary,
                        int(time.time()), published=primary_published)
            try:
                push(lines)
            except (OSError, subprocess.SubprocessError):
                print('REALITY_ROUTE_METRIC=unavailable', flush=True)
                export_failed = True
        return 0 if all_checks_ok and not export_failed else 1


if __name__ == '__main__':
    raise SystemExit(main())
