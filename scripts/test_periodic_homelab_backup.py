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


if __name__ == '__main__':
    unittest.main()
