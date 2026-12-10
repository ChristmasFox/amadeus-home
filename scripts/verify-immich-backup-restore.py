#!/usr/bin/env python3
"""Restore an encrypted Immich dump into a disposable, network-isolated database."""
import argparse
from pathlib import Path
import subprocess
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
    parser.add_argument('--application', action='store_true', help='also start an isolated Immich server and Redis')
    parser.add_argument('--archive', type=Path, help='encrypted archive; defaults to latest')
    args = parser.parse_args()
    if args.application and not args.apply:
        parser.error('--application requires --apply')
    archives = sorted(BACKUPS.glob('*.tar.age')) if args.archive is None else [args.archive]
    if not archives or not archives[-1].is_file() or not KEY.is_file():
        raise SystemExit('backup archive or decryption key is unavailable')
    archive = archives[-1]
    image = guest('docker', 'inspect', 'immich-postgres', '--format', '{{.Image}}',
                  capture_output=True, text=True).stdout.strip()
    if not image.startswith('sha256:'):
        raise SystemExit('unexpected PostgreSQL image identity')
    print('RESTORE_MODE=' + ('isolated-apply' if args.apply else 'plan'), flush=True)
    print('RESTORE_ARCHIVE=' + str(archive), flush=True)
    if not args.apply:
        return
    name = 'amadeus-immich-restore-' + uuid.uuid4().hex
    started = False
    volumes = []
    network_created = False
    auxiliary = []
    try:
        if args.application:
            guest('docker', 'network', 'create', '--internal', '--label', 'amadeus.restore-test=temporary', name,
                  stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, timeout=30)
            network_created = True
        guest('docker', 'volume', 'create', '--label', 'amadeus.restore-test=temporary', name,
              stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, timeout=30)
        volumes.append(name)
        network = name if args.application else 'none'
        network_args = ['--network', network] + (['--network-alias', 'database'] if args.application else [])
        guest('docker', 'run', '-d', '--rm', *network_args, '--memory', '384m',
              '--cpus', '0.5', '--name', name, '-e', 'POSTGRES_HOST_AUTH_METHOD=trust',
              '-e', 'POSTGRES_USER=restorecheck', '-e', 'POSTGRES_DB=restorecheck',
              '--mount', 'type=volume,source='+name+',destination=/var/lib/postgresql/data', image,
              stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, timeout=30)
        started = True
        ready = False
        for _ in range(45):
            result = subprocess.run(ORB + ['docker', 'exec', name, 'pg_isready', '-U', 'restorecheck'],
                                    stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            if result.returncode == 0:
                ready = True
                break
            time.sleep(1)
        if not ready:
            raise RuntimeError('isolated database did not become ready')
        age = subprocess.Popen(['/opt/homebrew/bin/age', '-d', '-i', str(KEY), str(archive)],
                               stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
        tar = subprocess.Popen(['tar', '-xOf', '-', 'immich-postgres.dump'], stdin=age.stdout,
                               stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
        age.stdout.close()
        try:
            restored = subprocess.run(ORB + ['docker', 'exec', '-i', name, 'pg_restore',
                                             '--exit-on-error', '--no-owner', '--no-privileges',
                                             '-U', 'restorecheck', '-d', 'restorecheck'],
                                      stdin=tar.stdout, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE,
                                      timeout=900)
            tar.stdout.close()
            tar_result = tar.wait(timeout=30)
            age_result = age.wait(timeout=30)
        finally:
            tar.stdout.close()
            for process in (tar, age):
                if process.poll() is None:
                    process.kill()
                    process.wait()
        if restored.returncode or tar_result or age_result:
            # Database dumps can contain private identifiers in error messages.
            raise RuntimeError(f'restore failed: pg_restore={restored.returncode}, tar={tar_result}, age={age_result}')
        query = ('SELECT (SELECT count(*) FROM "user") > 0 AND '
                 '(SELECT count(*) FROM asset) >= 0 AND (SELECT count(*) FROM library) >= 0')
        check = guest('docker', 'exec', name, 'psql', '-U', 'restorecheck', '-d', 'restorecheck',
                      '-At', '-c', query, capture_output=True, text=True, timeout=30)
        if check.stdout.strip() != 't':
            raise RuntimeError('restored core tables failed validation')
        print('RESTORE_POSTGRES=passed', flush=True)
        print('RESTORE_CORE_TABLES=passed', flush=True)
        if args.application:
            redis_image = guest('docker', 'inspect', 'immich-redis', '--format', '{{.Image}}',
                                capture_output=True, text=True).stdout.strip()
            app_image = guest('docker', 'inspect', 'immich-server', '--format', '{{.Image}}',
                              capture_output=True, text=True).stdout.strip()
            if not all(x.startswith('sha256:') for x in (redis_image, app_image)):
                raise RuntimeError('unexpected application image identity')
            media = name + '-media'
            guest('docker', 'volume', 'create', '--label', 'amadeus.restore-test=temporary', media,
                  stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, timeout=30)
            volumes.append(media)
            guest('docker', 'run', '--rm', '--network', 'none', '--memory', '128m',
                  '--mount', 'type=volume,source='+media+',destination=/data', '--entrypoint', '/bin/sh',
                  app_image, '-c', 'for d in upload library thumbs encoded-video profile backups; do mkdir -p "/data/$d" && touch "/data/$d/.immich" || exit 1; done',
                  stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, timeout=30)
            redis = name + '-redis'
            app = name + '-app'
            guest('docker', 'run', '-d', '--network', name, '--network-alias', 'redis',
                  '--memory', '128m', '--cpus', '0.25', '--name', redis, redis_image,
                  'redis-server', '--save', '', '--appendonly', 'no', stdout=subprocess.DEVNULL,
                  stderr=subprocess.PIPE, timeout=30)
            auxiliary.append(redis)
            guest('docker', 'run', '-d', '--network', name, '--memory', '768m', '--cpus', '0.5',
                  '--name', app, '-e', 'DB_HOSTNAME=database', '-e', 'DB_USERNAME=restorecheck',
                  '-e', 'DB_PASSWORD=fixture', '-e', 'DB_DATABASE_NAME=restorecheck',
                  '-e', 'REDIS_HOSTNAME=redis',
                  '--mount', 'type=volume,source='+media+',destination=/data',
                  '--mount', 'type=volume,source='+media+',destination=/usr/src/app/upload',
                  app_image, stdout=subprocess.DEVNULL,
                  stderr=subprocess.PIPE, timeout=30)
            auxiliary.append(app)
            for _ in range(90):
                result = subprocess.run(ORB + ['docker', 'exec', app, 'immich-healthcheck'],
                                        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
                if result.returncode == 0:
                    break
                running = subprocess.run(ORB + ['docker', 'inspect', app, '--format', '{{.State.Running}}'],
                                         capture_output=True, text=True, timeout=15)
                if running.returncode or running.stdout.strip() != 'true':
                    break
                time.sleep(1)
            if result.returncode != 0:
                logs = subprocess.run(ORB + ['docker', 'logs', '--tail', '200', app],
                                      capture_output=True, text=True, timeout=15)
                text = (logs.stdout + logs.stderr).lower()
                categories = [name for name, markers in {
                    'database_connection': ('econnrefused', 'database connection', 'password authentication failed'),
                    'filesystem': ('permission denied', 'enoent', 'no such file or directory'),
                    'storage_marker': ('immich file', 'mount point', 'library folder', 'storage template'),
                    'migration': ('migration failed', 'migration error'),
                    'memory': ('out of memory', 'heap out of memory'),
                    'missing_marker': ('.immich', 'marker file'),
                    'upload_path': ('/usr/src/app/upload',),
                    'data_path': ('/data/',),
                    'module_missing': ('cannot find module', 'module_not_found'),
                    'connection_refused': ('econnrefused',),
                    'db_authentication': ('password authentication failed',),
                }.items() if any(marker in text for marker in markers)]
                state = subprocess.run(ORB + ['docker', 'inspect', app, '--format', '{{.State.Status}} oom={{.State.OOMKilled}}'],
                                       capture_output=True, text=True, timeout=15)
                print('RESTORE_IMMICH_DIAGNOSTIC=' + ','.join(categories or ['unclassified']) + ' state=' + state.stdout.strip(), flush=True)
                raise RuntimeError('isolated Immich application did not become healthy')
            print('RESTORE_IMMICH_APPLICATION_EMPTY_MEDIA=passed', flush=True)
    finally:
        cleanup_ok = True
        for container in reversed(auxiliary):
            exists = subprocess.run(ORB + ['docker', 'inspect', container],
                                    stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=30)
            if exists.returncode == 0:
                result = subprocess.run(ORB + ['docker', 'rm', '-fv', container],
                                        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=30)
                cleanup_ok = cleanup_ok and result.returncode == 0
        if started:
            exists = subprocess.run(ORB + ['docker', 'inspect', name],
                                    stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=30)
            if exists.returncode == 0:
                cleanup = subprocess.run(ORB + ['docker', 'rm', '-f', name],
                                         stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=30)
                cleanup_ok = cleanup.returncode == 0
        if cleanup_ok:
            for volume in reversed(volumes):
                cleanup = subprocess.run(ORB + ['docker', 'volume', 'rm', volume],
                                         stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=30)
                cleanup_ok = cleanup_ok and cleanup.returncode == 0
        if network_created and cleanup_ok:
            cleanup = subprocess.run(ORB + ['docker', 'network', 'rm', name],
                                     stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=30)
            cleanup_ok = cleanup.returncode == 0
        if not cleanup_ok:
            print('RESTORE_CLEANUP=failed resource=' + name, flush=True)
            raise SystemExit(1)
        print('RESTORE_CLEANUP=passed', flush=True)


if __name__ == '__main__':
    main()
