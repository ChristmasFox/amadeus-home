import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { OpenClawPluginApi } from 'openclaw/plugin-sdk/core';
import { registerArtDelegate } from '../../src/art-delegate.js';
import { registerDeliveryBoundary } from '../../src/delivery-boundary.js';
import { deliveryRuns } from '../../src/delivery-runs.js';
import { IntentCoordinator, intentCacheKey } from '../../src/intent/coordinator.js';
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

test('IntentCoordinator deduplicates concurrent group calls into one Jev request and emits PII-free logs', async () => {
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
    timeoutMs: 1800,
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
  assert.equal(parsed.route, 'direct_art_group');

  const offRes = await coordinator.classify(intentCacheKey('g', 'm2', 'group'), input, { ...opts, mode: 'off' });
  assert.deepEqual(offRes, { kind: 'skipped', reason: 'off' });
  assert.equal(fetchCount, 1);
});

for (const ownerAccount of ['secondary', 'okabe', 'mayuri'] as const) {
  test(`prepareDirectArt bypasses main LLM and delivers artwork for ${ownerAccount}`, async (t) => {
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
          async run(job: { sessionKey: string }) {
            const workshop = tools.get('amadeus_workshop')!(job);
            assert.ok(workshop);
            const res = await workshop.execute('sub-1', {
              command: { action: 'animate', prompt: '大黄开心摇尾巴', description: '大黄开心' },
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
      directArtReceiptCompleter: async () => (ownerAccount === 'mayuri' ? '嘟嘟噜♪ 真由理马上画～' : '这就交给真由理做动态贴纸啦。'),
      stickerCaption: async () => undefined,
      stickerRenderer: async () => ({ variants: [webp], preview: webp }),
      stickerMotionRenderer: async () => webp,
    });
    registerArtDelegate(api, boundary.groupRoundsEnabled);

    const runId = 'jev-art-' + randomUUID();
    const messageId = 'msg-' + randomUUID();
    const plan = boundary.createWhatsAppPlan({
      sessionKey,
      accountId: ownerAccount,
      conversationId: group,
      messageId,
      artRequest: '给大黄做一张会动的贴纸',
      inboundVoice: false,
      start() {},
      stop() {},
      deferAnimation: (job) => jobs.push(job),
      beginImageStatus: async (emoji = '🎨') => { sent.push('self-status:' + emoji); },
      endImageStatus: async (emoji) => { sent.push('self-end:' + emoji); },
      sendText: async (line) => { sent.push('text:' + line); return { messageId: 'm-text' }; },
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
          sendImage: async () => ({ messageId: 'm-mimg' }),
          sendArtistText: async (line) => { sent.push('mayuri-text:' + line); return { messageId: 'm-mtxt' }; },
        };
      },
    });

    plan.replyOptions.onAgentRunStart(runId);
    const prepared = await boundary.prepareDirectArt(runId, sessionKey, {
      kind: 'direct_art_group',
      ownerAccount,
      task: 'sticker',
      stickerKind: 'animated',
      verbatimFallbackAllowed: true,
    });
    assert.equal(prepared, true);
    assert.equal(
      await boundary.prepareDirectArt('jev-art-' + randomUUID(), sessionKey, {
        kind: 'direct_art_group',
        ownerAccount,
        task: 'sticker',
        stickerKind: 'animated',
        verbatimFallbackAllowed: true,
      }),
      false,
    );

    assert.equal(plan.finalize({}), true);
    assert.equal(jobs.length, 1);
    await Promise.all(jobs);

    if (ownerAccount === 'mayuri') {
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
