import assert from 'node:assert/strict';
import test from 'node:test';
import type { OpenClawPluginApi } from 'openclaw/plugin-sdk/core';
import { registerAnimation } from '../src/animation.js';
import { deliveryRuns } from '../src/delivery-runs.js';
import { takeAnimationAsset } from '../src/animation-assets.js';

type Tool = { execute(id: string, input: unknown): Promise<{ details: { status: string } }> };
type Factory = (context: { sessionKey: string }) => Tool | null;
function instance(render: () => Promise<Buffer>) {
  let factory!: Factory;
  let after!: (event: object, context: object) => void;
  registerAnimation({
    on(event: string, fn: typeof after) { if (event === 'after_tool_call') after = fn; },
    registerTool(value: Factory) { factory = value; },
    logger: { info() {}, warn() {} },
  } as unknown as OpenClawPluginApi, render);
  return { factory, after };
}
function toolFor(render: () => Promise<Buffer>) {
  const { factory } = instance(async () => { throw Error('worker must not render'); });
  const { after } = instance(render);
  return (sessionKey: string) => {
    const tool = factory({ sessionKey });
    if (!tool) return null;
    return { async execute(id: string, input: unknown, runId = deliveryRuns.runIdFor(sessionKey)) {
      const result = await tool.execute(id, input);
      after({ toolName: 'amadeus_animation', toolCallId: id, runId, params: input, result }, { sessionKey });
      return result;
    } };
  };
}
const params = { template: 'chase', subject: '🐈', prop: '🐟', start: '等等我', end: '开饭！' };
const mp4 = Buffer.from('0000ftypisom0000');
const run = { sessionKey: 'agent:main:whatsapp:group:demo', channel: 'whatsapp', origin: 'external_user' } as const;

test('one animation per WhatsApp turn including parallel and sequential retries', async () => {
  let count = 0;
  const factory = toolFor(async () => { count++; return mp4; });
  assert.equal(factory('agent:main:telegram:group:test'), null);
  assert.equal(factory('agent:okabe:whatsapp:group:test'), null);
  const tool = factory(run.sessionKey)!;
  const runId = 'animation-tool';
  deliveryRuns.start({ ...run, runId });
  assert.equal((await tool.execute('late', params, 'earlier')).details.status, 'queued');
  const execute = () => tool.execute('call', params);
  await Promise.all([execute(), execute()]);
  assert.equal((await execute()).details.status, 'queued');
  assert.equal(count, 1);
  const envelope = await deliveryRuns.prepare(runId, JSON.stringify({version:2, silent:false, parts:[{kind:'text',text:'好啦！'}]}));
  assert.deepEqual(envelope.parts.map(p => p.kind), ['text', 'attachment']);
  const part = envelope.parts[1]!;
  assert.ok(part.kind === 'attachment');
  assert.deepEqual(takeAnimationAsset(runId, part).bytes, mp4);
});

test('rejects bad inputs and internal turns before rendering', async () => {
  let count = 0;
  const tool = toolFor(async () => { count++; return mp4; })('agent:main:whatsapp:direct:fixture')!;
  for (const bad of [{seconds:11},{seconds:1},{seconds:3.4},{subject:'file'},{template:'exec'},{end:'\n'}]) {
    assert.equal((await tool.execute('bad', { ...params, ...bad })).details.status, 'invalid_animation_parameters');
  }
  deliveryRuns.start({ ...run, sessionKey:'agent:main:whatsapp:direct:fixture', runId:'internal', origin:'cron' });
  assert.equal((await tool.execute('job', params)).details.status, 'queued');
  assert.equal(count, 0);
});

test('expired turn cannot attach to the next conversation turn', async () => {
  deliveryRuns.start({ ...run, runId:'old' });
  const tool = toolFor(async () => {
    deliveryRuns.start({ ...run, runId:'new' });
    return mp4;
  })(run.sessionKey)!;
  assert.equal((await tool.execute('expired', params)).details.status, 'queued');
  for (const id of ['old', 'new']) {
    const envelope = await deliveryRuns.prepare(id, reply);
    assert.deepEqual(envelope.parts.map(part => part.kind), ['text']);
  }
});

const reply = JSON.stringify({ version: 2, silent: false, parts: [{ kind: 'text', text: '开饭！' }] });

test('gateway awaits render and replaces the caption on failure without retrying', async () => {
  let calls = 0;
  const { after } = instance(async () => {
    calls++;
    await new Promise(resolve => setImmediate(resolve));
    throw Error('renderer unavailable');
  });
  const runId = 'render-failure';
  deliveryRuns.start({ ...run, runId });
  const event = { toolName: 'amadeus_animation', params, result: { details: { status: 'queued' } } };
  after({ ...event, error: 'failed' }, { runId });
  after(event, { runId, sessionKey: 'wrong-session' });
  after({ ...event, runId: 'stale' }, { runId });
  after({ ...event, params: { ...params, seconds: 60 } }, { runId });
  assert.equal(calls, 0);
  after(event, { runId });
  const envelope = await deliveryRuns.prepare(runId, reply);
  assert.deepEqual(envelope.parts, [{ kind: 'text', text: '这次动画没做成，稍后再试一下吧。' }]);
  after(event, { runId });
  assert.equal(calls, 1);
});
