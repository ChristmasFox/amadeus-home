import hmac
import json
import os
import runpy
import shutil
import subprocess
import tempfile
from pathlib import Path
from unittest.mock import patch

scripts = Path(__file__).resolve().parent
hook = runpy.run_path(str(scripts / "lab-ci-webhook.py"))
key = bytes(range(32))
repo = dict(id=1, full_name="ChristmasFox/amadeus-home")
run = dict(workflow_id=385519791, head_branch="main", event="push", conclusion="success",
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
for overrides in (dict(head_branch="other"), dict(workflow_id=1), dict(event="workflow_dispatch"),
                  dict(conclusion="cancelled"), dict(head_repository=dict(id=2))):
    assert check(dict(payload, workflow_run=dict(run, **overrides))) == 204
assert check(dict(payload, workflow_run=dict(run, head_sha="invalid"))) == 400
assert hook["WAKE"].empty()

with tempfile.TemporaryDirectory() as directory:
    root = Path(directory)
    for name in ("bash", "python3"):
        (root / name).symlink_to(shutil.which(name))
    orb = root / "orb"
    orb.write_text("#!/bin/bash\nexit 1\n")
    orb.chmod(0o700)
    failure = dict(payload, workflow_run=dict(run, conclusion="failure", html_url="UNTRUSTED"))
    with patch.dict(os.environ, PATH=str(root)):
        assert check(failure, tamper=True) == 403
        assert check(failure) == 503

    real_run = subprocess.run

    def local_outbox(args, **kwargs):
        assert args[args.index("--remote-machine") + 1] == "nyannyan"
        args = args.copy()
        i = args.index("--remote-machine")
        del args[i:i + 2]
        args[args.index("--outbox-dir") + 1] = str(root / "outbox")
        return real_run(args, **kwargs)

    with patch.object(subprocess, "run", local_outbox):
        assert check(failure) == 202
        hook["SEEN"].clear()
        assert check(failure) == 202
        assert check(dict(payload, workflow_run=dict(run, conclusion="timed_out", run_attempt=3))) == 202
    events = [json.loads(p.read_text()) for p in (root / "outbox").glob("*.pending.json")]
    assert len(events) == 2
    assert {e["eventKey"] for e in events} == {"lab-ci:123:2", "lab-ci:123:3"}
    for e in events:
        assert e["source"] == "amadeus-release" and e["theme"] == "worldline_divergence"
        assert e["significance"] == "major" and e["severity"] == "error"
        assert "UNTRUSTED" not in str(e)
        assert "https://github.com/ChristmasFox/amadeus-home/actions/runs/123" in e["summary"]
    assert hook["WAKE"].empty()
assert check(dict(payload, workflow_run=dict(run, run_attempt=4))) == 202
assert hook["WAKE"].get_nowait()
print("LAB_CI_WEBHOOK_TEST=passed")
