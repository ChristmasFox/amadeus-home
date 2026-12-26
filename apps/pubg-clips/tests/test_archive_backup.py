import os
import subprocess
import tempfile
import unittest
from pathlib import Path


class IncrementalBackupTest(unittest.TestCase):
    def test_seed_change_loss_and_failure(self):
        script = Path(__file__).resolve().parents[3] / "scripts/backup-pubg-telemetry-archive.sh"
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            src, dst, state = (root / part for part in ("source", "target", "state"))
            env = dict(os.environ, PUBG_TELEMETRY_ARCHIVE_DIR=str(src),
                       PUBG_TELEMETRY_ARCHIVE_BACKUP_DIR=str(dst), PUBG_INTELLIGENCE_STATE_DIR=str(state))

            def run(*args, ok=True):
                result = subprocess.run(["bash", str(script), *args], env=env, capture_output=True, text=True)
                self.assertEqual(result.returncode == 0, ok, result.stderr)
                return result.stdout

            (src / "match").mkdir(parents=True)
            raw = Path("match/1.json.gz")
            manifest = Path("match/manifest.json")
            (src / raw).write_bytes(b"payload")
            (src / manifest).write_bytes(b"v1")
            self.assertIn("checked=2", run())
            self.assertFalse(dst.exists() or state.exists())
            self.assertIn("checked=2", run("--apply"))
            self.assertIn("checked=0", run("--apply"))
            (src / manifest).write_bytes(b"v2")
            self.assertIn("checked=1", run("--apply"))
            self.assertEqual((dst / manifest).read_bytes(), b"v2")
            (dst / raw).unlink()
            self.assertIn("payloads_to_copy=1", run("--full", "--apply"))
            index = state / "archive-backup-index.json"
            index.write_text("bad")
            self.assertIn("checked=2", run("--apply"))
            prior = index.read_bytes()
            (src / raw).write_bytes(b"modified")
            run("--apply", ok=False)
            self.assertEqual(index.read_bytes(), prior)
            self.assertEqual((dst / raw).read_bytes(), b"payload")
