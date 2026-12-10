#!/usr/bin/env python3
"""Create an encrypted, verified configuration/database backup of the active Lab."""
import argparse
import datetime as dt
import fcntl
import json
import os
from pathlib import Path
import subprocess
import tempfile
import time

STATE_DIR = Path.home() / '.local/state/amadeus/homelab-backup'
KEY = Path.home() / '.config/amadeus/homelab-backup-age.key'
ROOT = Path('/Volumes/Avalon/backups/homelab-periodic')
AGE = '/opt/homebrew/bin/age'
GUEST = r'''
import os, pathlib, sqlite3, subprocess, sys, tempfile
roots=['openclaw/config','openclaw/data','openclaw/workspace','openclaw/notifications',
       'openclaw/secrets','9router','immich','emby','qbittorrent','filebrowser','xiaoya','aria2']
base=pathlib.Path('/DATA/AppData')
for name in roots:
    if not (base/name).is_dir(): raise SystemExit('required app directory missing: '+name)
stage=pathlib.Path(tempfile.mkdtemp(prefix='.homelab-snapshot-',dir='/DATA'))
os.chmod(stage,0o700)
print(stage,flush=True)
try:
    for name in roots:
        for directory, dirs, files in os.walk(base/name, followlinks=False):
          dirs[:]=[d for d in dirs if d not in ('backups','tmp','model-cache','pgdata')]
          for filename in files:
            path=pathlib.Path(directory)/filename
            rel=path.relative_to(base)
            if any(x in ('backups','tmp','model-cache','pgdata') for x in rel.parts): continue
            if not path.is_file() or path.is_symlink() or path.suffix not in ('.sqlite','.sqlite3','.db'): continue
            if any(x in path.name for x in ('.lock.', '.reindex-lock.', '.generation-')): continue
            if str(rel)=='filebrowser/volumes/database/filebrowser.db':
                dest=stage/'bolt'/rel
                dest.parent.mkdir(mode=0o700,parents=True,exist_ok=True)
                subprocess.run(['cp','--reflink=always','--',str(path),str(dest)],check=True)
                image=subprocess.check_output(['docker','inspect','filebrowser','--format','{{.Config.Image}}'],text=True).strip()
                subprocess.run(['docker','run','--rm','--pull=never','--network','none','--read-only','--user','0:0',
                                '--cap-drop','ALL','--security-opt','no-new-privileges','--memory','64m',
                                '-v',str(stage/'bolt')+':/snapshot','--entrypoint','/bin/filebrowser',image,
                                'config','cat','-d','/snapshot/'+str(rel)],stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL,check=True)
                continue
            dest=stage/'sqlite'/rel
            dest.parent.mkdir(mode=0o700,parents=True,exist_ok=True)
            with sqlite3.connect(path.as_uri()+'?mode=ro',uri=True,timeout=30) as src, sqlite3.connect(dest) as dst:
                src.backup(dst)
                if dst.execute('PRAGMA integrity_check').fetchone()[0]!='ok': raise RuntimeError('SQLite integrity failed: '+str(rel))
            os.chmod(dest,0o600)
    dump=stage/'immich-postgres.dump'
    with dump.open('wb') as out:
        subprocess.run(['docker','exec','immich-postgres','sh','-c','pg_dump -Fc -U "$POSTGRES_USER" -d "$POSTGRES_DB"'],stdout=out,check=True)
    with dump.open('rb') as inp:
        subprocess.run(['docker','exec','-i','immich-postgres','pg_restore','--list'],stdin=inp,stdout=subprocess.DEVNULL,check=True)
    print('SNAPSHOTS_VERIFIED',flush=True)
except BaseException:
    import shutil
    shutil.rmtree(stage)
    raise
'''

def command(*args, **kwargs):
    return subprocess.run(args, check=True, **kwargs)

def push_metrics():
    state_path = STATE_DIR / 'status.json'
    if not state_path.exists():
        return
    state = json.loads(state_path.read_text())
    lines = [f'amadeus_job_last_run_timestamp_seconds{{job="full-homelab-backup"}} {state["last_run"]}',
             f'amadeus_job_exit_code{{job="full-homelab-backup"}} {state["exit_code"]}']
    if state.get('last_success'):
        lines.append(f'amadeus_job_last_success_timestamp_seconds{{job="full-homelab-backup"}} {state["last_success"]}')
    guest = '''import subprocess,sys,urllib.request\nip=subprocess.check_output(["docker","inspect","-f","{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}","amadeus-network-observatory-victoriametrics-1"],text=True).strip()\nreq=urllib.request.Request("http://"+ip+":8428/api/v1/import/prometheus",data=sys.stdin.buffer.read(),method="POST")\nprint(urllib.request.build_opener(urllib.request.ProxyHandler({})).open(req,timeout=5).status)'''
    command('orb','-m','nyannyan','-u','root','python3','-c',guest,input='\n'.join(lines)+'\n',text=True,stdout=subprocess.DEVNULL)

def run():
    if not KEY.is_file() or (KEY.stat().st_mode & 0o077):
        raise RuntimeError('backup age key missing or permissions are not 0600')
    if not Path('/Volumes/Avalon').is_mount():
        raise RuntimeError('Avalon is not mounted')
    recipient = subprocess.check_output(['/opt/homebrew/bin/age-keygen','-y',str(KEY)],text=True).strip()
    ROOT.mkdir(mode=0o700,parents=True,exist_ok=True)
    os.chmod(ROOT,0o700)
    stage = None
    snapshot = subprocess.Popen(['orb','-m','nyannyan','-u','root','python3','-c',GUEST],stdout=subprocess.PIPE,text=True)
    try:
        stage = snapshot.stdout.readline().strip()
        if not stage.startswith('/DATA/.homelab-snapshot-') or snapshot.stdout.readline().strip() != 'SNAPSHOTS_VERIFIED' or snapshot.wait() != 0:
            raise RuntimeError('database snapshot failed')
        stamp=dt.datetime.now(dt.timezone.utc).strftime('%Y%m%dT%H%M%SZ')
        partial=ROOT/(stamp+'.tar.age.partial')
        final=ROOT/(stamp+'.tar.age')
        items=['AppData/openclaw/config','AppData/openclaw/data','AppData/openclaw/workspace',
               'AppData/openclaw/notifications','AppData/openclaw/secrets','AppData/openclaw/openclaw.env',
               'AppData/9router','AppData/immich','AppData/emby','AppData/qbittorrent',
               'AppData/filebrowser','AppData/xiaoya','AppData/aria2',stage.removeprefix('/DATA/')]
        excludes=['--exclude=*/backups','--exclude=*/tmp','--exclude=*/model-cache','--exclude=*/pgdata',
                  '--exclude=*.sqlite','--exclude=*.sqlite3','--exclude=*.sqlite-wal','--exclude=*.sqlite-shm',
                  '--exclude=*.sqlite-journal','--exclude=*.sqlite3-wal','--exclude=*.sqlite3-shm',
                  '--exclude=*.sqlite3-journal','--exclude=*.db','--exclude=*.db-wal',
                  '--exclude=*.db-shm','--exclude=*.db-journal']
        # Snapshot databases are excluded by extension from the raw tree but included in a separate tar stream.
        archive_cmd=['orb','-m','nyannyan','-u','root','tar','-C','/DATA','-cf','-',*excludes,*items[:-1]]
        with tempfile.TemporaryDirectory(prefix='homelab-db-') as tmp:
            # Stage only database snapshots on the protected local disk, then encrypt with the rest.
            os.chmod(tmp,0o700)
            transfer=subprocess.Popen(['orb','-m','nyannyan','-u','root','tar','-C',stage,'-cf','-','.'],stdout=subprocess.PIPE)
            command('tar','-C',tmp,'-xf','-',stdin=transfer.stdout)
            transfer.stdout.close()
            if transfer.wait(): raise RuntimeError('snapshot transfer failed')
            # tar writes a single archive by appending the snapshots before encryption.
            raw=Path(tmp)/'bundle.tar'
            with raw.open('wb') as out:
                src=subprocess.run(archive_cmd,stdout=out)
            if src.returncode: raise RuntimeError('live configuration archive changed or failed')
            with (Path(tmp)/'casaos-apps.tar').open('wb') as out:
                command('orb','-m','nyannyan','-u','root','tar','-C','/var/lib/casaos','-cf','-','apps',stdout=out)
            (Path(tmp)/'backup-manifest.json').write_text(json.dumps({
                'version': 1, 'created_utc': stamp, 'appdata': items[:-1],
                'sqlite': 'sqlite/', 'filebrowser_bolt': 'bolt/',
                'immich_postgres': 'immich-postgres.dump', 'casaos_configs': 'casaos-apps.tar',
                'excluded': ['Avalon media and downloads', 'VPS state', 'macOS state', 'caches', 'old backups'],
            }, indent=2)+'\n')
            command('tar','-rf',str(raw),'-C',tmp,'sqlite','bolt','immich-postgres.dump','casaos-apps.tar','backup-manifest.json')
            command(AGE,'-r',recipient,'-o',str(partial),str(raw))
        os.chmod(partial,0o600)
        verify=subprocess.Popen([AGE,'-d','-i',str(KEY),str(partial)],stdout=subprocess.PIPE)
        check=subprocess.run(['tar','-tf','-'],stdin=verify.stdout,stdout=subprocess.DEVNULL)
        verify.stdout.close()
        if check.returncode or verify.wait(): raise RuntimeError('encrypted archive verification failed')
        os.replace(partial,final)
        return final
    finally:
        if snapshot.poll() is None: snapshot.terminate(); snapshot.wait()
        if stage and stage.startswith('/DATA/.homelab-snapshot-'):
            subprocess.run(['orb','-m','nyannyan','-u','root','rm','-rf','--',stage],check=False)

def main():
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--run',action='store_true')
    parser.add_argument('--metrics',action='store_true')
    args=parser.parse_args()
    if args.run == args.metrics: parser.error('choose --run or --metrics')
    if args.metrics: push_metrics(); return
    STATE_DIR.mkdir(mode=0o700,parents=True,exist_ok=True)
    os.chmod(STATE_DIR,0o700)
    lock=(STATE_DIR/'backup.lock').open('a')
    try:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        raise SystemExit('backup already running')
    state_path=STATE_DIR/'status.json'
    state=json.loads(state_path.read_text()) if state_path.exists() else {}
    started=int(time.time())
    try:
        path=run()
    except Exception:
        state.update(last_run=started,exit_code=1)
        raise
    else:
        state.update(last_run=started,last_success=int(time.time()),exit_code=0)
        print('BACKUP_VERIFIED='+str(path))
    finally:
        with tempfile.NamedTemporaryFile(mode='w',dir=STATE_DIR,delete=False) as f:
            json.dump(state,f); f.flush(); os.fsync(f.fileno()); temp=f.name
        os.replace(temp,state_path)
        try: push_metrics()
        except Exception as error: print('METRIC_PUSH_FAILED='+str(error))
        finally: lock.close()

if __name__=='__main__': main()
