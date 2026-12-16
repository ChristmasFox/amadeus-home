"""Exercise the deployment guard using the real Node SQLite query and simulated Docker."""
from pathlib import Path
import sqlite3
import subprocess
import tempfile
import time

source = Path(__file__).with_name("deploy-openclaw.sh").read_text()
guard = source[source.index("whatsapp_switch_state()"):source.index("\ndeploy_stage switch")]
harness = r"""
set -eo pipefail
MACHINE=test
export OPENCLAW_STATE_DIR="$1"
fail() { exit 2; }
sleep() { SECONDS=2000; }
orb() {
  shift 4
  case "$2" in
    logs)
      if [[ -f "$1.fail" ]]; then return 1; fi
      cat docker.log
      ;;
    exec)
      if [[ "$3" == -i ]]; then
        shift 4
        "$@"
      else
        echo '{"tasks":[]}'
        if [[ -f race ]]; then echo '[whatsapp] Inbound message' >>docker.log; fi
      fi ;;
    *) exit 1 ;;
  esac
}
"""
with tempfile.TemporaryDirectory() as directory:
    root = Path(directory)
    state = root / "state"
    state.mkdir()
    log = root / "docker.log"
    log.touch()

    def check(idle):
        proc = subprocess.run(["bash", "-c", harness + guard, "test", directory],
                              cwd=root, capture_output=True, text=True, timeout=5)
        assert proc.returncode == (0 if idle else 2), proc
        assert ("DEPLOY_WHATSAPP=idle" in proc.stdout) == idle, proc
        assert "Inbound message" not in proc.stdout

    check(True)
    log.write_text("[whatsapp] Inbound message\n")
    check(False)
    log.write_text("")
    (root / "docker.fail").touch()
    check(False)
    (root / "docker.fail").unlink()
    db = sqlite3.connect(state / "wa-restart.sqlite")
    check(False)
    db.execute("create table turns(state text, updated integer)")
    for status, age, idle in [("ready", 60, False), ("running", 45, False),
                              ("sending", 15, False), ("sent", 1, False),
                              ("sent", 13, False), ("sent", 31, True), ("running", 1900, True)]:
        db.execute("delete from turns")
        db.execute("insert into turns values(?,?)", (status, int((time.time() - age) * 1000)))
        db.commit()
        check(idle)
    (root / "race").touch()
    check(False)
    db.close()
