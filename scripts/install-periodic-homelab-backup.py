#!/usr/bin/env python3
"""Install the weekly backup and its one-minute metric publisher."""
import argparse
import fcntl
import os
from pathlib import Path
import plistlib
import shutil
import subprocess
import sys
import time

parser=argparse.ArgumentParser(description=__doc__)
parser.add_argument('--apply',action='store_true')
parser.add_argument('--update',action='store_true')
parser.add_argument('--daily-bitwarden', action='store_true', help='add daily Bitwarden to the weekly schedule')
args=parser.parse_args()
if not args.apply: parser.error('installation requires --apply')
source=Path(__file__).with_name('periodic-homelab-backup.py')
support=Path.home()/'Library/Application Support/Amadeus/HomelabBackup'
agents=Path.home()/'Library/LaunchAgents'
logs=Path.home()/'Library/Logs/Amadeus/HomelabBackup'
labels=('com.amadeus.homelab-backup','com.amadeus.homelab-backup-metrics')
targets=[agents/(label+'.plist') for label in labels]
if args.update:
    installed=support/'periodic-homelab-backup.py'
    if not installed.is_file() or not all(p.is_file() for p in targets):
        raise SystemExit('complete existing installation required')
    state=Path.home()/'.local/state/amadeus/homelab-backup'
    state.mkdir(mode=0o700,parents=True,exist_ok=True)
    lock=(state/'backup.lock').open('a')
    fcntl.flock(lock,fcntl.LOCK_EX | fcntl.LOCK_NB)
    daily_lock=(state/'bitwarden.lock').open('a')
    fcntl.flock(daily_lock,fcntl.LOCK_EX | fcntl.LOCK_NB)
    backups=support/'backups'
    backups.mkdir(mode=0o700,exist_ok=True)
    saved=backups/('periodic-homelab-backup-'+time.strftime('%Y%m%dT%H%M%SZ',time.gmtime())+'.py')
    with saved.open('xb') as out, installed.open('rb') as original:
        shutil.copyfileobj(original,out)
    os.chmod(saved,0o600)
    stage=support/'.periodic-homelab-backup.new'
    shutil.copyfile(source,stage)
    os.chmod(stage,0o700)
    os.replace(stage,installed)
    if args.daily_bitwarden:
        target=targets[0]
        before=target.read_bytes()
        job=plistlib.loads(before)
        if job['ProgramArguments'][-1]=='--run':
            job['ProgramArguments'][-1]='--scheduled'
            job['StartCalendarInterval']=[job['StartCalendarInterval'],dict(Hour=8, Minute=35)]
            saved.with_suffix('.plist').write_bytes(before)
            domain='gui/'+str(os.getuid())
            subprocess.run(['launchctl','bootout',domain+'/'+labels[0]],check=True)
            try:
                target.write_bytes(plistlib.dumps(job))
                subprocess.run(['launchctl','bootstrap',domain,str(target)],check=True)
            except BaseException:
                target.write_bytes(before)
                subprocess.run(['launchctl','bootstrap',domain,str(target)],check=True)
                raise
        elif job['ProgramArguments'][-1]!='--scheduled':
            raise SystemExit('unknown backup schedule')
    print('UPDATED backup='+str(saved))
    raise SystemExit(0)
if support.exists() or any(p.exists() for p in targets):
    raise SystemExit('existing installation detected; refusing to overwrite')
support.mkdir(mode=0o700,parents=True)
agents.mkdir(parents=True,exist_ok=True)
logs.mkdir(mode=0o700,parents=True,exist_ok=True)
installed=support/'periodic-homelab-backup.py'
shutil.copy2(source,installed)
os.chmod(installed,0o700)
domain='gui/'+str(os.getuid())
loaded=[]
try:
    for label,target,mode in zip(labels,targets,('--run','--metrics')):
        data={'Label':label,'ProgramArguments':[sys.executable,str(installed),mode],
              'EnvironmentVariables':{'PATH':'/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin'},
              'StandardOutPath':str(logs/(label+'.log')),
              'StandardErrorPath':str(logs/(label+'.err'))}
        if mode=='--run': data['StartCalendarInterval']={'Weekday':0,'Hour':4,'Minute':20}
        else: data.update(StartInterval=60,RunAtLoad=True)
        if mode=='--run' and args.daily_bitwarden:
            data['ProgramArguments'][-1]='--scheduled'
            data['StartCalendarInterval']=[data['StartCalendarInterval'],dict(Hour=8, Minute=35)]
        target.write_bytes(plistlib.dumps(data))
        os.chmod(target,0o600)
        subprocess.run(['launchctl','bootstrap',domain,str(target)],check=True)
        loaded.append(label)
except BaseException:
    for label in loaded: subprocess.run(['launchctl','bootout',domain+'/'+label],check=False)
    raise
print('INSTALLED='+','.join(labels))
