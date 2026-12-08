#!/usr/bin/env bash
# scripts/test-obs-push-job-metric.sh
# Tests for obs-push-job-metric.sh, full-homelab-backup.sh metric hook,
# Jobs & Backups Grafana dashboard, and dead-man alerting rules.
set -euo pipefail

ROOT_DIR="$(CDPATH= cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
HELPER="$ROOT_DIR/scripts/obs-push-job-metric.sh"
BACKUP_SCRIPT="$ROOT_DIR/scripts/full-homelab-backup.sh"
DASHBOARD="$ROOT_DIR/infra/network-observatory/grafana/dashboards/jobs-and-backups.json"
ALERT_FILE="$ROOT_DIR/infra/network-observatory/grafana/provisioning/alerting/jobs-deadman.yaml"

TMP_ROOT="$(mktemp -d "${TMPDIR:-/tmp}/test-obs-push-job-metric.XXXXXX")"
trap 'rm -rf "$TMP_ROOT"' EXIT

pass() { printf 'PASS  %s\n' "$1"; }
fail() { printf 'FAIL  %s\n' "$1" >&2; exit 1; }

# 1. Syntax checks
bash -n "$HELPER" || fail "obs-push-job-metric.sh syntax"
bash -n "$BACKUP_SCRIPT" || fail "full-homelab-backup.sh syntax"
pass "shell syntax checks"

# 2. --dry-run success with --artifact-bytes
out_ok="$("$HELPER" --job full-homelab-backup --exit-code 0 --duration 42 --artifact-bytes 12345 --dry-run)"
printf '%s\n' "$out_ok" | grep -Eq '^amadeus_job_last_run_timestamp_seconds\{job="full-homelab-backup"\} [0-9]+$' \
  || fail "dry-run success missing last_run_timestamp_seconds"
printf '%s\n' "$out_ok" | grep -Eq '^amadeus_job_last_success_timestamp_seconds\{job="full-homelab-backup"\} [0-9]+$' \
  || fail "dry-run success missing last_success_timestamp_seconds"
printf '%s\n' "$out_ok" | grep -Fxq 'amadeus_job_duration_seconds{job="full-homelab-backup"} 42' \
  || fail "dry-run success missing duration_seconds"
printf '%s\n' "$out_ok" | grep -Fxq 'amadeus_job_exit_code{job="full-homelab-backup"} 0' \
  || fail "dry-run success missing exit_code"
printf '%s\n' "$out_ok" | grep -Fxq 'amadeus_backup_artifact_bytes{job="full-homelab-backup"} 12345' \
  || fail "dry-run success missing artifact_bytes"
pass "dry-run success payload includes last_success_timestamp_seconds and artifact_bytes"

# 3. --dry-run failure omits last_success_timestamp_seconds and optional artifact_bytes
out_fail="$("$HELPER" --job pubg-refresh --exit-code 1 --duration 7.5 --dry-run)"
printf '%s\n' "$out_fail" | grep -Eq '^amadeus_job_last_run_timestamp_seconds\{job="pubg-refresh"\} [0-9]+$' \
  || fail "dry-run failure missing last_run_timestamp_seconds"
printf '%s\n' "$out_fail" | grep -Fxq 'amadeus_job_duration_seconds{job="pubg-refresh"} 7.5' \
  || fail "dry-run failure missing duration_seconds"
printf '%s\n' "$out_fail" | grep -Fxq 'amadeus_job_exit_code{job="pubg-refresh"} 1' \
  || fail "dry-run failure missing exit_code"
if printf '%s\n' "$out_fail" | grep -q 'amadeus_job_last_success_timestamp_seconds'; then
  fail "dry-run failure must omit last_success_timestamp_seconds"
fi
if printf '%s\n' "$out_fail" | grep -q 'amadeus_backup_artifact_bytes'; then
  fail "dry-run failure without --artifact-bytes must omit artifact_bytes"
fi
pass "dry-run failure omits last_success_timestamp_seconds"

# 4. Invalid job name rejection
for bad_job in '' 'BadJob' '-leading-dash' 'job with spaces' '../escape' \
  'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'; do
  if "$HELPER" --job "$bad_job" --exit-code 0 --duration 1 --dry-run >/dev/null 2>&1; then
    fail "expected invalid job name to be rejected: $bad_job"
  fi
done
pass "invalid job names rejected"

# 5. Empty URL exits 0 silently
silent_err="$(OBS_JOB_METRICS_URL='' "$HELPER" --job noop-job --exit-code 0 --duration 1 2>&1)"
[[ -z "$silent_err" ]] || fail "empty URL should be silent, got: $silent_err"
pass "empty URL exits 0 silently"

# 6. Real HTTP POST against temporary Python loopback mock server
python3 - "$HELPER" "$BACKUP_SCRIPT" "$TMP_ROOT" << 'PY'
import http.server
import os
import socket
import subprocess
import sys
import threading
import time
from pathlib import Path

helper, backup_script, tmp_root = sys.argv[1:]
received = []

class Handler(http.server.BaseHTTPRequestHandler):
    def do_POST(self):
        length = int(self.headers.get("Content-Length", "0"))
        body = self.rfile.read(length).decode("utf-8")
        received.append((self.path, self.headers.get("Content-Type", ""), body))
        self.send_response(204)
        self.end_headers()

    def log_message(self, fmt, *args):
        pass

server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
port = server.server_address[1]
thread = threading.Thread(target=server.serve_forever, daemon=True)
thread.start()

try:
    url = f"http://127.0.0.1:{port}/api/v1/import/prometheus"
    t0 = time.monotonic()
    proc = subprocess.run(
        [helper, "--job", "vps_daily-report", "--exit-code", "0", "--duration", "3", "--artifact-bytes", "512", "--url", url],
        capture_output=True,
        text=True,
        check=True,
    )
    elapsed = time.monotonic() - t0
    assert proc.returncode == 0, proc.stderr
    assert len(received) == 1, f"expected 1 POST, got {len(received)}"
    path, ctype, body = received[0]
    assert path == "/api/v1/import/prometheus", f"unexpected path: {path}"
    assert "text/plain" in ctype, f"unexpected content-type: {ctype}"
    assert 'amadeus_job_last_run_timestamp_seconds{job="vps_daily-report"}' in body, body
    assert 'amadeus_job_last_success_timestamp_seconds{job="vps_daily-report"}' in body, body
    assert 'amadeus_job_duration_seconds{job="vps_daily-report"} 3' in body, body
    assert 'amadeus_job_exit_code{job="vps_daily-report"} 0' in body, body
    assert 'amadeus_backup_artifact_bytes{job="vps_daily-report"} 512' in body, body
    print(f"PASS  loopback HTTP POST received expected Prometheus body ({elapsed*1000:.1f}ms)")

    # 7. full-homelab-backup.sh --fixture posts metrics when OBS_JOB_METRICS_URL is set
    received.clear()
    env = os.environ.copy()
    env["OBS_JOB_METRICS_URL"] = url
    fixture_out = Path(tmp_root) / "fixture-backup"
    bproc = subprocess.run(
        ["bash", backup_script, "--fixture", "--output-dir", str(fixture_out)],
        capture_output=True,
        text=True,
        env=env,
        check=True,
    )
    assert len(received) == 1, f"expected 1 POST from fixture backup, got {len(received)}"
    _, _, bbody = received[0]
    assert 'amadeus_job_last_success_timestamp_seconds{job="full-homelab-backup"}' in bbody, bbody
    assert 'amadeus_job_exit_code{job="full-homelab-backup"} 0' in bbody, bbody
    bytes_lines = [l for l in bbody.splitlines() if l.startswith('amadeus_backup_artifact_bytes{job="full-homelab-backup"} ')]
    assert len(bytes_lines) == 1 and int(bytes_lines[0].split()[-1]) > 0, bbody
    print("PASS  full-homelab-backup.sh --fixture pushes job metrics when OBS_JOB_METRICS_URL is set")

    # 8. full-homelab-backup.sh --plan does NOT push metrics even when OBS_JOB_METRICS_URL is set
    received.clear()
    plan_out = Path(tmp_root) / "plan-backup"
    subprocess.run(
        ["bash", backup_script, "--plan", "--output-dir", str(plan_out)],
        capture_output=True,
        text=True,
        env=env,
        check=True,
    )
    assert len(received) == 0, f"plan mode should not push metrics, got {len(received)}"
    print("PASS  full-homelab-backup.sh --plan skips metric push")
finally:
    server.shutdown()
    server.server_close()

# 9. Fail-open behavior on closed port (refused)
sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
sock.bind(("127.0.0.1", 0))
closed_port = sock.getsockname()[1]
sock.close()

t0 = time.monotonic()
rproc = subprocess.run(
    [helper, "--job", "refused-job", "--exit-code", "0", "--duration", "1", "--url", f"http://127.0.0.1:{closed_port}/api/v1/import/prometheus"],
    capture_output=True,
    text=True,
)
refused_elapsed = time.monotonic() - t0
assert rproc.returncode == 0, f"expected fail-open exit 0, got {rproc.returncode}"
assert "warning:" in rproc.stderr, f"expected warning on stderr, got: {rproc.stderr!r}"
assert refused_elapsed <= 3.5, f"refused port took too long: {refused_elapsed:.2f}s"
print(f"PASS  fail-open on unreachable port ({refused_elapsed*1000:.1f}ms <= 3500ms)")

# 10. Fail-open behavior on hanging socket (blackhole) bounded <= 3.5s
hang_sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
hang_sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
hang_sock.bind(("127.0.0.1", 0))
hang_sock.listen(1)
hang_port = hang_sock.getsockname()[1]
accepted = []

def accept_and_hang():
    try:
        conn, _ = hang_sock.accept()
        accepted.append(conn)
        time.sleep(5)
    except OSError:
        pass

ht = threading.Thread(target=accept_and_hang, daemon=True)
ht.start()
try:
    t0 = time.monotonic()
    hproc = subprocess.run(
        [helper, "--job", "timeout-job", "--exit-code", "0", "--duration", "1", "--url", f"http://127.0.0.1:{hang_port}/api/v1/import/prometheus"],
        capture_output=True,
        text=True,
    )
    hang_elapsed = time.monotonic() - t0
    assert hproc.returncode == 0, f"expected fail-open exit 0 on timeout, got {hproc.returncode}"
    assert "warning:" in hproc.stderr, f"expected warning on stderr, got: {hproc.stderr!r}"
    assert hang_elapsed <= 3.5, f"hanging endpoint took too long: {hang_elapsed:.2f}s"
    print(f"PASS  fail-open on hanging endpoint bounded ({hang_elapsed:.2f}s <= 3.50s)")
finally:
    for c in accepted:
        c.close()
    hang_sock.close()
PY

# 11. Dashboard JSON and alerting YAML validation
python3 - "$DASHBOARD" "$ALERT_FILE" << 'PY'
import json
import sys
from pathlib import Path

dashboard_path, alert_path = map(Path, sys.argv[1:])

dashboard = json.loads(dashboard_path.read_text(encoding="utf-8"))
assert dashboard["schemaVersion"] == 39, dashboard["schemaVersion"]
assert dashboard["editable"] is False, dashboard["editable"]
assert dashboard["uid"] == "jobs-and-backups", dashboard["uid"]
assert dashboard["title"] == "Jobs & Backups", dashboard["title"]
assert dashboard["tags"] == ["ANO", "jobs", "backups"], dashboard["tags"]

panels = dashboard["panels"]
assert len(panels) >= 4, len(panels)
exprs = []
for panel in panels:
    assert panel["datasource"] == {"type": "prometheus", "uid": "ano-vm"}, panel
    assert len(panel["targets"]) >= 1, panel
    for target in panel["targets"]:
        assert target["datasource"] == {"type": "prometheus", "uid": "ano-vm"}, target
        exprs.append(target["expr"])

for expected in (
    "time() - amadeus_job_last_success_timestamp_seconds",
    "amadeus_job_exit_code",
    "amadeus_job_duration_seconds",
    "amadeus_backup_artifact_bytes",
):
    assert any(expected in expr for expr in exprs), f"missing query {expected} in {exprs}"

print("PASS  jobs-and-backups.json valid schema and all targets use ano-vm")

alert_text = alert_path.read_text(encoding="utf-8")
for required in (
    "apiVersion: 1",
    "title: BackupJobStale",
    "title: ScheduledJobFailed",
    "datasourceUid: ano-vm",
    'time() - amadeus_job_last_success_timestamp_seconds{job="full-homelab-backup"}',
    "691200",
    "noDataState: Alerting",
    "amadeus_job_exit_code != 0",
):
    assert required in alert_text, f"missing {required!r} in {alert_path}"

try:
    import yaml  # type: ignore
    parsed = yaml.safe_load(alert_text)
    assert parsed["apiVersion"] == 1
    rules = parsed["groups"][0]["rules"]
    titles = [r["title"] for r in rules]
    assert titles == ["BackupJobStale", "ScheduledJobFailed"], titles
except ImportError:
    pass

print("PASS  jobs-deadman.yaml valid dead-man alerting rules")
PY

printf '\nAll obs-push-job-metric tests passed.\n'
