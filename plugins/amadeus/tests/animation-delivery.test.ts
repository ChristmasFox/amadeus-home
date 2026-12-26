import { TEST_GROUP_IDS } from '../src/thinking-level.js';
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
    async sendVideo(asset, caption) {
      assert.deepEqual(asset.bytes, bytes);
      assert.equal(asset.mimeType, 'video/mp4');
      sent.push('video:' + caption);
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
  assert.deepEqual(sent, ['video:动画做好啦。']);
  const telemetry = logs.filter(line => line.startsWith('amadeus delivery '));
  assert.equal(telemetry.length, 1);
  assert.match(telemetry[0]!, /"provider_primitives":\["video"\]/);
  assert.match(telemetry[0]!, /"final_status":"sent"/);
});

test('restart restores unsent animation bytes and rejects tampering before the first text', async () => {
  const { animationCheckpoint } = await import('../src/animation-assets.js');
  const runId = 'restart-clip';
  const part = registerAnimationAsset(runId, bytes, false);
  const envelope = createDeliveryEnvelope({ ...context, runId, deliveryId:runId, silent:false, source:'tool_result',
    parts:[{...part,caption:'看！'}] });
  const encoded = animationCheckpoint(envelope);
  takeAnimationAsset(runId, part);
  const sent: string[] = [];
  const unexpected = async () => { throw Error('unexpected'); };
  const api = { config:{}, pluginConfig:{}, on(){}, logger:{info(){},warn(){}} } as unknown as OpenClawPluginApi;
  const plan = registerDeliveryBoundary(api).createWhatsAppPlan({
    sessionKey:context.sessionKey, accountId:'main', conversationId:'animate', messageId:'restart', inboundVoice:false,
    start(){}, stop(){}, sendImage:unexpected, sendDocument:unexpected, sendVoice:unexpected,
    async sendText(text) { sent.push(text); return {}; },
    async sendVideo(asset, caption) { assert.deepEqual(asset.bytes,bytes); assert.equal(asset.gifPlayback, false); sent.push('video:' + caption); return {}; },
  });
  await assert.rejects(plan.resumeWhatsAppDelivery(envelope, 'bad'));
  assert.deepEqual(sent, []);
  await plan.resumeWhatsAppDelivery(envelope, encoded);
  assert.deepEqual(sent, ['video:看！']);
});

for (const agent of ['main', 'okabe', 'mayuri']) for (const chat of ['direct', 'group', 'lab', 'delegated']) test(`${agent} ${chat} answers new text before the original captioned video even on repeated hooks`, async () => {
  const { registerAnimation } = await import('../src/animation.js');
  const accountId = agent === 'main' ? 'secondary' : agent;
  const delegated = chat === 'delegated' && agent !== 'mayuri';
  const conversationId = chat === 'lab' || chat === 'delegated' ? [...TEST_GROUP_IDS][0]! : 'notice';
  const prompts: string[] = [];
  let ack = agent + ' 来画猫了';
  const edits: string[] = [];
  const route = chat === 'direct' ? `${accountId}:direct:fixture` : `group:${conversationId}:thread:whatsapp-account-${accountId}`;
  const sessionKey = `agent:${agent}:whatsapp:${route}`;
  const runId = 'notice-' + agent + chat;
  const sent: string[] = [];
  const hooks = new Map<string, (...args: any[]) => any>();
  const api = {
    config: { agents: { defaults: { mediaModels: { image: 'fixture/image' } } } },
    runtime: {
      agent: { resolveAgentDir: () => '.', resolveAgentWorkspaceDir: () => '.' },
      subagent: { complete: async () => ({ text: 'low|小猫把鱼尾当成钟摆' }) },
      imageGeneration: { generate: async ({prompt, quality}: {prompt:string; quality:string}) => {
        assert.equal(quality, 'auto');
        prompts.push(prompt);
        return { images: [{buffer: Buffer.from('GIF89a')}] };
      } },
    },
    pluginConfig: {}, logger: { info() {}, warn() {} }, registerTool() {},
    on(name: string, fn: (...args: any[]) => any) { hooks.set(name, fn); },
  } as unknown as OpenClawPluginApi;
  const boundary = registerDeliveryBoundary(api, {
    async lifecycleMessageEnricher(input) {
      assert.equal(chat, 'group');
      assert.equal(input.agentId, agent);
      assert.equal(input.medium, 'animation');
      assert.ok(input.requestContext?.includes('请做猫咪追鱼动画'));
      assert.equal(input.kind, 'accepted');
      return agent + ' 来画猫了';
    },
  });
  const unexpected = async () => { throw Error('unexpected'); };
  let pending: Promise<void> | undefined;
  const plan = boundary.createWhatsAppPlan({
    deferAnimation(job) { assert.equal(pending, undefined); pending = job; },
    sessionKey, accountId, conversationId, messageId: runId, inboundVoice: false,
    artRequest: '请做猫咪追鱼动画', sendSavedSticker: unexpected,
    referenceImages: ['/media/inbound/' + agent + '.png'],
    start() {}, stop() {}, sendImage: unexpected, sendVoice: unexpected, sendDocument: unexpected,
    async openMayuri(purpose) {
      assert.ok(delegated);
      assert.equal(purpose, 'animation');
      return {
        online: () => true, sendImage: unexpected,
        async react(icon) { sent.push('mayuri:' + icon); },
        async sendVideo(asset, caption?: string) {
          assert.equal(caption, undefined);
          assert.deepEqual(asset.bytes, bytes);
          sent.push('mayuri:video');
          return { messageId: 'clip' };
        },
      };
    },
    async beginImageStatus(emoji) { sent.push(emoji ?? '🎨'); },
    async endImageStatus(emoji) { sent.push(emoji); },
    async sendText(text, progress, theater) {
      assert.equal(progress, true);
      if (chat !== 'group') {
        assert.equal(text,'让小鱼先游三秒。');
        assert.ok(theater?.first.includes('00:00'));
        theater?.play(async line => { edits.push(line); });
        ack = text;
      } else assert.equal(theater, undefined);
      sent.push(text);
      return {};
    },
    async sendVideo(_asset, caption) { sent.push('video:' + caption); return {}; },
  });
  hooks.get('before_dispatch')!({ body: '请做猫咪追鱼动画' }, { sessionKey, channelId: 'whatsapp' });
  plan.replyOptions.onAgentRunStart(runId);
  deliveryRuns.start({ ...context, runId, sessionKey });
  const { animationReferencePaths } = await import('../src/image-assets.js');
  assert.deepEqual(animationReferencePaths(sessionKey, runId), ['/media/inbound/' + agent + '.png']);
  assert.deepEqual(animationReferencePaths(sessionKey, 'another-run'), []);
  assert.deepEqual(animationReferencePaths('another-session', runId), []);
  let finish!: (value: Buffer) => void;
  const render = new Promise<Buffer>(resolve => { finish = resolve; });
  registerAnimation(api, async () => render, boundary.animationNotice);
  const event = { runId, toolName: 'amadeus_animation', params: { deliverAs: chat === 'delegated' ? 'mayuri' : 'self', prompt: '橘猫追鱼', referenceMode: 'none', quality: 'auto', receiptText:'让小鱼先游三秒。', receiptEmoji:'🐟' } };
  const after = hooks.get('after_tool_call')!;
  const job = after(event, { runId, sessionKey });
  after(event, { runId, sessionKey });
  await new Promise(resolve => setImmediate(resolve));
  const start = delegated ? ['', 'mayuri:🎨', ack] : ['🎨', ack];
  assert.deepEqual(sent, start);
  assert.equal(job, undefined);
  const payload = { text: (chat === 'direct' ? '猫追上啦！' : '') + JSON.stringify({ version: 2, silent: false, parts: [{kind:'text',text:'猫追上啦！'}] }) };
  await plan.delivery.deliver(payload, { kind: 'final' });
  assert.equal(plan.finalize({}), true);
  assert.equal(plan.finalize({}), true);
  assert.ok(pending);
  const next = boundary.createWhatsAppPlan({
    sessionKey, accountId, conversationId, messageId: 'follow-up', inboundVoice: false,
    start() {}, stop() {}, sendImage: unexpected, sendVoice: unexpected, sendDocument: unexpected, sendVideo: unexpected,
    async sendText(text) { sent.push(text); return {}; },
  });
  next.replyOptions.onAgentRunStart(runId + '-next');
  deliveryRuns.start({ ...context, runId: runId + '-next', sessionKey });
  await deliveryRuns.afterWhatsAppCaption(sessionKey, () => next.delivery.deliver({
    text: JSON.stringify({ version: 2, silent: false, parts: [{ kind: 'text', text: '在呢' }] }),
  }, { kind: 'final' }));
  assert.deepEqual(sent, [...start, '在呢']);
  finish(bytes);
  await pending;
  assert.equal(prompts.length, 1);
  assert.match(prompts[0]!, /橘猫追鱼/u);
  if (chat !== 'group') {
    assert.match(edits.join(' '), /转码中|转格式中|格式转换中/);
    assert.match(edits.at(-2)!, /发送中|成果传输中/);
    assert.match(edits.at(-1)!, /完成啦|实验完成|作战成功/u);
  }
  assert.deepEqual(sent, [...start, '在呢', ...(delegated ? ['mayuri:video', 'mayuri:✅'] : ['video:猫追上啦！', '✅'])]);
});

test('a different prefix cannot smuggle a caption into a malformed animation reply', async () => {
  const runId = 'different-prefix';
  deliveryRuns.start({ ...context, runId });
  deliveryRuns.claimAnimation(runId, context.sessionKey);
  deliveryRuns.addAssets(runId, Promise.resolve([registerAnimationAsset(runId, bytes)]));
  const reply = JSON.stringify({ version: 2, silent: false, parts: [{ kind: 'text', text: '猫追上啦！' }] });
  const envelope = await deliveryRuns.prepare(runId, '不同的文字' + reply);
  const video = envelope.parts[0];
  assert.ok(video?.kind === 'attachment');
  assert.equal(video.caption, undefined);
});

test('animation failure ends painting even when the start notice has no text', async () => {
  const runId = 'failed-animation';
  const sessionKey = 'agent:main:whatsapp:secondary:direct:fixture';
  const api = { config: {}, pluginConfig: {}, on() {}, logger: { info() {}, warn() {} } } as unknown as OpenClawPluginApi;
  const boundary = registerDeliveryBoundary(api, { lifecycleMessageEnricher: async () => '' });
  const sent: string[] = [];
  const unexpected = async () => { throw Error('unexpected'); };
  const plan = boundary.createWhatsAppPlan({
    sessionKey, accountId: 'secondary', conversationId: 'fixture', messageId: runId, inboundVoice: false,
    start() {}, stop() {}, sendImage: unexpected, sendVoice: unexpected, sendDocument: unexpected, sendVideo: unexpected,
    async beginImageStatus() { sent.push('🎨'); },
    async endImageStatus(emoji) { sent.push(emoji); },
    async sendText(text) { sent.push(text); return {}; },
  });
  plan.replyOptions.onAgentRunStart(runId);
  deliveryRuns.start({ ...context, runId, sessionKey });
  deliveryRuns.claimAnimation(runId, sessionKey);
  await boundary.animationNotice(runId, sessionKey, 'accepted', '小猫');
  deliveryRuns.failAnimation(runId, '动画失败');
  await plan.delivery.deliver({ text: '猫追上啦！' }, { kind: 'final' });
  plan.finalize({});
  assert.match(sent[1]!, /00:00/);
  assert.deepEqual(sent.slice(2), ['动画失败', '❌']);
});

test('group voice art briefs take only the current verified transcript and share the claim across accounts', async () => {
  const { registerArtDelegate } = await import('../src/art-delegate.js');
  const group = Array.from(TEST_GROUP_IDS)[0]!;
  let before!: (event: object, ctx: object) => { block?: boolean } | undefined;
  type Factory = (ctx: { sessionKey: string }) => { execute(id: string, params: object): Promise<{ details: { status: string } }> };
  let delegate!: Factory;
  const api = {
    config: {}, pluginConfig: {}, registerTool(factory: Factory, options: { name: string }) {
      if (options.name === 'amadeus_delegate') delegate = factory;
    },
    on(name: string, handler: typeof before) { if (name === 'before_tool_call') before = handler; },
    logger: { info() {}, warn() {} },
  } as unknown as OpenClawPluginApi;
  const boundary = registerDeliveryBoundary(api);
  registerArtDelegate(api, boundary.groupRoundsEnabled);
  const unexpected = async () => { throw Error('unexpected send'); };
  for (const [index, actor] of ['main', 'main', 'okabe', 'mayuri'].entries()) {
    const accountId = actor === 'main' ? 'secondary' : actor;
    const sessionKey = 'agent:' + actor + ':whatsapp:group:' + group + ':thread:whatsapp-account-' + accountId;
    const runId = 'voice-art-' + index;
    const plan = boundary.createWhatsAppPlan({
      sessionKey, accountId, conversationId: group, messageId: 'voice-art', inboundVoice: true,
      artRequest: 'audio placeholder', ...(index ? { artTranscript: '画一把伞' } : {}), deferAnimation() {},
      start() {}, stop() {}, sendImage: unexpected, sendVoice: unexpected, sendText: unexpected, sendDocument: unexpected,
    });
    plan.replyOptions.onAgentRunStart(runId);
    deliveryRuns.start({ runId, sessionKey, channel: 'whatsapp', origin: 'inbound_voice' });
    assert.equal(deliveryRuns.artBrief(runId, sessionKey)?.request, index ? '画一把伞' : undefined);
    const event = actor === 'mayuri' ? { toolName: 'image_generate', params: {}, runId }
      : { toolName: 'amadeus_delegate', params: { to: 'mayuri', task: 'image', receiptText: '真由理来画吧' }, runId };
    assert.equal(Boolean(before(event, { sessionKey, toolCallId: runId })?.block), index !== 1);
    if (index === 1) assert.equal((await delegate({sessionKey}).execute(runId, event.params)).details.status, 'queued');
  }
});
