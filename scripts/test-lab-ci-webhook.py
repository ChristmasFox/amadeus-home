import hmac
import json
import runpy
from pathlib import Path

classify = runpy.run_path(str(Path(__file__).with_name("lab-ci-webhook.py")))["classify"]
key = bytes(range(32))
repo = dict(id=1, full_name="ChristmasFox/amadeus-home")
run = dict(workflow_id=385519791, head_branch="main", event="push", conclusion="success",
           head_repository=repo, id=123, run_attempt=2)
payload = dict(repository=repo, action="completed", workflow_run=run)


def check(data, event="workflow_run", tamper=False):
    body = json.dumps(data).encode()
    signature = "sha256=" + hmac.digest(key, body, "sha256").hex()
    return classify(body + (b" " if tamper else b""), signature, event, key)


assert check(payload) == (202, (123, 2))
assert check(payload, tamper=True) == (403, None)
assert check(dict(repository=repo), "ping") == (200, None)
assert check(dict(payload, action="requested")) == (204, None)
assert check(dict(payload, repository=dict(repo, full_name="other"))) == (403, None)
for overrides in (dict(head_branch="other"), dict(workflow_id=1), dict(event="workflow_dispatch"),
                  dict(conclusion="failure"), dict(conclusion="cancelled"), dict(head_repository=dict(id=2))):
    assert check(dict(payload, workflow_run=dict(run, **overrides))) == (204, None)
print("LAB_CI_WEBHOOK_TEST=passed")
