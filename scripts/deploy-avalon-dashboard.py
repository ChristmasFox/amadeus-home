#!/usr/bin/env python3
"""Preview or install the Avalon collector and Grafana dashboard."""
import argparse
import base64
import hashlib
import json
import os
from pathlib import Path
import plistlib
import shutil
import subprocess
import tempfile
import time
import urllib.request

ROOT = Path(__file__).resolve().parents[1]
SOURCE = ROOT / 'infra/macos/machostagent.py'
DASHBOARD = ROOT / 'infra/network-observatory/grafana/dashboards/business-avalon-storage.json'
INSTALLED = Path.home() / 'Library/Application Support/Amadeus/machostagent.py'
LABEL = f'gui/{os.getuid()}/com.amadeus.machostagent'
REMOTE = r'''
import base64, hashlib, json, os, pathlib, shutil, subprocess, sys, tempfile
p=json.load(sys.stdin)
target=pathlib.Path('/var/lib/casaos/apps/network-observatory/grafana/dashboards/03 主机与流量（M204 · VPS · 备份）/business-avalon-storage.json')
running=subprocess.check_output(['docker','inspect','--format','{{.State.Running}}','amadeus-network-observatory-grafana-1'],text=True).strip()
if running != 'true': raise RuntimeError('Grafana is not running')
if p.get('update'):
    if target.is_symlink() or not target.is_file(): raise RuntimeError('dashboard is missing or a symlink')
    original=target.read_bytes()
    if hashlib.sha256(original).hexdigest()!=p['expected_dashboard_sha']: raise RuntimeError('dashboard changed since review')
    print('DASHBOARD_UPDATE_READY=1',flush=True)
    if p['apply']:
        root=pathlib.Path('/DATA/AppData/network-observatory/backups'); root.mkdir(mode=0o700,parents=True,exist_ok=True)
        checkpoint=pathlib.Path(tempfile.mkdtemp(prefix='avalon-dashboard-',dir=root)); backup=checkpoint/'business-avalon-storage.json'; backup.write_bytes(original); os.chmod(backup,0o600)
        fd,name=tempfile.mkstemp(prefix='.avalon-',dir=target.parent)
        try:
            with os.fdopen(fd,'wb') as f:
                os.fchmod(f.fileno(),0o644); f.write(base64.b64decode(p['dashboard'],validate=True)); f.flush(); os.fsync(f.fileno())
            if target.is_symlink() or target.read_bytes()!=original: raise RuntimeError('dashboard changed during update')
            os.replace(name,target)
        finally:
            pathlib.Path(name).unlink(missing_ok=True)
        print('DASHBOARD_CHECKPOINT='+str(checkpoint),flush=True)
        print('DASHBOARD_UPDATED=1',flush=True)
    sys.exit(0)
if p.get('rollback'):
    if target.is_symlink(): raise RuntimeError('dashboard target is a symlink')
    if target.exists() and target.read_bytes() != base64.b64decode(p['dashboard'],validate=True):
        raise RuntimeError('dashboard differs from reviewed candidate')
    print('DASHBOARD_ROLLBACK_READY='+str(target.exists()),flush=True)
    if p['apply'] and target.exists(): target.unlink()
    sys.exit(0)
if not target.parent.is_dir() or target.exists() or target.is_symlink(): raise RuntimeError('dashboard target unavailable or already exists')
print('DASHBOARD_TARGET=absent',flush=True)
if p['apply']:
    fd,name=tempfile.mkstemp(prefix='.avalon-',dir=target.parent)
    try:
        with os.fdopen(fd,'wb') as f:
            os.fchmod(f.fileno(),0o644); f.write(base64.b64decode(p['dashboard'],validate=True)); f.flush(); os.fsync(f.fileno())
        os.link(name,target)
    finally:
        pathlib.Path(name).unlink(missing_ok=True)
    print('DASHBOARD_INSTALLED=1',flush=True)
'''


def remote(apply, rollback=False, update=False, expected_dashboard_sha=None):
    payload = {'apply': apply, 'rollback': rollback, 'update': update, 'expected_dashboard_sha': expected_dashboard_sha,
               'dashboard': base64.b64encode(DASHBOARD.read_bytes()).decode()}
    subprocess.run(['orb', '-m', 'nyannyan', '-u', 'root', 'python3', '-c', REMOTE],
                   input=json.dumps(payload), text=True, check=True, timeout=20)


def install(data):
    fd, name = tempfile.mkstemp(prefix='.machostagent-', dir=INSTALLED.parent)
    try:
        with os.fdopen(fd, 'wb') as stream:
            os.fchmod(stream.fileno(), 0o755)
            stream.write(data)
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(name, INSTALLED)
    finally:
        Path(name).unlink(missing_ok=True)


def health():
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    plist = Path.home() / 'Library/LaunchAgents/com.amadeus.machostagent.plist'
    config = plistlib.loads(plist.read_bytes())
    token = Path(config['EnvironmentVariables']['MACHOSTAGENT_TOKEN_FILE']).read_text().strip()
    request = urllib.request.Request('http://127.0.0.1:18791/health', headers={'Authorization': 'Bearer ' + token})
    for _ in range(20):
        try:
            with opener.open(request, timeout=2) as response:
                data = json.load(response)
            if data.get('samplerAlive'):
                return
        except (OSError, ValueError):
            pass
        time.sleep(1)
    raise RuntimeError('host sampler did not become healthy')


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--expected-sha', help='SHA-256 of the installed host agent to replace')
    parser.add_argument('--rollback-checkpoint', help='checkpoint produced by an earlier installation')
    parser.add_argument('--host-only', action='store_true', help='update only the host agent; leave dashboard unchanged')
    parser.add_argument('--update-dashboard', action='store_true', help='update only an existing dashboard')
    parser.add_argument('--expected-dashboard-sha', help='SHA-256 of the dashboard to replace')
    parser.add_argument('--apply', action='store_true')
    args = parser.parse_args()
    if args.update_dashboard:
        if not args.expected_dashboard_sha or args.rollback_checkpoint or args.host_only:
            parser.error('--update-dashboard requires --expected-dashboard-sha and cannot be combined with rollback or --host-only')
        json.loads(DASHBOARD.read_text())
        remote(args.apply, update=True, expected_dashboard_sha=args.expected_dashboard_sha)
        return
    if INSTALLED.is_symlink() or not INSTALLED.is_file():
        raise RuntimeError('installed host agent is not a regular file')
    original = INSTALLED.read_bytes()
    if args.rollback_checkpoint:
        backup_dir = (Path.home() / 'Library/Application Support/Amadeus/backups').resolve()
        checkpoint = Path(args.rollback_checkpoint).resolve(strict=True)
        backup = checkpoint / 'machostagent.py'
        if checkpoint.parent != backup_dir or not checkpoint.name.startswith('avalon-dashboard-') or backup.is_symlink() or not backup.is_file():
            raise RuntimeError('invalid rollback checkpoint')
        if original != SOURCE.read_bytes():
            raise RuntimeError('installed host agent differs from the reviewed candidate')
        subprocess.run(['launchctl', 'print', LABEL], check=True, stdout=subprocess.DEVNULL, timeout=10)
        remote(False, rollback=True)
        print('HOST_ROLLBACK_READY=1', flush=True)
        if not args.apply:
            print('MODE=preview', flush=True)
            return
        try:
            install(backup.read_bytes())
            subprocess.run(['launchctl', 'kickstart', '-k', LABEL], check=True, timeout=20)
            health()
        except Exception:
            install(original)
            subprocess.run(['launchctl', 'kickstart', '-k', LABEL], check=True, timeout=20)
            health()
            raise
        remote(True, rollback=True)
        print('MODE=rolled_back; GRAFANA_CACHED_DASHBOARD_MAY_REQUIRE_DELETION=1', flush=True)
        return
    if not args.expected_sha:
        parser.error('--expected-sha is required for installation')
    if hashlib.sha256(original).hexdigest() != args.expected_sha:
        raise RuntimeError('installed host agent differs from the reviewed baseline')
    subprocess.run(['launchctl', 'print', LABEL], check=True, stdout=subprocess.DEVNULL, timeout=10)
    health()
    json.loads(DASHBOARD.read_text())
    if not args.host_only:
        remote(False)
    print('HOST_BASELINE=matched', flush=True)
    if not args.apply:
        print('MODE=preview', flush=True)
        return
    backup_dir = Path.home() / 'Library/Application Support/Amadeus/backups'
    backup_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
    checkpoint = Path(tempfile.mkdtemp(prefix='avalon-dashboard-', dir=backup_dir))
    backup = checkpoint / 'machostagent.py'
    shutil.copy2(INSTALLED, backup)
    print('CHECKPOINT=' + str(checkpoint), flush=True)
    if INSTALLED.is_symlink() or INSTALLED.read_bytes() != original or backup.read_bytes() != original:
        raise RuntimeError('installed host agent changed during preflight')
    try:
        install(SOURCE.read_bytes())
        subprocess.run(['launchctl', 'kickstart', '-k', LABEL], check=True, timeout=20)
        health()
    except Exception:
        install(original)
        subprocess.run(['launchctl', 'kickstart', '-k', LABEL], check=True, timeout=20)
        health()
        raise
    print('HOST_HEALTH=passed', flush=True)
    if not args.host_only:
        remote(True)
    print('MODE=applied', flush=True)


if __name__ == '__main__':
    main()
