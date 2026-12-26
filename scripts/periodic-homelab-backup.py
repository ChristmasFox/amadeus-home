#!/usr/bin/env python3
"""Create an encrypted, verified configuration/database backup of the active Lab."""
import argparse
import datetime as dt
import fcntl
import stat
import json
import hashlib
import os
from pathlib import Path
import subprocess
import shutil
import sqlite3
import sys
import tarfile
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
    lines = []
    for filename, job in [('status.json', 'full-homelab-backup'), ('bitwarden.json', 'bitwarden-backup')]:
        state_path = STATE_DIR / filename
        if not state_path.exists():
            continue
        state = json.loads(state_path.read_text())
        for field, metric in [('last_run', 'last_run_timestamp_seconds'),
                              ('exit_code', 'exit_code'), ('last_success', 'last_success_timestamp_seconds')]:
            if field in state:
                lines.append(f'amadeus_job_{metric}{{job="{job}"}} {state[field]}')
    if not lines:
        return
    guest = '''import subprocess,sys,urllib.request\nip=subprocess.check_output(["docker","inspect","-f","{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}","amadeus-network-observatory-victoriametrics-1"],text=True).strip()\nreq=urllib.request.Request("http://"+ip+":8428/api/v1/import/prometheus",data=sys.stdin.buffer.read(),method="POST")\nprint(urllib.request.build_opener(urllib.request.ProxyHandler({})).open(req,timeout=5).status)'''
    command('orb','-m','nyannyan','-u','root','python3','-c',guest,input='\n'.join(lines)+'\n',text=True,stdout=subprocess.DEVNULL)

def prepare(root):
    if not KEY.is_file() or (KEY.stat().st_mode & 0o077):
        raise RuntimeError('backup age key missing or permissions are not 0600')
    if root == ROOT and not Path('/Volumes/Avalon').is_mount():
        raise RuntimeError('Avalon is not mounted')
    recipient = subprocess.check_output(['/opt/homebrew/bin/age-keygen','-y',str(KEY)],text=True).strip()
    root.mkdir(mode=0o700,parents=True,exist_ok=True)
    if root.stat().st_mode & 0o077:
        os.chmod(root, 0o700)
    return recipient


def publish(raw, recipient, final, verify_db=False):
    partial = final.with_suffix('.age.partial')
    command(AGE, '-r', recipient, '-o', str(partial), str(raw), timeout=1800)
    os.chmod(partial, 0o600)
    if verify_db:
        checked = raw.with_name('verified.tar')
        with checked.open('xb') as out:
            command(AGE, '-d', '-i', str(KEY), str(partial), stdout=out, timeout=300)
        verify_bitwarden(checked)
    else:
        verify=subprocess.Popen([AGE,'-d','-i',str(KEY),str(partial)],stdout=subprocess.PIPE)
        check=subprocess.run(['tar','-tf','-'],stdin=verify.stdout,stdout=subprocess.DEVNULL)
        verify.stdout.close()
        if check.returncode or verify.wait(): raise RuntimeError('encrypted archive verification failed')
    os.replace(partial, final)
    return final


def verify_bitwarden(bundle):
    with tarfile.open(bundle) as outer:
        for name in ('settings.env', 'docker-compose.yml'):
            if not outer.getmember(name).size:
                raise ValueError('missing Bitwarden settings')
        archive, = (m for m in outer if m.isfile() and m.name.endswith('.tar.gz'))
        with tarfile.open(fileobj=outer.extractfile(archive), mode='r:gz') as inner:
            if not inner.getmember('config/identity.pfx').size:
                raise ValueError('missing identity certificate')
            db, = (m for m in inner if m.isfile() and m.name.endswith('.db'))
            path = bundle.with_name('verify.db')
            with path.open('xb') as out:
                shutil.copyfileobj(inner.extractfile(db), out)
    con = sqlite3.connect(path.as_uri()+'?mode=ro', uri=True)
    try:
        if con.execute('pragma integrity_check').fetchall() != [('ok',)]:
            raise ValueError('Bitwarden database integrity check failed')
        con.execute('select 1 from User limit 1')
        con.execute('select 1 from Cipher limit 1')
    finally:
        con.close()


def replica_stamp(path):
    info = path.lstat()
    if not stat.S_ISREG(info.st_mode):
        raise RuntimeError('unexpected archive type')
    return [info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns, info.st_ctime_ns]


def verify_copy(src, dest):
    with src.open('rb') as left, dest.open('rb') as right:
        while True:
            chunk = left.read(1024 * 1024)
            if chunk != right.read(1024 * 1024):
                raise RuntimeError('archive conflict')
            if not chunk:
                return


def replicate(full=False):
    if not Path('/Volumes/Avalon').is_mount():
        raise RuntimeError('Avalon offline')
    target = ROOT.parent / 'bitwarden'
    if target.is_symlink():
        raise RuntimeError('unexpected replica directory')
    target.mkdir(mode=0o700, parents=True, exist_ok=True)
    index = STATE_DIR/'bitwarden-replicas.json'
    prior = {}
    if not full:
        try:
            data = json.loads(index.read_text())
            if isinstance(data, dict):
                prior = data
        except (OSError, ValueError):
            pass
    current = {}
    checked = copied = 0
    for src in sorted((STATE_DIR/'daily').glob('bitwarden-*.tar.age')):
        dest = target/src.name
        source = replica_stamp(src)
        try:
            replica = replica_stamp(dest)
        except FileNotFoundError:
            # Publish only verified bytes and never replace a concurrent replica.
            with tempfile.TemporaryDirectory(dir=target, prefix='.bitwarden-') as tmp:
                staged = Path(tmp)/'copy'
                with staged.open('xb') as out, src.open('rb') as data:
                    shutil.copyfileobj(data, out)
                    out.flush()
                    os.fsync(out.fileno())
                verify_copy(src, staged)
                if replica_stamp(src) != source:
                    raise RuntimeError('source changed')
                os.link(staged, dest)
            copied += 1
            replica = replica_stamp(dest)
        stamps = [source, replica]
        if prior.get(src.name) != stamps:
            verify_copy(src, dest)
            if stamps != [replica_stamp(src), replica_stamp(dest)]:
                raise RuntimeError('archive changed during verification')
            checked += 1
        current[src.name] = stamps
    if current != prior:
        with tempfile.NamedTemporaryFile(mode='w', dir=STATE_DIR, delete=False) as out:
            json.dump(current, out)
            out.flush()
            os.fsync(out.fileno())
        os.replace(out.name, index)
    print(f'BITWARDEN_REPLICAS total={len(current)} checked={checked} copied={copied}')


def bitwarden():
    root = STATE_DIR/'daily'
    recipient = prepare(root)
    stamp = dt.datetime.now().strftime('%Y%m%d-%H%M%S')
    script = """set -eu
cd /DATA/AppData/bitwarden
latest=$(ls -t backups/bitwarden-lite_*.tar.gz | head -1)
test -s "$latest"
test -n "$(find "$latest" -mmin -1440)"
tar cf - "$latest" settings.env -C /var/lib/casaos/apps/bitwarden docker-compose.yml
"""
    with tempfile.TemporaryDirectory(prefix='homelab-bitwarden-') as tmp:
        raw = Path(tmp)/'bundle.tar'
        with raw.open('xb') as out:
            command('orb', '-m', 'nyannyan', '-u', 'root', 'bash', '-c', script, stdout=out, timeout=300)
        final = publish(raw, recipient, root/f'bitwarden-{stamp}.tar.age', verify_db=True)
    print('LOCAL_VERIFIED='+str(final), flush=True)
    command(sys.executable, __file__, '--replicate', timeout=60)
    return ROOT.parent/'bitwarden'/final.name


RESTIC = '/opt/homebrew/bin/restic'
PASSWORD = Path.home()/'.config/amadeus/homelab-restic.password'


def snapshot(raw, repo, password):
    """Chunk the unencrypted tar locally. Only encrypted, unique packs reach Avalon."""
    if (password.is_symlink() or not password.is_file() or password.stat().st_mode & 0o077
            or repo.is_symlink() or not (repo/'config').is_file()):
        raise RuntimeError('missing repository or unsafe password file')
    cmd = [RESTIC, '-r', str(repo), '-p', str(password)]
    env = dict(os.environ, GOMAXPROCS='2', GOMEMLIMIT='512MiB')
    def packs():
        return set((repo/'data').glob('??/' + '?' * 64))
    existing = packs()
    with raw.open('rb') as stream:
        result = command(*cmd, 'backup', '--json', '--stdin', '--stdin-filename', 'bundle.tar',
                         '--tag', 'homelab', stdin=stream, stdout=subprocess.PIPE, env=env)
    summary, = [row for line in result.stdout.splitlines()
                if (row := json.loads(line)).get('message_type') == 'summary']
    if summary['total_bytes_processed'] != raw.stat().st_size or not summary['snapshot_id']:
        raise RuntimeError('incomplete snapshot')
    # Local restic v2 data pack names are SHA-256 digests of the encrypted files.
    added = packs() - existing
    for path in added:
        with path.open('rb') as f:
            if hashlib.file_digest(f, 'sha256').hexdigest() != path.name:
                raise RuntimeError('pack verification failed')
    week = dt.date.today().toordinal() // 7
    command(*cmd, 'check', '--read-data-subset', f'{week % 13 + 1}/13', env=env)
    print(f"RESTIC_VERIFIED snapshot={summary['snapshot_id']} new_packs={len(added)} "
          f"added_bytes={summary.get('data_added_packed', summary['data_added'])}")
    return repo


def run():
    if not Path('/Volumes/Avalon').is_mount():
        raise RuntimeError('Avalon offline')
    repo = ROOT.parent/'homelab-restic'
    stage = None
    guest_process = subprocess.Popen(['orb','-m','nyannyan','-u','root','python3','-c',GUEST],stdout=subprocess.PIPE,text=True)
    try:
        stage = guest_process.stdout.readline().strip()
        if not stage.startswith('/DATA/.homelab-snapshot-') or guest_process.stdout.readline().strip() != 'SNAPSHOTS_VERIFIED' or guest_process.wait() != 0:
            raise RuntimeError('database snapshot failed')
        stamp=dt.datetime.now(dt.timezone.utc).strftime('%Y%m%dT%H%M%SZ')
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
            return snapshot(raw, repo, PASSWORD)
    finally:
        if guest_process.poll() is None: guest_process.terminate(); guest_process.wait()
        if stage and stage.startswith('/DATA/.homelab-snapshot-'):
            subprocess.run(['orb','-m','nyannyan','-u','root','rm','-rf','--',stage],check=False)

def due(now, weekly):
    slot = now.replace(hour=4 if weekly else 8, minute=20 if weekly else 35,
                       second=0, microsecond=0)
    if weekly:
        slot -= dt.timedelta(days=(now.weekday()+1) % 7)
    if slot > now:
        return False
    state = STATE_DIR / ('status.json' if weekly else 'bitwarden.json')
    if not state.exists():
        return True
    record = json.loads(state.read_text())
    return record['last_run'] < slot.timestamp() or (not weekly and record.get('exit_code', 0) != 0)


def main():
    os.umask(0o077)
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--run',action='store_true')
    parser.add_argument('--bitwarden',action='store_true')
    parser.add_argument('--metrics',action='store_true')
    parser.add_argument('--scheduled',action='store_true')
    parser.add_argument('--replicate',action='store_true')
    parser.add_argument('--full', action='store_true', help='compare all replica contents with --replicate')
    args=parser.parse_args()
    if args.full and not args.replicate:
        parser.error('--full requires --replicate')
    if sum((args.run, args.metrics, args.bitwarden, args.scheduled, args.replicate)) != 1: parser.error('choose one backup mode')
    if args.replicate: replicate(full=args.full); return
    if args.metrics: push_metrics(); return
    STATE_DIR.mkdir(mode=0o700,parents=True,exist_ok=True)
    os.chmod(STATE_DIR,0o700)
    if args.scheduled:
        failed = False
        for weekly in (True, False):
            if due(dt.datetime.now(), weekly):
                try:
                    execute(not weekly)
                except Exception as error:
                    print('BACKUP_FAILED', 'weekly' if weekly else 'bitwarden', type(error).__name__)
                    failed = True
        if failed:
            raise SystemExit(1)
    else:
        execute(args.bitwarden)


def execute(daily):
    stem = 'bitwarden' if daily else 'backup'
    lock=(STATE_DIR/(stem+'.lock')).open('a')
    try:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        raise SystemExit('backup already running')
    state_path=STATE_DIR/('bitwarden.json' if daily else 'status.json')
    state=json.loads(state_path.read_text()) if state_path.exists() else {}
    started=int(time.time())
    try:
        path=bitwarden() if daily else run()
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
