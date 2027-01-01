import { resolveStickerContinuation } from '../../src/art-history.js';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { OpenClawPluginApi } from 'openclaw/plugin-sdk/core';
import { rememberArtBatch } from '../../src/art-history.js';
import { buildTestPack } from '../sticker-pack-fixture.js';
import { registerArtDelegate } from '../../src/art-delegate.js';
import { registerDeliveryBoundary } from '../../src/delivery-boundary.js';
import { createTextDelivery, createVoiceDelivery } from '../../src/delivery-envelope.js';
import { deliveryRuns } from '../../src/delivery-runs.js';
import { getIntentCoordinator, IntentCoordinator, intentCacheKey } from '../../src/intent/coordinator.js';
import type { ResolvedRoute } from '../../src/intent/router.js';
import type { IntentInput } from '../../src/intent/schema.js';
import { TEST_GROUP_IDS } from '../../src/thinking-level.js';

const group = [...TEST_GROUP_IDS][0]!;
const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

function okJevBody() {
  return JSON.stringify({
    model: 'jev-1.16.0',
    answers: {
      art_intent: {
        type: 'choice',
        choice: 'create_sticker_animated',
        confidence: 0.94,
        probabilities: {
          none: 0.01,
          create_sticker_static: 0.03,
          create_sticker_animated: 0.94,
          create_image: 0.01,
          create_animation: 0.01,
        },
      },
      request_relation: {
        type: 'choice',
        choice: 'new',
        confidence: 0.92,
        probabilities: {
          new: 0.92,
          continue: 0.03,
          revise: 0.01,
          status_query: 0.01,
          cancel: 0.01,
          uncertain: 0.02,
        },
      },
      explicit_self_artist: { type: 'noul', noul: 0.04 },
      edit_specific_missing_media: { type: 'noul', noul: 0.02 },
      reply_modality: {
        type: 'choice',
        choice: 'voice',
        probabilities: { voice: 0.85, text: 0.05, any: 0.10 },
      },
      addressed_elsewhere: { type: 'noul', noul: 0.01 },
    },
  });
}

test('IntentCoordinator deduplicates concurrent group calls into one Jev request and emits PII-free logs with rel', async () => {
  const coordinator = new IntentCoordinator();
  let fetchCount = 0;
  const logs: string[] = [];
  let releaseFetch!: () => void;
  const gate = new Promise<void>((resolve) => { releaseFetch = resolve; });
  const secretText = '给+8613800138000做一张秘密贴纸';
  const input: IntentInput = {
    surface: 'whatsapp_group',
    actor: 'main',
    text: secretText,
    hasImage: false,
    hasSticker: false,
    hasQuote: false,
    isGroup: true,
  };
  const key = intentCacheKey('120363999@g.us', 'msg-dedup-1', 'group');
  const opts = {
    mode: 'active' as const,
    model: 'amadeus-intent',
    timeoutMs: 4000,
    config: {},
    apiKey: 'secret-key',
    logger: { info: (msg: string) => logs.push(msg) },
    describeRoute: () => 'direct_art_group',
    fetchImpl: async () => {
      fetchCount++;
      await gate;
      return new Response(okJevBody(), { status: 200, headers: { 'content-type': 'application/json' } });
    },
  };

  const p1 = coordinator.classify(key, input, opts);
  const p2 = coordinator.classify(key, { ...input, actor: 'okabe' }, opts);
  const p3 = coordinator.classify(key, { ...input, actor: 'mayuri' }, opts);
  releaseFetch();
  const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
  assert.equal(fetchCount, 1);
  assert.deepEqual(r1, r2);
  assert.deepEqual(r2, r3);
  assert.equal(r1.kind, 'classified');
  assert.deepEqual(coordinator.peek('120363999@g.us', 'msg-dedup-1', 'group'), r1);

  const r4 = await coordinator.classify(key, input, opts);
  assert.equal(fetchCount, 1);
  assert.deepEqual(r4, r1);

  assert.equal(logs.length, 1);
  assert.match(logs[0]!, /^amadeus intent \{/);
  assert.doesNotMatch(logs[0]!, /13800138000|120363999@g\.us|msg-dedup-1|秘密贴纸|secret-key/u);
  const parsed = JSON.parse(logs[0]!.slice('amadeus intent '.length));
  assert.equal(parsed.mode, 'active');
  assert.equal(parsed.outcome, 'classified');
  assert.equal(parsed.art, 'create_sticker_animated');
  assert.equal(parsed.rel, 'new');
  assert.equal(parsed.rel_p, 0.92);
  assert.equal(parsed.route, 'direct_art_group');

  const offRes = await coordinator.classify(intentCacheKey('g', 'm2', 'group'), input, { ...opts, mode: 'off' });
  assert.deepEqual(offRes, { kind: 'skipped', reason: 'off' });
  assert.equal(fetchCount, 1);
});

test('IntentCoordinator ring buffer isolates group and per-account DM chats, deduplicates by id, sorts, and expires', () => {
  let clock = 1_000_000;
  const coordinator = new IntentCoordinator(() => clock);

  coordinator.recordContextMessage('group:room@g.us', { id: 'm2', speakerKind: 'main', text: '第二句', timestampMs: 200 });
  coordinator.recordContextMessage('group:room@g.us', { id: 'm1', speakerKind: 'human', text: '第一句', timestampMs: 100 });
  coordinator.recordContextMessage('group:room@g.us', { id: 'm1', speakerKind: 'human', text: '第一句重复账户', timestampMs: 100 });
  coordinator.recordContextMessage('dm:secondary:peer', { id: 'd1', speakerKind: 'human', text: '红莉栖私聊', timestampMs: 150 });
  coordinator.recordContextMessage('dm:okabe:peer', { id: 'd2', speakerKind: 'human', text: '冈伦私聊', timestampMs: 160 });

  assert.deepEqual(
    coordinator.recentContextMessages('group:room@g.us').map((m) => [m.id, m.speakerKind, m.text]),
    [
      ['m1', 'human', '第一句'],
      ['m2', 'main', '第二句'],
    ],
  );
  assert.deepEqual(
    coordinator.recentContextMessages('group:room@g.us', 'm2').map((m) => m.id),
    ['m1'],
  );
  assert.deepEqual(
    coordinator.recentContextMessages('dm:secondary:peer').map((m) => m.text),
    ['红莉栖私聊'],
  );
  assert.deepEqual(
    coordinator.recentContextMessages('dm:okabe:peer').map((m) => m.text),
    ['冈伦私聊'],
  );

  for (let i = 0; i < 15; i++) {
    coordinator.recordContextMessage('group:cap@g.us', {
      id: `cap-${i}`,
      speakerKind: 'human',
      text: `msg-${i}`,
      timestampMs: 1000 + i,
    });
  }
  const capped = coordinator.recentContextMessages('group:cap@g.us');
  assert.equal(capped.length, 12);
  assert.equal(capped[0]!.id, 'cap-3');
  assert.equal(capped.at(-1)!.id, 'cap-14');

  clock += 31 * 60_000;
  assert.deepEqual(coordinator.recentContextMessages('group:room@g.us'), []);

  for (let i = 0; i < 260; i++) {
    coordinator.recordContextMessage(`group:chat-${i}@g.us`, { id: `c-${i}`, speakerKind: 'human', text: 'hi' });
  }
  assert.deepEqual(coordinator.recentContextMessages('group:chat-0@g.us'), []);
  assert.equal(coordinator.recentContextMessages('group:chat-259@g.us').length, 1);

  coordinator.resetForTesting();
  assert.deepEqual(coordinator.recentContextMessages('group:chat-259@g.us'), []);
});

test('delivery boundary records non-progress user-visible bot replies once and isolates group vs per-account DM history', async (t) => {
  const coordinator = getIntentCoordinator();
  coordinator.resetForTesting();
  t.after(() => coordinator.resetForTesting());

  const api = {
    config: {},
    pluginConfig: { intentMode: 'active' },
    logger: { info() {}, warn() {} },
    registerTool() {},
    on() {},
    runtime: {},
  } as unknown as OpenClawPluginApi;
  const boundary = registerDeliveryBoundary(api);

  const dmSession = 'agent:main:whatsapp:secondary:direct:+8613800000000';
  const dmPlan = boundary.createWhatsAppPlan({
    sessionKey: dmSession,
    accountId: 'secondary',
    conversationId: '+8613800000000',
    messageId: 'dm-in-1',
    inboundVoice: false,
    start() {},
    stop() {},
    sendText: async () => ({ messageId: 'dm-out-1' }),
    sendVoice: async () => ({ messageId: 'dm-voice-1' }),
    sendImage: async () => ({ messageId: 'img-1' }),
    sendDocument: async () => ({ messageId: 'doc-1' }),
  });

  const textRun = 'dm-text-run-' + randomUUID();
  deliveryRuns.start({ runId: textRun, sessionKey: dmSession, channel: 'whatsapp', origin: 'external_user' });
  await dmPlan.delivery.deliver(
    { text: JSON.stringify({ version: 2, silent: false, parts: [{ kind: 'text', text: '你好呀 [react:😊]' }] }) },
    { kind: 'final' },
  );
  assert.deepEqual(
    boundary.recentIntentContextMessages('dm:secondary:+8613800000000').map((m) => [m.id, m.speakerKind, m.text]),
    [['dm-out-1', 'main', '你好呀']],
  );
  assert.deepEqual(boundary.recentIntentContextMessages('dm:okabe:+8613800000000'), []);

  const progressEnvelope = createTextDelivery(
    { runId: 'progress-' + randomUUID(), sessionKey: dmSession, channel: 'whatsapp', origin: 'external_user' },
    '正在画图中',
    { source: 'image_generation_lifecycle' },
  );
  await boundary.acceptImageGeneration({
    taskId: randomUUID(),
    sessionKey: dmSession,
    requesterAgentId: 'main',
    channel: 'whatsapp',
    accountId: 'secondary',
    conversationId: '+8613800000000',
  });
  assert.equal(progressEnvelope.source, 'image_generation_lifecycle');
  assert.equal(boundary.recentIntentContextMessages('dm:secondary:+8613800000000').length, 1);

  const voiceRun = 'group-voice-run-' + randomUUID();
  const groupSession = `agent:okabe:whatsapp:group:${group}:thread:whatsapp-account-okabe`;
  const groupPlan = boundary.createWhatsAppPlan({
    sessionKey: groupSession,
    accountId: 'okabe',
    conversationId: group,
    messageId: 'grp-in-1',
    inboundVoice: true,
    start() {},
    stop() {},
    sendText: async () => ({ messageId: 'grp-out-text' }),
    sendVoice: async () => ({ messageId: 'grp-out-voice' }),
    sendImage: async () => ({ messageId: 'img-2' }),
    sendDocument: async () => ({ messageId: 'doc-2' }),
  });
  const voiceEnvelope = createVoiceDelivery(
    { runId: voiceRun, sessionKey: groupSession, channel: 'whatsapp', origin: 'inbound_voice' },
    '中文：哼哼，机关的阴谋！\n日本語：フハハハ、機関の陰謀だ！',
    'フハハハ、機関の陰謀だ！',
  );
  await groupPlan.resumeWhatsAppDelivery(voiceEnvelope);
  assert.deepEqual(
    boundary.recentIntentContextMessages(`group:${group}`).map((m) => [m.id, m.speakerKind, m.text]),
    [['grp-out-text', 'okabe', '中文：哼哼，机关的阴谋！\n日本語：フハハハ、機関の陰謀だ！']],
  );
});

for (const scenario of ['secondary', 'okabe', 'mayuri', 'cross-user', 'over-limit'] as const) {
  const continuation = scenario === 'cross-user';
  const over = scenario === 'over-limit';
  const ownerAccount = continuation || over ? 'secondary' : scenario;
  test(`prepareDirectArt bypasses main LLM and delivers artwork for ${scenario}`, async (t) => {
    const state = await mkdtemp(join(tmpdir(), `direct-art-${ownerAccount}-`));
    t.after(() => rm(state, { recursive: true, force: true }));
    await writeFile(join(state, 'SOUL.md'), '真由理人设');
    await writeFile(join(state, 'IDENTITY.md'), '椎名真由理');

    const agentId = ownerAccount === 'secondary' ? 'main' : ownerAccount;
    const sessionKey = `agent:${agentId}:whatsapp:group:${group}:thread:whatsapp-account-${ownerAccount}`;
    type WorkshopTool = { execute(id: string, params: Record<string, unknown>): Promise<{ details: { status: string } }> };
    const tools = new Map<string, (ctx: { sessionKey: string }) => WorkshopTool | null>();
    const sent: string[] = [];
    const jobs: Promise<void>[] = [];
    let openMayuriCalls = 0;
    const backgrounds: (boolean | undefined)[] = [];
    let capturedWorkerPayload: Record<string, unknown> | undefined;
    let capturedReceiptPrompt = '';

    const api = {
      config: { agents: { defaults: { mediaModels: { image: 'openai/amadeus-image' } } } },
      pluginConfig: { labLifeStateFile: join(state, 'life.json'), intentMode: 'active' },
      logger: { info() {}, warn() {} },
      registerTool(factory: (ctx: { sessionKey: string }) => WorkshopTool | null, opts: { name: string }) {
        tools.set(opts.name, factory);
      },
      on() {},
      runtime: {
        state: { resolveStateDir: () => state },
        agent: { resolveAgentDir: () => state, resolveAgentWorkspaceDir: () => state },
        subagent: {
          async complete() { return { text: '失败提示' }; },
          async run(job: { sessionKey: string; message: string }) {
            capturedWorkerPayload = JSON.parse(job.message) as Record<string, unknown>;
            const workshop = tools.get('amadeus_workshop')!(job);
            assert.ok(workshop);
            const res = await workshop.execute('sub-1', {
              command: continuation || over ? {
                action: 'batch', operation: 'animate', packName: '平安夜透明底',
                items: ['真由理', '红莉栖', '冈伦'].map(text => ({ prompt: text, text, keepBackground: true })),
              } : { action: 'animate', prompt: '大黄开心摇尾巴', description: '大黄开心' },
            });
            assert.equal(res.details.status, 'accepted');
            return { sessionKey: job.sessionKey, runId: 'worker-run' };
          },
          async waitForRun() { return { status: 'ok' }; },
          async deleteSession() {},
        },
        imageGeneration: {
          async generate() {
            return { images: [{ buffer: Buffer.from('GIF89a') }] };
          },
        },
      },
    } as unknown as OpenClawPluginApi;

    const webp = Buffer.from('524946462e000000574542505650384c220000002fffc17f100750d55695a880018140b2bff70c45f43fe33ffff9cf7ffef39ffffc1f', 'hex');
    const boundary = registerDeliveryBoundary(api, {
      directArtReceiptCompleter: async (prompt) => {
        capturedReceiptPrompt = prompt;
        return over
          ? '```json\n' + JSON.stringify({ receiptText: '交给真由理啦。', requestedCount: 10 }) + '\n```'
          : (ownerAccount === 'mayuri' ? '嘟嘟噜♪ 真由理马上画～' : '这就交给真由理做动态贴纸啦。');
      },
      stickerCaption: async () => undefined,
      stickerRenderer: async () => ({ variants: [webp], preview: webp }),
      stickerMotionRenderer: async (_, options) => {
        backgrounds.push(options.keepBackground);
        return continuation || over ? Buffer.from('motion:' + options.text) : webp;
      },
      stickerPackBuilder: buildTestPack,
    });
    registerArtDelegate(api, boundary.groupRoundsEnabled);

    const runId = 'jev-art-' + randomUUID();
    const messageId = 'msg-' + randomUUID();
    const artRequest = over ? '给大黄做十张动态贴纸' : continuation ? '再做一套无背景的' : '给大黄做一张会动的贴纸';
    const requesterOrders = { scope: 'requester-b', recent: () => [], record() {} };
    if (continuation) {
      const completed = (request: string, id: string, count: number, stickerKind: 'static' | 'animated') =>
        rememberArtBatch({ group, messageId: id, request, sender: 'main',
          orders: { ...requesterOrders, scope: 'requester-a' } }, id + '-pack',
        Array.from({ length: count }, (_, index) => ({ medium: 'sticker', idea: request + index, caption: '' })),
        Date.now(), { stickerKind, count });
      completed('小企鹅机器鱼', 'earlier-order', 6, 'static');
      completed('命运石之门平安夜', 'holiday-order', 3, 'animated');
    }
    const artRecentContext = boundary.buildMayuriReferenceContext({
      currentMessageId: messageId,
      recentMessages: [{ id: 'prev-1', speakerKind: 'human', text: '大黄刚刚在草坪打滚', timestampMs: 100 }],
    });
    const plan = boundary.createWhatsAppPlan({
      sessionKey,
      accountId: ownerAccount,
      conversationId: group,
      messageId,
      artRequest,
      artOrders: requesterOrders,
      artRecentContext,
      inboundVoice: false,
      start() {},
      stop() {},
      deferAnimation: (job) => jobs.push(job),
      beginImageStatus: async (emoji = '🎨') => { sent.push('self-status:' + emoji); },
      endImageStatus: async (emoji) => { sent.push('self-end:' + emoji); },
      sendText: async (line, _progress, theater) => {
        sent.push('text:' + line);
        if (over) assert.doesNotMatch(theater!.first, /单次最多/);
        return { messageId: 'm-text' };
      },
      sendVoice: async () => ({ messageId: 'm-voice' }),
      sendImage: async () => ({ messageId: 'm-img' }),
      sendDocument: async () => ({ messageId: 'm-doc' }),
      sendSticker: async () => { sent.push('self-sticker'); return { messageId: 'm-stk' }; },
      openMayuri: async () => {
        openMayuriCalls++;
        return {
          online: () => true,
          react: async (icon) => { sent.push('mayuri-react:' + icon); },
          sendSticker: async () => { sent.push('mayuri-sticker'); return { messageId: 'm-mstk' }; },
          sendStickerPack: async pack => { sent.push('mayuri-pack:' + pack.stickers.length); return { messageId: pack.stickerPackId }; },
          sendImage: async () => ({ messageId: 'm-mimg' }),
          sendArtistText: async (line) => { sent.push('mayuri-text:' + line); return { messageId: 'm-mtxt' }; },
        };
      },
    });

    plan.replyOptions.onAgentRunStart(runId);
    const lowConfidenceIntent = async () => {
      const cached = JSON.parse(okJevBody());
      cached.answers.art_intent.confidence = 0.79;
      cached.answers.art_intent.probabilities = {
        none: 0.03, create_sticker_static: 0.16, create_sticker_animated: 0.79, create_image: 0.01, create_animation: 0.01,
      };
      cached.answers.request_relation = {
        type: 'choice', choice: 'revise', confidence: 0.54,
        probabilities: { new: 0.07, continue: 0.36, revise: 0.54, status_query: 0.01, cancel: 0.01, uncertain: 0.01 },
      };
      const modelIntent = await new IntentCoordinator().classify(intentCacheKey(group, messageId, 'group'), {
        text: artRequest, surface: 'whatsapp_group', actor: 'main', isGroup: true, hasImage: false, hasSticker: false, hasQuote: false,
      }, {
        mode: 'active', model: 'amadeus-intent', timeoutMs: 1000, config: {}, apiKey: 'local-test-key',
        fetchImpl: async () => new Response(JSON.stringify(cached)),
      });
      assert.equal(modelIntent.kind, 'classified');
      return modelIntent;
    };
    const route: ResolvedRoute = continuation ? boundary.resolveInboundRoute({
      accountId: ownerAccount, surface: 'whatsapp_group', groupRoundsEnabled: true, hasInboundMedia: false,
      hasQuote: false, duelActive: false, inboundVoice: false,
      stickerContinuation: resolveStickerContinuation(group, messageId, {transparent:true}) ?? null,
    }, await lowConfidenceIntent()) : {
      kind: 'direct_art_group',
      ownerAccount,
      task: 'sticker',
      stickerKind: 'animated',
      relation: 'new',
      verbatimFallbackAllowed: true,
    };
    assert.equal(route.kind, 'direct_art_group');
    const prepared = await boundary.prepareDirectArt(runId, sessionKey, route);
    assert.equal(prepared, true);
    assert.equal(
      await boundary.prepareDirectArt('jev-art-' + randomUUID(), sessionKey, {
        kind: 'direct_art_group',
        ownerAccount,
        task: 'sticker',
        stickerKind: 'animated',
        relation: 'new',
        verbatimFallbackAllowed: true,
      }),
      false,
    );

    assert.equal(plan.finalize({}), true);
    assert.equal(jobs.length, 1);
    await Promise.all(jobs);

    assert.deepEqual(capturedWorkerPayload?.recentContext, [{ speaker: '群友', text: '大黄刚刚在草坪打滚' }]);
    if (!continuation) assert.match(capturedReceiptPrompt, /大黄刚刚在草坪打滚/);
    if (over) {
      const clarifyRun = 'jev-art-' + randomUUID();
      const clarifyPlan = boundary.createWhatsAppPlan({
        sessionKey, accountId: ownerAccount, conversationId: group, messageId: 'clarify-' + randomUUID(),
        artRequest: '画这一版', artOrders: requesterOrders, inboundVoice: false, start() {}, stop() {},
        deferAnimation: (job) => jobs.push(job),
        sendText: async () => ({ messageId: 'm-clarify' }), sendVoice: async () => ({ messageId: 'm-v' }),
        sendImage: async () => ({ messageId: 'm-i' }), sendDocument: async () => ({ messageId: 'm-d' }),
      });
      clarifyPlan.replyOptions.onAgentRunStart(clarifyRun);
      deliveryRuns.artBrief(clarifyRun, sessionKey)!.selection = { mode: 'clarify' };
      assert.equal(await boundary.prepareDirectArt(clarifyRun, sessionKey, route), false);
    }
    if (over) {
      assert.equal(capturedWorkerPayload?.requestedCount, 10);
      assert.equal(capturedWorkerPayload?.makeCount, 3);
      assert.ok(sent.includes('text:交给真由理啦。 单次最多 3 张，本次做 3 张。'));
      assert.deepEqual(sent.filter(line => line.startsWith('mayuri-pack:')), ['mayuri-pack:3']);
    } else if (continuation) {
      assert.ok(route.continuation);
      assert.equal(route.continuation.sourceId, 'holiday-order-pack');
      assert.equal(capturedWorkerPayload?.stickerKind, 'animated');
      assert.equal(capturedWorkerPayload?.requestedCount, 3);
      assert.deepEqual((capturedWorkerPayload?.previous as { request: string }[]).map(item => item.request),
        Array(3).fill('命运石之门平安夜'));
      assert.deepEqual(backgrounds, [false, false, false]);
      assert.ok(sent.includes('mayuri-pack:3'));
    } else if (ownerAccount === 'mayuri') {
      assert.equal(openMayuriCalls, 0);
      assert.ok(sent.includes('self-sticker'));
      assert.ok(sent.includes('self-status:✂️'));
      assert.ok(sent.includes('self-end:✅'));
      assert.ok(sent.some((line) => line.startsWith('text:嘟嘟噜')));
    } else {
      assert.equal(openMayuriCalls, 1);
      assert.ok(sent.includes('mayuri-sticker'));
      assert.ok(sent.includes('mayuri-react:✂️'));
      assert.ok(sent.includes('mayuri-react:✅'));
      assert.ok(sent.some((line) => line.startsWith('text:这就交给真由理做动态贴纸啦。')));
    }
    assert.equal(deliveryRuns.runIdFor(sessionKey), runId);
  });
}

test('direct Mayuri image creation falls back to verbatim brief.request when workshop fails to submit', async (t) => {
  const state = await mkdtemp(join(tmpdir(), 'direct-mayuri-verbatim-'));
  t.after(() => rm(state, { recursive: true, force: true }));
  await writeFile(join(state, 'SOUL.md'), '真由理人设');
  await writeFile(join(state, 'IDENTITY.md'), '椎名真由理');

  const sessionKey = `agent:mayuri:whatsapp:group:${group}:thread:whatsapp-account-mayuri`;
  const generatedPrompts: string[] = [];
  const logs: string[] = [];
  const jobs: Promise<void>[] = [];
  let imageSent = false;

  const api = {
    config: { agents: { defaults: { mediaModels: { image: 'openai/amadeus-image' } } } },
    pluginConfig: { labLifeStateFile: join(state, 'life.json'), intentMode: 'active' },
    logger: { info: (m: string) => logs.push(m), warn() {} },
    registerTool() {},
    on() {},
    runtime: {
      state: { resolveStateDir: () => state },
      agent: { resolveAgentDir: () => state, resolveAgentWorkspaceDir: () => state },
      subagent: {
        async complete() { return { text: '失败提示' }; },
        async run(job: { sessionKey: string }) {
          return { sessionKey: job.sessionKey, runId: 'silent-worker' };
        },
        async waitForRun() { return { status: 'ok' }; },
        async deleteSession() {},
      },
      imageGeneration: {
        async generate(input: { prompt: string }) {
          generatedPrompts.push(input.prompt);
          return { images: [{ buffer: png }] };
        },
      },
    },
  } as unknown as OpenClawPluginApi;

  const boundary = registerDeliveryBoundary(api, {
    directArtReceiptCompleter: async () => { throw new Error('offline'); },
    captionEnricher: async () => ({ caption: '画好啦～' }),
  });
  registerArtDelegate(api, boundary.groupRoundsEnabled);

  const runId = 'jev-art-' + randomUUID();
  const plan = boundary.createWhatsAppPlan({
    sessionKey,
    accountId: 'mayuri',
    conversationId: group,
    messageId: 'msg-' + randomUUID(),
    artRequest: '画一张阳光下打盹的柴犬插画',
    inboundVoice: false,
    start() {},
    stop() {},
    deferAnimation: (job) => jobs.push(job),
    beginImageStatus: async () => {},
    endImageStatus: async () => {},
    sendText: async () => ({ messageId: 'm-text' }),
    sendVoice: async () => ({ messageId: 'm-voice' }),
    sendImage: async () => { imageSent = true; return { messageId: 'm-img' }; },
    sendDocument: async () => ({ messageId: 'm-doc' }),
  });

  plan.replyOptions.onAgentRunStart(runId);
  assert.equal(
    await boundary.prepareDirectArt(runId, sessionKey, {
      kind: 'direct_art_group',
      ownerAccount: 'mayuri',
      task: 'image',
      relation: 'new',
      verbatimFallbackAllowed: true,
    }),
    true,
  );
  assert.equal(plan.finalize({}), true);
  await Promise.all(jobs);

  assert.equal(imageSent, true);
  assert.equal(generatedPrompts.length, 1);
  assert.match(generatedPrompts[0]!, /阳光下打盹的柴犬插画/u);
  assert.ok(logs.includes('amadeus delegation image verbatim_passthrough'));
});

test('IntentCoordinator.directToolsFor keeps WhatsApp group chat tools static while exposing DM chat and workshop art tools', () => {
  const coordinator = new IntentCoordinator();
  const groupSession = 'agent:main:whatsapp:group:120363999@g.us:thread:whatsapp-account-secondary';
  const dmSession = 'agent:main:whatsapp:secondary:direct:+15550100001';
  const dummyIntent = { kind: 'skipped', reason: 'off' } as const;

  assert.deepEqual(coordinator.directToolsFor(groupSession), []);
  assert.deepEqual(coordinator.directToolsFor(dmSession), []);

  coordinator.bindSession(groupSession, {
    messageId: 'm1',
    mode: 'active',
    intent: dummyIntent,
    route: {
      kind: 'chat',
      toolDomain: 'pubg',
      directTools: ['pubg_query_stats', 'pubg_search_matches'],
    },
  });
  assert.deepEqual(coordinator.directToolsFor(groupSession), []);

  coordinator.bindSession(dmSession, {
    messageId: 'm1-dm',
    mode: 'active',
    intent: dummyIntent,
    route: {
      kind: 'chat',
      toolDomain: 'pubg',
      directTools: ['pubg_query_stats', 'pubg_search_matches'],
    },
  });
  assert.deepEqual(coordinator.directToolsFor(dmSession), ['pubg_query_stats', 'pubg_search_matches']);

  coordinator.bindSession(dmSession, {
    messageId: 'm2',
    mode: 'shadow',
    intent: dummyIntent,
    route: {
      kind: 'chat',
      toolDomain: 'pubg',
      directTools: ['pubg_query_stats'],
    },
  });
  assert.deepEqual(coordinator.directToolsFor(dmSession), []);

  coordinator.bindSession(groupSession, {
    messageId: 'm3',
    mode: 'active',
    intent: dummyIntent,
    route: {
      kind: 'workshop_model_turn',
      task: 'image',
      relation: 'new',
      promptHint: 'hint',
    },
  });
  assert.ok(coordinator.directToolsFor(groupSession).includes('image_generate'));

  coordinator.clearSession(groupSession);
  assert.deepEqual(coordinator.directToolsFor(groupSession), []);
});
