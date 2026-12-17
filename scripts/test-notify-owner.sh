#!/usr/bin/env bash
set -Eeuo pipefail

ROOT_DIR="$(CDPATH= cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
fixture="$(mktemp -d "${TMPDIR:-/tmp}/amadeus-owner-notify-test.XXXXXX")"
trap 'rm -rf "$fixture"' EXIT

event_key='amadeus-release:test-notify-owner'
bash "$ROOT_DIR/scripts/notify-owner.sh" \
  --outbox-dir "$fixture" \
  --event-key "$event_key" \
  --source amadeus-release \
  --headline 'Amadeus test · 世界线收束' \
  --summary 'structured deployment notification test' \
  --severity success \
  --significance major \
  --theme worldline_convergence \
  --fact-label 版本 \
  --fact-value 1.4.2 \
  --worldline-closing

event_id="$(printf '%s' "$event_key" | shasum -a 256 | cut -c1-40)"
pending="$fixture/$event_id.pending.json"
test -f "$pending"
python3 - "$pending" <<'PY'
import json
import sys
from pathlib import Path

event = json.loads(Path(sys.argv[1]).read_text())
assert event['type'] == 'owner_notification'
assert event['eventType'] == 'amadeus-release'
assert event['severity'] == 'success'
assert event['significance'] == 'major'
assert event['theme'] == 'worldline_convergence'
assert event['worldLineClosing'] is True
assert event['facts'] == [{'label': '版本', 'value': '1.4.2', 'evidenceRefs': []}]
assert not event['summary'].endswith('El Psy Kongroo.')
PY

before="$(find "$fixture" -maxdepth 1 -type f -name '*.pending.json' | wc -l | tr -d ' ')"
bash "$ROOT_DIR/scripts/notify-owner.sh" \
  --outbox-dir "$fixture" \
  --event-key "$event_key" \
  --source amadeus-release \
  --headline 'Amadeus test · 世界线收束' \
  --summary 'structured deployment notification test' \
  --severity success \
  --significance major \
  --theme worldline_convergence \
  --fact-label 版本 \
  --fact-value 1.4.2 \
  --worldline-closing
after="$(find "$fixture" -maxdepth 1 -type f -name '*.pending.json' | wc -l | tr -d ' ')"
[[ "$before" == 1 && "$after" == 1 ]]

gateway_owned="$fixture/$event_id.gateway-owned.pending.json"
mv "$pending" "$gateway_owned"
bash "$ROOT_DIR/scripts/notify-owner.sh" \
  --outbox-dir "$fixture" \
  --event-key "$event_key" \
  --source amadeus-release \
  --headline 'Amadeus test' \
  --summary 'structured deployment notification test'
test -f "$gateway_owned"
test ! -e "$pending"

for event in agent-turn-complete agent-turn-failed agent-turn-cancelled; do
  OPENCLAW_REMOTE_MACHINE='' OWNER_NOTIFICATION_OUTBOX_DIR="$fixture/events" CODEX_NOTIFY_LOG_FILE="$fixture/codex.log" \
    bash "$ROOT_DIR/integrations/openclaw/codex-notify.sh" "{\"event\":\"$event\",\"cwd\":\"demo\",\"timestamp\":\"2026-01-01T00:00:00Z\"}"
done
probe=(bash "$ROOT_DIR/scripts/notify-owner.sh" --outbox-dir "$fixture/events" --source probe --summary test)
"${probe[@]}" --event-key probe:failed --severity critical
for option in --severity --significance; do
  rc=0
  "${probe[@]}" --event-key probe:invalid "$option" unknown 2>/dev/null || rc=$?
  [[ "$rc" == 2 ]]
done

python3 - "$fixture/events" <<'PY'
import json
import sys
from pathlib import Path

events = (json.loads(path.read_text()) for path in Path(sys.argv[1]).glob('*.pending.json'))
pending = {item['eventKey']: item for item in events}
assert len(pending) == 4
assert pending['probe:failed']['severity'] == 'error'
assert pending['probe:failed']['significance'] == 'critical'
for event, title, severity, status in [
    ('agent-turn-complete', 'Codex 完成', 'success', 'completed'),
    ('agent-turn-failed', 'Codex 失败', 'error', 'failed'),
    ('agent-turn-cancelled', 'Codex 已取消', 'info', 'cancelled'),
]:
    item = pending[f'codex:{event}:demo:2026-01-01T00:00:00Z']
    assert (item['headline'], item['severity'], item['theme']) == (title, severity, 'worldline_observation')
    assert f'状态：{status}' in item['summary']
PY

sed -n '/^deploy_stage owner-notify$/,/^done$/p' "$ROOT_DIR/scripts/deploy-openclaw.sh" | grep -Fq -- '--severity success'
grep -Fq -- 'for owner_outbox in "$CHECKPOINT_DIR/owner-smoke" "$OPENCLAW_DATA_DIR/notifications"' "$ROOT_DIR/scripts/deploy-openclaw.sh"
grep -Fq -- 'Owner deployment notification remained pending after 30 seconds.' "$ROOT_DIR/scripts/deploy-openclaw.sh"

printf '%s\n' 'NOTIFY_OWNER_TEST=passed'
