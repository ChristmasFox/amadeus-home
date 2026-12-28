import assert from 'node:assert/strict';
import test from 'node:test';
import { registerDeliveryBoundary } from '../src/delivery-boundary.js';

test('daily coaching audits uncertain drafts and drops rejection or unavailable output', async t => {
  const previous = process.env.OPENCLAW_9ROUTER_API_KEY;
  process.env.OPENCLAW_9ROUTER_API_KEY = 'fixture';
  t.after(() => {
    if (previous === undefined) delete process.env.OPENCLAW_9ROUTER_API_KEY;
    else process.env.OPENCLAW_9ROUTER_API_KEY = previous;
  });
  const text = '下把先确认队友能接枪。';
  const draft = { text };
  const outputs: object[] = [draft, { approved: true, checks: ['建议'] }, draft, { approved: false }, draft, {}];
  let verdict = 'unknown';
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    if (url.endsWith('/systemone')) return Response.json({ answers: verdict === 'unknown' ? {} : {
      supported: { type: 'choice', choice: 'no', probabilities: { no: 1, yes: 0 }, confidence: 1 },
    } });
    return Response.json({ choices: [{ message: { content: JSON.stringify(outputs.shift()) } }] });
  });
  const { dailyCoach } = registerDeliveryBoundary({ on() {}, config: {}, logger: { info() {}, warn() {} } } as never);
  assert.equal(await dailyCoach({}), text);
  assert.equal(await dailyCoach({}), undefined);
  verdict = 'no';
  assert.equal(await dailyCoach({}), undefined);
  assert.equal(outputs.length, 1);
  assert.equal(await dailyCoach({}), undefined);
});
