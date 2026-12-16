import assert from 'node:assert/strict';
import test from 'node:test';
import type { OpenClawPluginApi } from 'openclaw/plugin-sdk/core';
import { registerAnimationAsset, takeAnimationAsset } from '../src/animation-assets.js';
import { registerDeliveryBoundary } from '../src/delivery-boundary.js';
import { createDeliveryEnvelope } from '../src/delivery-envelope.js';
import { deliveryRuns } from '../src/delivery-runs.js';
import { decodeAgentReply } from '../src/delivery-decoder.js';

const bytes = Buffer.from('0000ftypisom0000');
const context = { runId: 'animated', deliveryId: 'delivery', sessionKey: 'agent:main:whatsapp:group:animate', channel: 'whatsapp', origin: 'external_user' } as const;

test('animation bytes remain private to one run and cannot be substituted or replayed', () => {
  assert.throws(() => registerAnimationAsset('test', Buffer.from('untrusted')), /animation_asset_invalid/);
  assert.throws(() => registerAnimationAsset('test', Buffer.alloc(8 * 1024 * 1024 + 1)), /animation_asset_invalid/);
  const local = Buffer.from(bytes);
  const part = registerAnimationAsset('test', local);
  local.fill(0);
  assert.throws(() => takeAnimationAsset('other', part), /animation_asset_unavailable/);
  assert.throws(() => takeAnimationAsset('test', { ...part, sha256: '0'.repeat(64) }), /animation_asset_unavailable/);
  const delivery = { ...context, parts: [part], silent: false, source: 'tool_result' } as const;
  assert.throws(() => createDeliveryEnvelope({ ...delivery, channel: 'telegram' }), /invalid_delivery_envelope/);
  assert.throws(() => createDeliveryEnvelope({ ...delivery, origin: 'cron' }), /invalid_delivery_envelope/);
  assert.equal(decodeAgentReply(context, JSON.stringify({ version: 2, parts: [part], silent: false })).status, 'malformed');
  assert.deepEqual(takeAnimationAsset('test', part).bytes, bytes);
  assert.throws(() => takeAnimationAsset('test', part), /animation_asset_unavailable/);
});

test('abandoned animations expire before a delayed settlement', t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  const part = registerAnimationAsset('expired', bytes);
  t.mock.timers.tick(300001);
  assert.throws(() => takeAnimationAsset('expired', part), /animation_asset_unavailable/);
});

for (const agent of ['main', 'okabe', 'mayuri']) test(`${agent} animation settles duplicate deliveries once on its own WhatsApp port`, async () => {
  const runId = 'animated-' + agent;
  const logs: string[] = [];
  const api = {
    config: {}, pluginConfig: {}, on() {}, logger: { info(msg: string) { logs.push(msg); }, warn() {} },
  } as unknown as OpenClawPluginApi;
  const boundary = registerDeliveryBoundary(api);
  const sent: string[] = [];
  const unexpected = async () => { throw new Error('unexpected sender'); };
  const plan = boundary.createWhatsAppPlan({
    sessionKey: `agent:${agent}:whatsapp:group:animate`, accountId: agent === 'main' ? 'secondary' : agent, conversationId: 'animate', messageId: 'inbound', inboundVoice: false,
    start() {}, stop() {}, sendImage: unexpected, sendDocument: unexpected, sendVoice: unexpected,
    async sendText(text) { sent.push(text); return {}; },
    async sendVideo(asset) {
      assert.deepEqual(asset.bytes, bytes);
      assert.equal(asset.mimeType, 'video/mp4');
      sent.push('video');
      return { messageId: 'video-receipt' };
    },
  });
  plan.replyOptions.onAgentRunStart(runId);
  const part = registerAnimationAsset(runId, bytes);
  deliveryRuns.addAssets(runId, Promise.resolve([part, part]));
  const payload = { text: JSON.stringify({ version: 2, silent: false, parts: [{ kind: 'text', text: '动画做好啦。' }] }) };
  const deliver = () => plan.delivery.deliver(payload, { kind: 'final' });
  await Promise.all([deliver(), deliver()]);
  await deliver();
  assert.deepEqual(sent, ['动画做好啦。', 'video']);
  const telemetry = logs.filter(line => line.startsWith('amadeus delivery '));
  assert.equal(telemetry.length, 1);
  assert.match(telemetry[0]!, /"provider_primitives":\["text","video"\]/);
  assert.match(telemetry[0]!, /"final_status":"sent"/);
});

test('restart restores unsent animation bytes and rejects tampering before the first text', async () => {
  const { animationCheckpoint } = await import('../src/animation-assets.js');
  const runId = 'restart-clip';
  const part = registerAnimationAsset(runId, bytes);
  const envelope = createDeliveryEnvelope({ ...context, runId, deliveryId:runId, silent:false, source:'tool_result',
    parts:[{kind:'text',text:'看！'}, part] });
  const encoded = animationCheckpoint(envelope);
  takeAnimationAsset(runId, part);
  const sent: string[] = [];
  const unexpected = async () => { throw Error('unexpected'); };
  const api = { config:{}, pluginConfig:{}, on(){}, logger:{info(){},warn(){}} } as unknown as OpenClawPluginApi;
  const plan = registerDeliveryBoundary(api).createWhatsAppPlan({
    sessionKey:context.sessionKey, accountId:'main', conversationId:'animate', messageId:'restart', inboundVoice:false,
    start(){}, stop(){}, sendImage:unexpected, sendDocument:unexpected, sendVoice:unexpected,
    async sendText(text) { sent.push(text); return {}; },
    async sendVideo(asset) { assert.deepEqual(asset.bytes,bytes); sent.push('video'); return {}; },
  });
  await assert.rejects(plan.resumeWhatsAppDelivery(envelope, 'bad'));
  assert.deepEqual(sent, []);
  await plan.resumeWhatsAppDelivery(envelope, encoded);
  assert.deepEqual(sent, ['看！','video']);
});
