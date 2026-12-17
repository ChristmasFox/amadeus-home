import hmac
import json
import runpy
import subprocess
import tempfile
from pathlib import Path
from unittest.mock import patch

scripts = Path(__file__).resolve().parent
hook = runpy.run_path(str(scripts / "lab-ci-webhook.py"))
key = bytes(range(32))
repo = dict(id=1357965943, full_name="ChristmasFox/amadeus-home")
run = dict(workflow_id=385519791, head_branch="main", event="push", conclusion="success",
           actor=dict(id=68337739), triggering_actor=dict(id=68337739),
           head_repository=repo, id=123, run_attempt=2, head_sha="a" * 40)
payload = dict(repository=repo, action="completed", workflow_run=run)


def check(data, event="workflow_run", tamper=False):
    body = json.dumps(data).encode()
    signature = "sha256=" + hmac.digest(key, body, "sha256").hex()
    status, delivery = hook["classify"](body + (b" " if tamper else b""), signature, event, key)
    return hook["dispatch"](delivery) if delivery else status


assert check(payload, tamper=True) == 403
assert check(dict(repository=repo), "ping") == 200
assert check(dict(payload, action="requested")) == 204
assert check(dict(payload, repository=dict(repo, full_name="other"))) == 403
assert check(dict(payload, repository=dict(repo, id=1))) == 403
for overrides in (dict(actor=dict(id=2)), dict(triggering_actor=dict(id=2)), dict(head_branch="other"), dict(workflow_id=1), dict(event="workflow_dispatch"),
                  dict(conclusion="cancelled"), dict(head_repository=dict(id=2))):
    assert check(dict(payload, workflow_run=dict(run, **overrides))) == 204
assert check(dict(payload, workflow_run=dict(run, head_sha="invalid"))) == 400
failure = dict(payload, workflow_run=dict(run, conclusion="failure", html_url="UNTRUSTED"))
with patch.object(subprocess, "run") as forward:
    forward.side_effect = subprocess.TimeoutExpired("gh", 7)
    assert check(failure) == 503
    forward.side_effect = subprocess.CalledProcessError(1, "gh")
    assert check(failure) == 503
    forward.side_effect = None
    assert check(failure) == 202
    assert check(failure) == 202
    assert forward.call_count == 3
    forward.assert_called_with([
        "gh", "workflow", "run", "deploy.yml", "--repo", "ChristmasFox/amadeus-ops", "--ref", "main",
        "-f", "sha=" + run["head_sha"], "-f", "run_id=123",
    ], check=True, timeout=7, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    assert check(dict(payload, workflow_run=dict(run, conclusion="timed_out", run_attempt=3))) == 202
    assert check(dict(payload, workflow_run=dict(run, run_attempt=4))) == 202
    assert check(dict(payload, workflow_run=dict(run, id=124))) == 202
    assert forward.call_count == 6

with tempfile.TemporaryDirectory() as directory:
    root = Path(directory)
    real_run = subprocess.run

    def local_outbox(args, **kwargs):
        assert args[args.index("--remote-machine") + 1] == "nyannyan"
        args = args.copy()
        i = args.index("--remote-machine")
        del args[i:i + 2]
        args[args.index("--outbox-dir") + 1] = str(root / "outbox")
        return real_run(args, **kwargs)

    with patch.object(subprocess, "run", local_outbox):
        for attempt, conclusion in [(2, "failure"), (2, "failure"), (3, "timed_out")]:
            hook["notify_owner"](hook["Delivery"](123, attempt, run["head_sha"], conclusion))
    events = [json.loads(p.read_text()) for p in (root / "outbox").glob("*.pending.json")]
    assert len(events) == 2
    assert {e["eventKey"] for e in events} == {"lab-ci:123:2", "lab-ci:123:3"}
    for e in events:
        assert e["source"] == "amadeus-release" and e["theme"] == "worldline_divergence"
        assert e["significance"] == "major" and e["severity"] == "error"
        assert "UNTRUSTED" not in str(e)
        assert "https://github.com/ChristmasFox/amadeus-home/actions/runs/123" in e["summary"]
print("LAB_CI_WEBHOOK_TEST=passed")
