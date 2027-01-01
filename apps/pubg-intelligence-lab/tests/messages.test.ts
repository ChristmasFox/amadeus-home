import assert from 'node:assert/strict';
import test from 'node:test';
import { researchRecoveryMessage } from '../src/server/messages.js';

test('evidence validation failure gives an actionable user-facing recovery message', () => {
  const message = researchRecoveryMessage('invalid_grounded_output');
  assert.match(message ?? '', /已保留通过校验的结论/u);
  assert.match(message ?? '', /缺少可核验的比赛或事件依据/u);
  assert.doesNotMatch(message ?? '', /已丢弃|恐吓/u);
  assert.equal(researchRecoveryMessage(null), null);
});
