#!/usr/bin/env python3
"""Start 9Router from an encrypted backup without network access."""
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
    image = guest('docker', 'inspect', '9router', '--format', '{{.Image}}', capture_output=True, text=True).stdout.strip()
    if not image.startswith('sha256:'):
        raise SystemExit('unexpected image identity')
    print('RESTORE_9ROUTER_MODE=' + ('isolated-apply' if args.apply else 'plan'), flush=True)
    if not args.apply:
        return
    parent = Path.home() / 'Library/Application Support/Amadeus/RestoreTests'
    parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    name = 'amadeus-9router-restore-' + uuid.uuid4().hex
    started = False
    with tempfile.TemporaryDirectory(prefix='9router-', dir=parent) as directory:
        os.chmod(directory, 0o700)
        root = Path(directory)
        age = subprocess.Popen(['/opt/homebrew/bin/age', '-d', '-i', str(KEY), str(archives[-1])],
                               stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
        try:
            with tarfile.open(fileobj=age.stdout, mode='r|') as archive:
                for member in archive:
                    path = PurePosixPath(member.name)
                    if path.is_absolute() or '..' in path.parts:
                        raise RuntimeError('unsafe backup archive path')
                    if not (member.name == 'casaos-apps.tar' or member.name == 'AppData/9router' or member.name.startswith('AppData/9router/')
                            or member.name == 'sqlite/9router' or member.name.startswith('sqlite/9router/')):
                        continue
                    if not (member.isfile() or member.isdir()):
                        raise RuntimeError('unsupported file in 9Router backup')
                    archive.extract(member, path=root, filter='data')
            age.stdout.close()
            if age.wait(timeout=30):
                raise RuntimeError('backup decryption failed')
        finally:
            age.stdout.close()
            if age.poll() is None:
                age.kill()
                age.wait()
        database = root / 'sqlite/9router/data/db/data.sqlite'
        target = root / 'AppData/9router/data/db/data.sqlite'
        if not database.is_file() or not target.parent.is_dir():
            raise RuntimeError('9Router database snapshot missing')
        with sqlite3.connect(database.as_uri()+'?mode=ro', uri=True) as conn:
            if conn.execute('PRAGMA integrity_check').fetchone()[0] != 'ok':
                raise RuntimeError('9Router database integrity failed')
        shutil.copyfile(database, target)
        os.chmod(target, 0o600)
        with tarfile.open(root / 'casaos-apps.tar') as casaos:
            for member in casaos:
                if member.name not in ('apps/9router/docker-compose.yml', 'apps/9router/.env'):
                    continue
                if not member.isfile():
                    raise RuntimeError('unsupported 9Router compose file')
                casaos.extract(member, path=root, filter='data')
        compose_dir = root / 'apps/9router'
        env_file = root / 'AppData/9router/9router.env'
        if not (compose_dir/'docker-compose.yml').is_file() or not (compose_dir/'.env').is_file() or not env_file.is_file():
            raise RuntimeError('9Router backup configuration missing')
        inspect = guest('env', 'NINE_ROUTER_ENV_FILE='+str(env_file), 'docker', 'compose',
                        '-f', str(compose_dir/'docker-compose.yml'), '--env-file', str(compose_dir/'.env'),
                        'config', '--format', 'json', capture_output=True, text=True, timeout=30)
        service = json.loads(inspect.stdout)['services']['9router']
        mounts = service.get('volumes', [])
        args_mount = []
        for mount in mounts:
            source = mount.get('source', '')
            prefix = '/DATA/AppData/9router/'
            if mount.get('type') != 'bind' or not source.startswith(prefix):
                raise RuntimeError('9Router has an unexpected production mount')
            local = root / 'AppData/9router' / source[len(prefix):]
            if not local.exists() or local.is_symlink():
                raise RuntimeError('9Router backup mount missing')
            args_mount += ['--mount', 'type=bind,source='+str(local)+',destination='+mount['target']]
        restored_env = root / 'restore.env'
        environment = service.get('environment', {})
        if not isinstance(environment, dict):
            raise RuntimeError('unexpected 9Router environment')
        with restored_env.open('w') as handle:
            os.chmod(restored_env, 0o600)
            for key, value in environment.items():
                if value is None or '\n' in str(value) or '=' in key:
                    raise RuntimeError('unsupported 9Router environment entry')
                handle.write(str(key)+'='+str(value)+'\n')
        try:
            guest('docker', 'run', '-d', '--network', 'none', '--memory', '512m', '--cpus', '0.5',
                  '--name', name, '--env-file', str(restored_env), *args_mount, image,
                  stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, timeout=30)
            started = True
            check = ('fetch("http://localhost:20128/api/health").then(r=>process.exit(r.ok?0:1))'
                     '.catch(()=>process.exit(1))')
            for _ in range(90):
                result = subprocess.run(ORB + ['docker', 'exec', name, 'node', '-e', check],
                                        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
                if result.returncode == 0:
                    print('RESTORE_9ROUTER_HEALTH=passed', flush=True)
                    break
                running = subprocess.run(ORB + ['docker', 'inspect', name, '--format', '{{.State.Running}}'],
                                         capture_output=True, text=True, timeout=10)
                if running.returncode or running.stdout.strip() != 'true':
                    logs = subprocess.run(ORB + ['docker', 'logs', '--tail', '100', name],
                                          capture_output=True, text=True, timeout=15)
                    text = (logs.stdout + logs.stderr).lower()
                    categories = [label for label, markers in {
                        'filesystem': ('permission denied', 'eacces', 'enoent', 'no such file or directory'),
                        'sqlite': ('sqlite', 'database is locked', 'readonly database'),
                        'missing_config': ('required environment', 'missing environment', 'missing secret'),
                        'network': ('econnrefused', 'enetunreach'),
                        'memory': ('out of memory', 'heap out of memory'),
                        'module': ('cannot find module', 'module_not_found'),
                    }.items() if any(marker in text for marker in markers)]
                    print('RESTORE_9ROUTER_DIAGNOSTIC=' + ','.join(categories or ['unclassified']), flush=True)
                    raise RuntimeError('isolated 9Router exited before becoming healthy')
                time.sleep(1)
            else:
                raise RuntimeError('isolated 9Router did not become healthy')
        finally:
            if started:
                result = subprocess.run(ORB + ['docker', 'rm', '-fv', name], stdout=subprocess.DEVNULL,
                                        stderr=subprocess.DEVNULL, timeout=30)
                if result.returncode:
                    print('RESTORE_9ROUTER_CLEANUP=failed resource=' + name, flush=True)
                    raise SystemExit(1)
                print('RESTORE_9ROUTER_CLEANUP=passed', flush=True)


if __name__ == '__main__':
    main()
