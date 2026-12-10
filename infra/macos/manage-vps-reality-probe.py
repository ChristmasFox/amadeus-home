#!/usr/bin/env python3
"""Install or disable the scheduled Reality probe."""
import argparse
import os
from pathlib import Path
import plistlib
import shutil
import subprocess
import sys

LABEL = 'com.amadeus.vps-reality-probe'
SUPPORT = Path.home() / 'Library/Application Support/Amadeus/VpsRealityProbe'
PLIST = Path.home() / 'Library/LaunchAgents' / (LABEL + '.plist')
LOGS = Path.home() / 'Library/Logs/Amadeus/VpsRealityProbe'
SOURCE = Path(__file__).with_name('vps-reality-probe.py')


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('action', choices=('install', 'disable'))
    parser.add_argument('--apply', action='store_true')
    args = parser.parse_args()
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
