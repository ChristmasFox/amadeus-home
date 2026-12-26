import json
import os
import shutil
import sqlite3
import subprocess
import sys
import tempfile
import unittest
from datetime import UTC, datetime, timedelta
from pathlib import Path

from test_day import snapshot

from clips import day

APP = Path(__file__).resolve().parents[1]


class RefreshTest(unittest.TestCase):
    def test_private_collection_before_unchanged_return_and_isolated_failure(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            scripts = root / "scripts"
            scripts.mkdir()
            script = scripts / "refresh-intelligence-snapshot.sh"
            shutil.copyfile(APP.parents[1] / "scripts" / script.name, script)
            (root / "apps").mkdir()
            (root / "apps/pubg-clips").symlink_to(APP)
            (scripts / "host-profile.sh").write_text("""
amadeus_host_profile_load() {
  ORBSTACK_MACHINE=test
}
orb() {
  case "$5" in
    python3) python3 - "$7" "$ROOT/remote.sqlite" ;;
    cat) cat "$ROOT/remote.sqlite" ;;
    rm) return 0 ;;
    *) exit 2 ;;
  esac
}
""")
            state, source, dashboard = root / "state", root / "source.sqlite", root / "board"
            env = {
                "HOME": folder, "PATH": os.environ["PATH"], "PUBG_CLIPS_PYTHON": sys.executable,
                "PUBG_CLIPS_STATE_DIR": str(state), "PUBG_CLIPS_PLAYER_ID": "pilot",
                "INTELLIGENCE_LAB_SOURCE_DB": str(source), "INTELLIGENCE_LAB_STATE_DIR": str(dashboard),
            }

            def refresh():
                return subprocess.run(["bash", str(script), "--apply"], env=env,
                                      capture_output=True, text=True, check=True)

            now = datetime.now(UTC)
            target = (now.astimezone(day.SHANGHAI).date() - timedelta(days=1)).isoformat()
            snapshot(source, now - timedelta(microseconds=1))
            with sqlite3.connect(source) as db:
                db.execute("CREATE TABLE telemetry_features(feature_version text)")
            self.assertIn("SNAPSHOT=updated", refresh().stdout)
            with sqlite3.connect(state / "calendar.sqlite") as db:
                self.assertEqual(db.execute("SELECT day FROM days").fetchall(), [(target,)])
            original = (dashboard / "snapshot.sqlite").read_bytes()
            snapshot(source, now)
            self.assertIn("SNAPSHOT=unchanged", refresh().stdout)
            self.assertEqual((dashboard / "snapshot.sqlite").read_bytes(), original)
            verified = subprocess.run(
                [sys.executable, "-m", "clips.day", "verify", "--state", str(state),
                 "--archive", str(root / "archive"), "--day", target],
                cwd=APP, env=env, capture_output=True, text=True, check=True,
            )
            self.assertNotIn("pilot", verified.stdout)
            self.assertEqual(json.loads(verified.stdout)["status"], "empty")
            env["PUBG_CLIPS_PYTHON"] = "/missing"
            failure = refresh()
            self.assertIn("SNAPSHOT=unchanged", failure.stdout)
            self.assertIn("CALENDAR=failed", failure.stderr)
            del env["PUBG_CLIPS_STATE_DIR"]
            self.assertNotIn("CALENDAR", refresh().stderr)
