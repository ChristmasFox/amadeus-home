#!/usr/bin/env python3
"""Try an offline OpenClaw boot from a protected backup copy."""
import argparse
import json
import os
from pathlib import Path, PurePosixPath
import shutil
import sqlite3
import subprocess
import tarfile
import tempfile
import time
import uuid

ORB = ['orb', '-m', 'nyannyan', '-u', 'root']
BACKUPS = Path('/Volumes/Avalon/backups/homelab-periodic')
KEY = Path.home() / '.config/amadeus/homelab-backup-age.key'


def guest(*args, **kwargs):
    return subprocess.run(ORB + list(args), check=True, **kwargs)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--apply', action='store_true', help='run the isolated restore')
    parser.add_argument('--archive', type=Path)
    args = parser.parse_args()
    archives = sorted(BACKUPS.glob('*.tar.age')) if args.archive is None else [args.archive]
    if not archives or not archives[-1].is_file() or not KEY.is_file():
        raise SystemExit('backup archive or decryption key unavailable')
    image = guest('docker', 'inspect', 'openclaw', '--format', '{{.Image}}', capture_output=True, text=True).stdout.strip()
    if not image.startswith('sha256:'):
        raise SystemExit('unexpected OpenClaw image identity')
    print('RESTORE_OPENCLAW_MODE=' + ('isolated-apply' if args.apply else 'plan'), flush=True)
    if not args.apply:
        return
    parent = Path.home() / 'Library/Application Support/Amadeus/RestoreTests'
    parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    name = 'amadeus-openclaw-restore-' + uuid.uuid4().hex
    started = False
    with tempfile.TemporaryDirectory(prefix='openclaw-', dir=parent) as directory:
        os.chmod(directory, 0o700)
        root = Path(directory)
        age = subprocess.Popen(['/opt/homebrew/bin/age', '-d', '-i', str(KEY), str(archives[-1])],
                               stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
        skipped = 0
        try:
            with tarfile.open(fileobj=age.stdout, mode='r|') as archive:
                for member in archive:
                    path = PurePosixPath(member.name)
                    if path.is_absolute() or '..' in path.parts:
                        raise RuntimeError('unsafe backup archive path')
                    selected = (member.name == 'casaos-apps.tar' or member.name == 'AppData/openclaw'
                                or member.name.startswith('AppData/openclaw/') or member.name == 'sqlite/openclaw'
                                or member.name.startswith('sqlite/openclaw/')
                                or member.name == 'AppData/9router/data/tts-metrics.jsonl')
                    if not selected:
                        continue
                    if not (member.isfile() or member.isdir()):
                        skipped += 1
                        continue
                    archive.extract(member, path=root, filter='data')
            age.stdout.close()
            if age.wait(timeout=30):
                raise RuntimeError('backup decryption failed')
        finally:
            age.stdout.close()
            if age.poll() is None:
                age.kill()
                age.wait()
        snapshots = root / 'sqlite/openclaw'
        databases = list(snapshots.rglob('*')) if snapshots.is_dir() else []
        restored = 0
        for database in databases:
            if not database.is_file():
                continue
            with sqlite3.connect(database.as_uri()+'?mode=ro', uri=True) as conn:
                if conn.execute('PRAGMA integrity_check').fetchone()[0] != 'ok':
                    raise RuntimeError('OpenClaw SQLite integrity failed')
            target = root / 'AppData/openclaw' / database.relative_to(snapshots)
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(database, target)
            os.chmod(target, 0o600)
            restored += 1
        if restored == 0:
            raise RuntimeError('OpenClaw database snapshots unavailable')
        with tarfile.open(root / 'casaos-apps.tar') as casaos:
            for member in casaos:
                if member.name not in ('apps/openclaw/docker-compose.yml', 'apps/openclaw/.env'):
                    continue
                if not member.isfile():
                    raise RuntimeError('unsupported OpenClaw compose file')
                casaos.extract(member, path=root, filter='data')
        compose = root / 'apps/openclaw'
        env_file = root / 'AppData/openclaw/openclaw.env'
        if not (compose/'docker-compose.yml').is_file() or not (compose/'.env').is_file() or not env_file.is_file():
            raise RuntimeError('OpenClaw backup configuration missing')
        config = guest('env', 'OPENCLAW_ENV_FILE='+str(env_file), 'docker', 'compose',
                       '-f', str(compose/'docker-compose.yml'), '--env-file', str(compose/'.env'),
                       'config', '--format', 'json', capture_output=True, text=True, timeout=30)
        service = json.loads(config.stdout)['services']['openclaw']
        mounts = []
        placeholders = 0
        for mount in service.get('volumes', []):
            source = mount.get('source', '')
            if mount.get('type') != 'bind':
                raise RuntimeError('unsupported OpenClaw backup mount')
            if source.startswith('/DATA/AppData/openclaw/'):
                local = root/'AppData/openclaw'/source.removeprefix('/DATA/AppData/openclaw/')
            elif source == '/DATA/AppData/9router/data/tts-metrics.jsonl':
                local = root/'AppData/9router/data/tts-metrics.jsonl'
            elif source == str(Path.home()/'Library/Application Support/Amadeus/secrets/image-service-token'):
                local = root/'image-service-token'
                shutil.copyfile(source, local)
                os.chmod(local, 0o600)
            elif source in (str(Path.home()/'Library/Application Support/Amadeus/ImageAssets/assets'),
                            str(Path.home()/'.local/share/amadeus/pubg-telemetry-archive')):
                local = root/('external-placeholder-'+str(placeholders))
                local.mkdir(mode=0o700)
                placeholders += 1
            else:
                raise RuntimeError('unknown OpenClaw mount in backup configuration')
            if not local.exists() or local.is_symlink():
                raise RuntimeError('OpenClaw backup mount missing')
            mounts += ['--mount', 'type=bind,source='+str(local)+',destination='+mount['target']]
        restored_env = root/'restore.env'
        with restored_env.open('w') as handle:
            os.chmod(restored_env, 0o600)
            for key, value in service.get('environment', {}).items():
                if value is None or '\n' in str(value) or '=' in key:
                    raise RuntimeError('unsupported OpenClaw environment entry')
                handle.write(str(key)+'='+str(value)+'\n')
        try:
            guest('docker', 'run', '-d', '--network', 'none', '--memory', '640m', '--cpus', '0.5',
                  '--name', name, '--env-file', str(restored_env), *mounts, image,
                  stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, timeout=30)
            started = True
            check = ('const dns=require("node:dns");dns.lookup("localhost",{family:4},(e,a)=>'
                     '{if(e)process.exit(1);fetch("http://"+a+":18789/healthz")'
                     '.then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))})')
            for _ in range(120):
                result = subprocess.run(ORB + ['docker', 'exec', name, 'node', '-e', check],
                                        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
                if result.returncode == 0:
                    print('RESTORE_OPENCLAW_HEALTH=passed', flush=True)
                    print('RESTORE_OPENCLAW_SQLITE_COUNT='+str(restored), flush=True)
                    print('RESTORE_OPENCLAW_PLACEHOLDER_MOUNTS='+str(placeholders), flush=True)
                    print('RESTORE_OPENCLAW_SKIPPED_NONREGULAR='+str(skipped), flush=True)
                    break
                running = subprocess.run(ORB + ['docker', 'inspect', name, '--format', '{{.State.Running}}'],
                                         capture_output=True, text=True, timeout=10)
                if running.returncode or running.stdout.strip() != 'true':
                    state = subprocess.run(ORB + ['docker', 'inspect', name, '--format', 'oom={{.State.OOMKilled}} exit={{.State.ExitCode}}'],
                                           capture_output=True, text=True, timeout=10)
                    print('RESTORE_OPENCLAW_STATE='+state.stdout.strip(), flush=True)
                    raise RuntimeError('isolated OpenClaw exited before becoming healthy')
                time.sleep(1)
            else:
                raise RuntimeError('isolated OpenClaw did not become healthy')
        finally:
            if started:
                result = subprocess.run(ORB + ['docker', 'rm', '-fv', name], stdout=subprocess.DEVNULL,
                                        stderr=subprocess.DEVNULL, timeout=30)
                if result.returncode:
                    print('RESTORE_OPENCLAW_CLEANUP=failed resource='+name, flush=True)
                    raise SystemExit(1)
                print('RESTORE_OPENCLAW_CLEANUP=passed', flush=True)


if __name__ == '__main__':
    main()
