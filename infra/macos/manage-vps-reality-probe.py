#!/usr/bin/env python3
"""Manage the existing Reality probe and opt into the local selector."""
import argparse
import fcntl
import hashlib
import json
import os
from contextlib import nullcontext
from pathlib import Path
import plistlib
import re
import secrets
import shutil
import subprocess
import sys
import tempfile
import time

LABEL = 'com.amadeus.vps-reality-probe'
SUPPORT = Path.home() / 'Library/Application Support/Amadeus/VpsRealityProbe'
PLIST = Path.home() / 'Library/LaunchAgents' / (LABEL + '.plist')
LOGS = Path.home() / 'Library/Logs/Amadeus/VpsRealityProbe'
SOURCE = Path(__file__).with_name('vps-reality-probe.py')


def stage(path, data):
    fd, tmp = tempfile.mkstemp(dir=path.parent)
    try:
        with os.fdopen(fd, 'wb') as handle:
            os.fchmod(fd, 0o700)
            handle.write(data)
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(tmp, path)
    finally:
        Path(tmp).unlink(missing_ok=True)


def update(args):
    # Replace the existing job's code under its own lock. Keep the schedule untouched.
    source = SOURCE.with_name('vps_reality_failover.py')
    files = [SUPPORT / p for p in [source.name, SOURCE.name, 'reality-failover.enabled']]
    state = Path.home() / '.local/state/amadeus/vps-reality-probe'
    if not PLIST.is_file() or not files[1].is_file() or not state.is_dir():
        raise SystemExit('existing Reality probe required')
    job = plistlib.loads(PLIST.read_bytes())
    if (job['ProgramArguments'][1:] != [str(files[1]), '--push', '--apply']
            or job['StartInterval'] != 300 or job['Label'] != LABEL):
        raise SystemExit('unexpected Reality job')
    if any(f.is_symlink() for f in files) or SUPPORT.is_symlink():
        raise SystemExit('refusing symlink')
    # Restore must compare the installed digests under the same lock as replacement.
    # A plan stays read-only, even when the lock file does not exist yet.
    with (state / 'probe.lock').open('a') if args.apply else nullcontext() as lock:
        if args.apply:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        if args.restore:
            if not re.fullmatch(r'[0-9]{8}-[0-9]{6}-[0-9a-f]{6}', args.restore):
                raise SystemExit('invalid backup ID')
            origin = state / args.restore
            if not (origin / SOURCE.name).is_file():
                raise SystemExit('previous probe missing')
            expected = json.loads((origin / 'installed.json').read_text())
            if any(expected[f.name] != digest(f) for f in files):
                raise SystemExit('installed probe has changed since backup')
            data = [(origin / f.name).read_bytes() if (origin / f.name).is_file() else None for f in files]
        else:
            data = [source.read_bytes(), SOURCE.read_bytes(), b'enabled\n']
            compile(data[0], str(source), 'exec')
            compile(data[1], str(SOURCE), 'exec')
        if not args.apply:
            print('PLAN update existing probe files, preserve current five-minute interval')
            return
        if not args.restore:
            from vps_reality_failover import Controller, send
            import runpy
            probe = runpy.run_path(str(SOURCE))
            api = Controller(probe['CONFIG'], probe['NODE'])
            if api.selected() not in range(4) or not api.check(None):
                raise SystemExit('managed selector failed validation')
            send([])  # Check access to the outbox without publishing.
        saved = [f.read_bytes() if f.is_file() else None for f in files]
        checkpoint = state / (time.strftime('%Y%m%d-%H%M%S-') + secrets.token_hex(3))
        checkpoint.mkdir(mode=0o700)
        for f, blob in zip(files, saved):
            if blob is not None:
                stage(checkpoint / f.name, blob)
        def replace(values):
            for f, blob in zip(files, values):
                if blob is None:
                    f.unlink(missing_ok=True)
                else:
                    stage(f, blob)
        try:
            replace(data)
            if [f.read_bytes() if f.is_file() else None for f in files] != data:
                raise RuntimeError('update verification failed')
            stage(checkpoint / 'installed.json', json.dumps({f.name: digest(f) for f in files}).encode())
        except BaseException:
            replace(saved)
            raise
        print('PROBE_BACKUP=' + checkpoint.name)
        print('REALITY_FAILOVER=' + ('enabled' if data[2] else 'disabled'))


def digest(path):
    return hashlib.sha256(path.read_bytes()).hexdigest() if path.is_file() else None


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('action', choices=('install', 'disable', 'enable-failover', 'restore'))
    parser.add_argument('--restore', metavar='BACKUP_ID')
    parser.add_argument('--apply', action='store_true')
    args = parser.parse_args()
    if (args.action == 'restore') != bool(args.restore):
        parser.error('restore requires --restore BACKUP_ID')
    if args.action in ('enable-failover', 'restore'):
        return update(args)
    if not args.apply:
        print('PLAN action=' + args.action + ' label=' + LABEL)
        return
    domain = 'gui/' + str(os.getuid())
    if args.action == 'disable':
        if not PLIST.is_file():
            raise SystemExit('probe plist is absent')
        saved = PLIST.with_suffix('.plist.disabled')
        if saved.exists():
            raise SystemExit('disabled plist already exists')
        subprocess.run(['launchctl', 'bootout', domain + '/' + LABEL], check=True)
        os.replace(PLIST, saved)
        print('REALITY_PROBE=disabled')
        return
    if PLIST.exists() or SUPPORT.exists():
        raise SystemExit('existing installation detected; refusing to overwrite')
    preflight = subprocess.run([sys.executable, str(SOURCE)], timeout=60)
    if preflight.returncode:
        raise SystemExit('Reality or subscription probe preflight failed')
    SUPPORT.mkdir(mode=0o700, parents=True)
    PLIST.parent.mkdir(parents=True, exist_ok=True)
    LOGS.mkdir(mode=0o700, parents=True, exist_ok=True)
    target = SUPPORT / 'vps-reality-probe.py'
    shutil.copyfile(SOURCE, target)
    os.chmod(target, 0o700)
    data = {
        'Label': LABEL,
        'ProgramArguments': [sys.executable, str(target), '--push', '--apply'],
        'EnvironmentVariables': {'PATH': '/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin'},
        'RunAtLoad': True,
        'StartInterval': 300,
        'StandardOutPath': str(LOGS / 'probe.log'),
        'StandardErrorPath': str(LOGS / 'probe.err'),
    }
    PLIST.write_bytes(plistlib.dumps(data))
    os.chmod(PLIST, 0o600)
    subprocess.run(['launchctl', 'bootstrap', domain, str(PLIST)], check=True)
    print('REALITY_PROBE=installed')


if __name__ == '__main__':
    main()
