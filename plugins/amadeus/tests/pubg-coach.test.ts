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
  verdict = 'unknown';
  const disputed = { text: '都死在圈外。' };
  const review = { approved: false, checks: ['死亡地点未知'] };
  outputs.push(disputed, review, draft, { approved: true, checks: ['仅建议'] });
  assert.equal(await dailyCoach({}), text);
  outputs.push(disputed, review, disputed, review, draft);
  assert.equal(await dailyCoach({}), undefined);
  assert.equal(outputs.length, 1);
});

test('mobile reaction audit receives its own card and requires an explicit supported result', async t => {
  const previous = process.env.OPENCLAW_9ROUTER_API_KEY;
  process.env.OPENCLAW_9ROUTER_API_KEY = 'fixture';
  t.after(() => {
    if (previous === undefined) delete process.env.OPENCLAW_9ROUTER_API_KEY;
    else process.env.OPENCLAW_9ROUTER_API_KEY = previous;
  });
  const card = 'Player_a 🎯 破点王';
  const results = [{approved:true, reason:'称号对应'}, {approved:false, reason:'称号不匹配'}, {},
    { approved: false, reason: '仅第一句可用', excerpt: 'Player_a 是破点王。' },
    { approved: false, reason: '改写无效', excerpt: '凭空补写的句子。' }];
  const inputs: string[] = [];
  t.mock.method(globalThis,'fetch', async (_url: string, init: RequestInit) => {
    inputs.push(JSON.parse(JSON.parse(String(init.body)).messages[1].content).card);
    return Response.json({choices:[{message:{content:JSON.stringify(results.shift())}}]});
  });
  const boundary = registerDeliveryBoundary({ on() {}, config: {}, logger: { info() {}, warn() {} } } as never);
  const audit = (draft:string) => boundary.reviewPubgCommentary({card,draft,damage:false,players:[['Player_a',['破点王']]]});
  assert.equal(await audit('Player_a 居然是破点王……'), true);
  assert.equal(await audit('Player_b 是破点王'), false);
  assert.equal(await audit('Player_a 是破点王'), false);
  assert.deepEqual(await audit('Player_a 是破点王。Player_b 也是。'), { excerpt: 'Player_a 是破点王。' });
  assert.equal(await audit('只有原文可用。'), false);
  assert.deepEqual(inputs, Array(5).fill(card));
});
