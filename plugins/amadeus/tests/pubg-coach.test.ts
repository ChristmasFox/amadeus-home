import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { registerDeliveryBoundary } from '../src/delivery-boundary.js';

test('daily coaching writes once, resolves measured ratios and skips invalid references locally', async t => {
  const previous = process.env.OPENCLAW_9ROUTER_API_KEY;
  process.env.OPENCLAW_9ROUTER_API_KEY = 'fixture';
  t.after(() => {
    if (previous === undefined) delete process.env.OPENCLAW_9ROUTER_API_KEY;
    else process.env.OPENCLAW_9ROUTER_API_KEY = previous;
  });
  const recentOpenings = ['前次的开场', '同一个意思换种说法'];
  const facts = { recentOpenings, extra: [{ rows: [{ matched: 2, count: 7 }, { matched: 5, count: 1 }] }] };
  const outputs = [
    { text: '接枪呢？我看只有{{Q1R1}}。\n坏引用{{Q1R2}}\nhttps://bad.example\n我怀疑该换个角度了。' },
    { text: '错误{{Q2R1}}' }, {}, { text: '先报方向。' },
  ];
  const workspace = mkdtempSync(join(tmpdir(), 'daily-coach-'));
  t.after(() => rmSync(workspace, { recursive: true, force: true }));
  const soul = 'Kurisu fixture\n' + '言'.repeat(7000) + 'END-OF-PERSONA';
  writeFileSync(join(workspace, 'SOUL.md'), soul);
  const prompts: string[] = [];
  const requests: unknown[] = [];
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    const { messages } = JSON.parse(String(init.body));
    prompts.push(messages[0].content);
    requests.push(JSON.parse(messages[1].content));
    return Response.json({ choices: [{ message: { content: JSON.stringify(outputs.shift()) } }] });
  });
  const boundary = registerDeliveryBoundary({ on() {}, config: {agents: {defaults: {workspace}, entries: {main: {workspace}}}}, logger: { info() {}, warn() {} } } as never);
  assert.equal(await boundary.dailyCoach(facts), '接枪呢？我看只有2/7。\n\n我怀疑该换个角度了。');
  assert.equal(requests.length, 1);
  assert.ok(prompts[0]?.includes(soul));
  rmSync(join(workspace, 'SOUL.md'));
  assert.ok(prompts[0]?.includes('recentOpenings'));
  assert.ok(!prompts[0]?.includes('最不服'));
  assert.deepEqual(requests[0], {recentOpenings, extra: [{rows: [{matched: 2, count: 7, ratioRef: '{{Q1R1}}'}, {matched: 5, count: 1}]}]});
  assert.equal(await boundary.dailyCoach(facts), undefined);
  assert.equal(await boundary.dailyCoach(facts), undefined);
  assert.equal(await boundary.dailyCoach({}), '先报方向。');
  assert.equal(requests.length, 4);
  assert.equal(prompts[3]?.includes(soul), false);
});
