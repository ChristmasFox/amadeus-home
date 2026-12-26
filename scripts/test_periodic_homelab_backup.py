import importlib.util
import json
import os
from pathlib import Path
import sqlite3
import subprocess
import tempfile
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location('periodic_backup', Path(__file__).with_name('periodic-homelab-backup.py'))
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)


class SnapshotTest(unittest.TestCase):
    @unittest.skipUnless(Path(module.RESTIC).is_file(), 'Restic not installed')
    def test_encrypted_snapshots_reuse_packs_and_restore(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            password = root/'password'
            password.write_text(os.urandom(32).hex())
            password.chmod(0o600)
            repo = root/'repo'
            cmd = [module.RESTIC, '-p', str(password), '-r', str(repo)]
            subprocess.run([*cmd, 'init', '--repository-version', '2'], check=True, capture_output=True)
            raw = root/'bundle.tar'
            raw.write_bytes(os.urandom(2 << 20))
            module.snapshot(raw, repo, password)
            first = set((repo/'data').glob('??/*'))
            self.assertTrue(first)
            module.snapshot(raw, repo, password)
            # The second snapshot may add a small tree pack for the new timestamp.
            second = set((repo/'data').glob('??/*'))
            self.assertTrue(first <= second)
            self.assertLess(sum(p.stat().st_size for p in second - first), 65536)
            restored = subprocess.check_output([*cmd, 'dump', 'latest', '/bundle.tar'])
            self.assertEqual(restored, raw.read_bytes())
            password.chmod(0o644)
            with self.assertRaises(RuntimeError):
                module.snapshot(raw, repo, password)

    def test_failed_run_preserves_last_success_and_reports_failure(self):
        with tempfile.TemporaryDirectory() as tmp:
            state = Path(tmp)
            (state/'status.json').write_text(json.dumps({'last_success': 100, 'last_run': 100, 'exit_code': 0}))
            with patch.object(module, 'STATE_DIR', state), patch.object(module, 'run', side_effect=RuntimeError('failed')), \
                 patch.object(module, 'push_metrics') as push, patch('sys.argv', ['backup', '--run']):
                with self.assertRaises(RuntimeError):
                    module.main()
            result = json.loads((state/'status.json').read_text())
            self.assertEqual(result['last_success'], 100)
            self.assertEqual(result['exit_code'], 1)
            push.assert_called_once()

    def test_guest_snapshots_sqlite_and_postgres_and_skips_historical_backups(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            base = root/'AppData'
            for name in ('openclaw/config','openclaw/data','openclaw/workspace','openclaw/notifications',
                         'openclaw/secrets','9router','immich','emby','qbittorrent','filebrowser','xiaoya','aria2'):
                (base/name).mkdir(parents=True)
            db = base/'openclaw/data/active.sqlite'
            with sqlite3.connect(db) as conn:
                conn.execute('create table records (value text)')
                conn.execute("insert into records values ('saved')")
            (base/'openclaw/data/backups').mkdir()
            (base/'openclaw/data/backups/invalid.sqlite').write_text('not a database')
            bolt = base/'filebrowser/volumes/database/filebrowser.db'
            bolt.parent.mkdir(parents=True)
            bolt.write_bytes(b'bolt fixture')
            binary = root/'bin'
            binary.mkdir()
            docker = binary/'docker'
            docker.write_text('#!/bin/sh\ncase "$*" in *pg_dump*) printf fixture-dump;; *pg_restore*) cat >/dev/null;; *inspect*) printf fixture-image;; *run*) exit 0;; *) exit 1;; esac\n')
            docker.chmod(0o755)
            cp = binary/'cp'
            cp.write_text('#!/bin/sh\nshift; shift; exec /bin/cp "$@"\n')
            cp.chmod(0o755)
            source = module.GUEST.replace("base=pathlib.Path('/DATA/AppData')", 'base=pathlib.Path('+repr(str(base))+')')
            source = source.replace("dir='/DATA'", 'dir='+repr(str(root)))
            env = {**os.environ, 'PATH': str(binary)+':'+os.environ['PATH']}
            result = subprocess.run(['python3','-c',source],text=True,capture_output=True,env=env,check=True)
            lines = result.stdout.splitlines()
            self.assertEqual(lines[1], 'SNAPSHOTS_VERIFIED')
            stage = Path(lines[0])
            with sqlite3.connect(stage/'sqlite/openclaw/data/active.sqlite') as conn:
                self.assertEqual(conn.execute('select value from records').fetchone()[0], 'saved')
            self.assertFalse((stage/'sqlite/openclaw/data/backups').exists())
            self.assertEqual((stage/'immich-postgres.dump').read_bytes(), b'fixture-dump')
            self.assertEqual((stage/'bolt/filebrowser/volumes/database/filebrowser.db').read_bytes(), b'bolt fixture')


class DailyBackupTest(unittest.TestCase):
    def test_sunday_slots_and_independent_status(self):
        sunday = module.dt.datetime(2026, 12, 20, 4, 20)
        with tempfile.TemporaryDirectory() as tmp, patch.object(module, 'STATE_DIR', Path(tmp)):
            self.assertTrue(module.due(sunday, True))
            self.assertFalse(module.due(sunday, False))
            (Path(tmp)/'status.json').write_text(json.dumps({'last_run': sunday.timestamp()}))
            later = sunday.replace(hour=8, minute=35)
            self.assertFalse(module.due(later, True))
            self.assertTrue(module.due(later, False))
            (Path(tmp)/'bitwarden.json').write_text(json.dumps({'last_run': later.timestamp()}))
            self.assertFalse(module.due(later, False))
            (Path(tmp)/'bitwarden.json').write_text(json.dumps({'last_run': later.timestamp(), 'exit_code': 1}))
            self.assertTrue(module.due(later, False))
            self.assertTrue(module.due(later+module.dt.timedelta(days=1), False))

    def test_replica_catches_up_and_rejects_conflicts(self):
        with tempfile.TemporaryDirectory() as tmp, patch.object(module,'STATE_DIR',Path(tmp)), \
             patch.object(module,'ROOT',Path(tmp)/'weekly'), patch.object(Path,'is_mount',return_value=True):
            src = Path(tmp)/'daily/bitwarden-test.tar.age'
            src.parent.mkdir()
            src.write_bytes(b'archive')
            module.replicate()
            module.replicate()
            dest = Path(tmp)/'bitwarden'/src.name
            self.assertEqual(dest.read_bytes(), b'archive')
            dest.write_bytes(b'other')
            with self.assertRaises(RuntimeError):
                module.replicate()
            self.assertEqual(dest.read_bytes(), b'other')

    def test_incremental_replication_and_recovery(self):
        with tempfile.TemporaryDirectory() as tmp, patch.object(module, 'STATE_DIR', Path(tmp)), \
             patch.object(module, 'ROOT', Path(tmp)/'weekly'), patch.object(Path, 'is_mount', return_value=True):
            src = Path(tmp)/'daily/bitwarden-a.tar.age'
            dest = Path(tmp)/'bitwarden'/src.name
            index = Path(tmp)/'bitwarden-replicas.json'
            src.parent.mkdir()
            src.write_bytes(b'first')
            module.replicate()
            with patch.object(module, 'verify_copy', wraps=module.verify_copy) as verify:
                module.replicate()
                verify.assert_not_called()
                module.replicate(full=True)
                verify.assert_called_once_with(src, dest)
                verify.reset_mock()
                index.write_text('broken')
                module.replicate()
                verify.assert_called_once_with(src, dest)
            dest.unlink()
            module.replicate()
            self.assertEqual(dest.read_bytes(), b'first')
            previous = index.read_bytes()
            stamp = dest.stat()
            dest.write_bytes(b'other')
            os.utime(dest, ns=(stamp.st_atime_ns, stamp.st_mtime_ns))
            with self.assertRaises(RuntimeError):
                module.replicate()
            self.assertEqual(index.read_bytes(), previous)
            self.assertEqual(dest.read_bytes(), b'other')
            dest.unlink()
            dest.symlink_to(src)
            with self.assertRaises(RuntimeError):
                module.replicate()

    def test_metrics_remain_separate(self):
        with tempfile.TemporaryDirectory() as tmp, patch.object(module,'STATE_DIR',Path(tmp)), patch.object(module,'command') as send:
            for name, code in [('status',0), ('bitwarden',1)]:
                (Path(tmp)/(name+'.json')).write_text(json.dumps({'last_run':100,'exit_code':code}))
            module.push_metrics()
            data = send.call_args.kwargs['input']
            self.assertIn('amadeus_job_exit_code{job="full-homelab-backup"} 0',data)
            self.assertIn('amadeus_job_exit_code{job="bitwarden-backup"} 1',data)


if __name__ == '__main__':
    unittest.main()
