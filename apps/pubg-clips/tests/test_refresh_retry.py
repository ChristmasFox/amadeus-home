import os
from pathlib import Path
import subprocess
import tempfile
import unittest


class SnapshotRetry(unittest.TestCase):
    def test_corrupt_transfer_is_retried_without_publishing(self):
        script = Path(__file__).resolve().parents[3] / "scripts/refresh-intelligence-snapshot.sh"
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            profile = root / "profile"
            profile.write_text("""
sleep() { echo "$1" >> "$INTELLIGENCE_LAB_STATE_DIR/delays"; }
orb() {
  case "$5" in
    python3) echo '{"sha256":"invalid"}' ;;
    cat) echo corrupted ;;
    rm) return 0 ;;
    *) return 4 ;;
  esac
}
""")
            env = dict(os.environ, AMADEUS_HOST_PROFILE=str(profile),
                       INTELLIGENCE_LAB_STATE_DIR=tmp, PUBG_SNAPSHOT_ATTEMPT="")
            result = subprocess.run(["/bin/bash", str(script), "--apply"], env=env,
                                    capture_output=True, text=True, timeout=10)
            self.assertNotEqual(result.returncode, 0)
            self.assertEqual(result.stderr.count("transfer_mismatch"), 4, result.stderr)
            self.assertEqual((root / "delays").read_text().splitlines(), ["60", "180", "300"])
            self.assertFalse((root / "snapshot.sqlite").exists())
            self.assertFalse((root / ".refresh.lock").exists())
