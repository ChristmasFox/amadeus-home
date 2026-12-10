#!/usr/bin/env python3
"""Read-only preflight for a proposed single-file VPS observability change."""

import argparse
import hashlib
import json
from pathlib import Path
import re
import shlex
import subprocess
import sys

ROOT = Path(__file__).resolve().parents[1]
SOURCE = 'infra/vps/subscription/accounting_service.py'
SHA256 = re.compile(r'^[0-9a-f]{64}$')

REMOTE = r'''
import hashlib, json, os, subprocess, sys
from pathlib import Path
files = {
    'service': '/usr/local/libexec/amadeus-gateway-accounting/accounting_service.py',
    'store': '/usr/local/libexec/amadeus-gateway-accounting/accounting_store.py',
    'unit': '/etc/systemd/system/amadeus-gateway-accounting.service',
}
hashes = {}
for name, filename in files.items():
    path = Path(filename)
    if path.is_symlink() or not path.is_file():
        raise SystemExit('unsafe or missing '+name+' path')
    hashes[name] = hashlib.sha256(path.read_bytes()).hexdigest()
unit = 'amadeus-gateway-accounting.service'
def show(property_name):
    return subprocess.check_output(['/usr/bin/systemctl','show',unit,'-p',property_name,'--value'], text=True).strip()
pid = show('MainPID')
if not pid.isdigit() or int(pid) <= 1 or show('ActiveState') != 'active':
    raise SystemExit('accounting service is not active')
if show('FragmentPath') != files['unit'] or show('User') != 'amadeus-accounting':
    raise SystemExit('unexpected service identity')
services = ['caddy.service','xray.service','frps.service','haproxy.service','amadeus-gateway-subscription.service']
result = subprocess.run(['/usr/bin/nsenter','-t',pid,'-m','--','/usr/sbin/runuser','-u','amadeus-accounting','--','/usr/bin/systemctl','is-active',*services],capture_output=True,text=True,timeout=8)
states = result.stdout.splitlines()
known = {'active','inactive','failed','activating','deactivating','reloading','maintenance','unknown'}
if result.returncode not in (0,3,4) or len(states) != len(services) or any(state not in known for state in states):
    raise SystemExit('systemd status query in service mount namespace failed')
print(json.dumps({'hashes':hashes,'service_active':True,'systemd_query_readable':True}))
'''


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--expected-store-sha256', required=True, help='expected live storage-module digest')
    parser.add_argument('--expected-unit-sha256', required=True, help='expected live systemd-unit digest')
    parser.add_argument('--base-commit', required=True, help='full commit ID of the expected live service baseline')
    args = parser.parse_args()
    if not SHA256.fullmatch(args.expected_store_sha256) or not SHA256.fullmatch(args.expected_unit_sha256):
        parser.error('expected digests must be lowercase SHA-256 values')
    if not re.fullmatch(r'[0-9a-f]{40}', args.base_commit):
        parser.error('base commit must be a full lowercase Git commit ID')
    baseline = subprocess.check_output(['git', '-C', str(ROOT), 'show', args.base_commit + ':' + SOURCE])
    candidate = (ROOT / SOURCE).read_bytes()
    remote = subprocess.run(
        ['ssh', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=8', 'amadeus-gateway',
         'python3 -c ' + shlex.quote(REMOTE)],
        capture_output=True, text=True, timeout=25,
    )
    if remote.returncode:
        print('Read-only VPS preflight failed:', remote.stderr.strip(), file=sys.stderr)
        return 1
    try:
        result = json.loads(remote.stdout)
        hashes = result['hashes']
        matches = {
            'live_service_matches_checkout_base': hashes['service'] == hashlib.sha256(baseline).hexdigest(),
            'live_store_matches_expected_digest': hashes['store'] == args.expected_store_sha256,
            'live_unit_matches_expected_digest': hashes['unit'] == args.expected_unit_sha256,
            'service_active': result['service_active'] is True,
            'systemd_query_readable': result['systemd_query_readable'] is True,
        }
    except (ValueError, KeyError, TypeError) as exc:
        print('Invalid preflight response:', exc, file=sys.stderr)
        return 1
    print(json.dumps({'mode': 'read-only', 'base_commit': args.base_commit, 'candidate_sha256': hashlib.sha256(candidate).hexdigest(), 'checks': matches}, indent=2))
    return 0 if all(matches.values()) else 1


if __name__ == '__main__':
    sys.exit(main())
