import assert from 'node:assert/strict';
import test from 'node:test';
import type { OpenClawPluginApi } from 'openclaw/plugin-sdk/core';
import { registerAnimation } from '../src/animation.js';
import { deliveryRuns } from '../src/delivery-runs.js';
import { takeAnimationAsset } from '../src/animation-assets.js';

type Tool = { execute(id: string, input: unknown): Promise<{ details: { status: string } }> };
type Factory = (context: { sessionKey: string }) => Tool | null;
function toolFor(render: () => Promise<Buffer>) {
  let factory!: Factory;
  let bind!: (event: object, context: object) => void;
  registerAnimation({
    on(_event: string, fn: typeof bind) { bind = fn; },
    registerTool(value: Factory) { factory = value; },
    logger: { info() {}, warn() {} },
  } as unknown as OpenClawPluginApi, render);
  return (sessionKey: string) => {
    const tool = factory({ sessionKey });
    if (!tool) return null;
    return { execute(id: string, input: unknown, runId = deliveryRuns.runIdFor(sessionKey)) {
      bind({ toolName: 'amadeus_animation', toolCallId: id, runId }, {});
      return tool.execute(id, input);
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
  assert.equal((await tool.execute('late', params, 'earlier')).details.status, 'no_active_whatsapp_turn');
  const execute = () => tool.execute('call', params);
  await Promise.all([execute(), execute()]);
  assert.equal((await execute()).details.status, 'attached');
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
  assert.equal((await tool.execute('job', params)).details.status, 'no_active_whatsapp_turn');
  assert.equal(count, 0);
});

test('expired turn cannot attach to the next conversation turn', async () => {
  deliveryRuns.start({ ...run, runId:'old' });
  const tool = toolFor(async () => {
    deliveryRuns.start({ ...run, runId:'new' });
    return mp4;
  })(run.sessionKey)!;
  assert.equal((await tool.execute('expired', params)).details.status, 'animation_failed');
});
