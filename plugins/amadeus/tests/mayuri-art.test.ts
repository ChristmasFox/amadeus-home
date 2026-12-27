import { blue, buildTestPack } from './sticker-pack-fixture.js';
import { rememberArt, recentArt } from '../src/art-history.js';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, rm, writeFile, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { OpenClawPluginApi } from 'openclaw/plugin-sdk/core';
import type { TSchema } from 'typebox';
import { Value } from 'typebox/value';
import { askMayuri, registerArtWorker } from '../src/art-worker.js';
import { registerDeliveryBoundary } from '../src/delivery-boundary.js';
import { deliveryRuns } from '../src/delivery-runs.js';
import { registerArtDelegate } from '../src/art-delegate.js';
import { StickerAlbum } from '../src/sticker-album.js';
import { TEST_GROUP_IDS } from '../src/thinking-level.js';

const group = [...TEST_GROUP_IDS][0]!;
type Factory = (ctx: {
  sessionKey: string;
}) => null | {
  parameters: TSchema & { properties: Record<string, unknown> };
  prepareArguments(params: object): object;
  execute(id: string, params: object): Promise<{ details: { status: string } }>;
};
type Hook = (event: object, ctx: object) => { block?: boolean } | undefined;
const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

function gate() {
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  return { wait, release };
}

for (const agent of ['main', 'okabe'])
  for (const task of ['sticker', 'sticker-pack', 'motion-pack', 'lost-pack', 'original', 'caption', 'duel', 'image', 'batch', 'inspire', 'animation', 'motion', 'clarify', 'timeout', 'invalid-submit', 'no-submit', 'offline', 'sticker-failed', 'image-failed', 'animation-failed', 'unconfirmed', 'notice-lost', 'invalid-wording', 'partial',
    'sticker-reset', 'sticker-clarify', 'question-lost', 'slow-status', 'status-failed', 'edit-failed',
    'sticker-offline', 'sticker-missing', 'sticker-batch-failed', 'late-reset'])
    test(agent + ' private delegation ' + task, async (t) => {
      const workshopStarted = gate(), design = gate(), status = gate();
      const clarify = task === 'clarify' || task === 'sticker-clarify' || task === 'question-lost';
      const offline = task === 'offline' || task === 'sticker-offline';
      const slow = task === 'slow-status' || task === 'late-reset';
      const paused = task === 'sticker' || task === 'sticker-reset';
      const quota = ['sticker-reset', 'sticker-offline', 'sticker-missing'].includes(task) ? { requestedCount: 10, stickerKind: 'static' } :
        ['sticker-clarify', 'invalid-submit'].includes(task) ? { requestedCount: 9, stickerKind: 'animated' } : undefined;
      const workerBatch = task === 'sticker-batch-failed';
      const requested = workerBatch ? 11 : quota?.requestedCount;
      const originalRequest = requested ? '保留这把伞，做' + requested + '款贴纸' : '保留这把伞';
      const frames: string[] = [];
      const submission = task === 'invalid-submit' ? 'submission_rejected' : task === 'no-submit' ? 'not_submitted'
        : task === 'timeout' ? 'submission_timeout' : undefined;
      const pack = task.endsWith('-pack');
      const generationFailed = workerBatch || ['sticker-failed', 'image-failed', 'animation-failed'].includes(task);
      const failed = offline || generationFailed || !!submission ||
        ['sticker-missing', 'lost-pack', 'unconfirmed', 'notice-lost', 'invalid-wording', 'partial'].includes(task);
      const batch = task === 'batch' || task === 'partial';
      const notices: { agentId: string; message: string; extraSystemPrompt: string }[] = [];
      const wording = '小伞这次没有撑开呀～' + task;
      const medium = pack || slow || task.startsWith('sticker-') || ['question-lost', 'status-failed', 'edit-failed'].includes(task)
        ? 'sticker' : generationFailed ? task.split('-')[0]!
        : ['timeout', 'clarify', 'offline', 'unconfirmed', 'notice-lost', 'invalid-wording'].includes(task) ? 'image'
        : batch || task === 'inspire' ? 'image' : task === 'motion' ? 'animation' : task === 'duel' || task === 'original' || task === 'caption' || submission ? 'sticker' : task;
      const state = await realpath(await mkdtemp(join(tmpdir(), 'art-test-')));
      t.after(() => rm(state, { recursive: true, force: true }));
      const dir = join(state, 'media/inbound');
      await mkdir(dir, { recursive: true });
      const path = join(dir, 'original.png');
      await writeFile(path, png);
      const runId = randomUUID();
      const generated = new Set<string>();
      const persona = '研究所'.repeat(1400) + '人设末尾';
      await writeFile(join(state, 'SOUL.md'), persona);
      await writeFile(join(state, 'IDENTITY.md'), '真由理身份');
      const accountId = agent === 'main' ? 'secondary' : agent;
      const sessionKey = 'agent:' + agent + ':whatsapp:group:' + group + ':thread:whatsapp-account-' + accountId;
      const tools = new Map<string, Factory>();
      const hooks = new Map<string, Hook>();
      const sent: string[] = [];
      const jobs: Promise<void>[] = [];
      const errors: unknown[] = [];
      const receipt = { messageId: 'sent' };
      const api = {
        config: { agents: { defaults: { mediaModels: { image: 'configured/image' } } } },
        pluginConfig: { labLifeStateFile: join(state, 'life.json') },
        logger: { info() {}, warn() {} },
        registerTool(factory: Factory, opts: { name: string }) {
          tools.set(opts.name, factory);
        },
        on(key: string, hook: Hook) {
          hooks.set(key, hook);
        },
        runtime: {
          state: { resolveStateDir: () => state },
          agent: { resolveAgentDir: () => state, resolveAgentWorkspaceDir: () => state },
          subagent: {
            async complete(input: typeof notices[number]) {
              notices.push(input);
              if (input.extraSystemPrompt.includes('仅输出 JSON')) return {text: JSON.stringify({text:wording,count:null})};
              return { text: task === 'invalid-wording' ? 'MEDIA:internal' : wording };
            },
            async run(job: {
              sessionKey: string;
              message: string;
              extraSystemPrompt: string;
              deliver: boolean;
              toolsAlsoAllow: string[];
              artworkAttachments: { content: string }[];
            }) {
              workshopStarted.release();
              if (paused) await design.wait;
              try {
                assert.match(job.sessionKey, /^agent:mayuri:amadeus-art:/);
                assert.deepEqual(job.toolsAlsoAllow, ['amadeus_workshop']);
                assert.equal(job.deliver, false);
                assert.equal(JSON.parse(job.message).handoff, '真由理来啦');
                if (quota) {
                  assert.equal(JSON.parse(job.message).requestedCount, quota.requestedCount);
                  assert.equal(JSON.parse(job.message).makeCount, quota.stickerKind === 'animated' ? 3 : 9);
                }
                assert.match(job.extraSystemPrompt, /纯文字可以创作/);
                assert.ok(job.extraSystemPrompt.includes(persona));
                assert.match(job.extraSystemPrompt, /真由理身份/);
                if (task === 'sticker-pack') assert.match(job.extraSystemPrompt, /原创静态贴纸.*间隔.*一枚.*特效/);
                if (task === 'duel' || medium !== 'sticker') assert.doesNotMatch(job.extraSystemPrompt, /原创静态贴纸/);
                if (task === 'caption') {
                  assert.match(job.extraSystemPrompt, /动态贴纸新增文案用 caption/);
                  assert.equal(JSON.parse(job.message).hasDraft, false);
                }
                if (task === 'duel') {
                  assert.match(job.extraSystemPrompt, /这是斗图/);
                  assert.match(JSON.parse(job.message).request, /贴纸接招/);
                } else assert.equal(JSON.parse(job.message).request, originalRequest);
                assert.equal(JSON.parse(job.message).previous?.[0]?.idea, task === 'duel' ? undefined : '蓝伞');
                assert.equal(job.artworkAttachments[0]?.content, png.toString('base64'));
                assert.equal(tools.get('amadeus_delegate')!(job), null);
                const workshop = tools.get('amadeus_workshop')!(job)!;
                if (task === 'duel') {
                  assert.doesNotMatch(job.extraSystemPrompt, /extras|referenceMode|clarify/);
                  for (const field of ['aside', 'prompt', 'description', 'quality', 'text', 'letteringMode', 'layout', 'font'])
                    assert.ok(Object.hasOwn(workshop.parameters.properties, field), field);
                  for (const field of ['extras', 'referenceMode', 'question', 'count', 'id'])
                    assert.ok(!Object.hasOwn(workshop.parameters.properties, field), field);
                  for (const bad of [{ action: 'create', prompt: '雨', extras: [{prompt: '雪'}] }, { action: 'clarify', question: '哪把伞？' }])
                    assert.equal((await workshop.execute('bad', bad)).details.status, 'invalid');
                }
                if (task === 'invalid-submit') {
                  assert.equal((await workshop.execute('invalid', { command: { action: 'edit' } })).details.status, 'invalid');
                }
                if (!submission) {
                  const result = await workshop.execute(
                    'w',
                    pack || workerBatch ? { command: {
                      action: 'batch', operation: task === 'motion-pack' ? 'animate' : 'edit', packName: '伞下四季',
                      ...(workerBatch ? { requestedCount: requested } : {}),
                      items: (workerBatch ? ['早', '晚', '晴', '雨', '风', '雪', '春', '夏', '秋'] : ['早', '晚'])
                        .map(text => ({ prompt: '雨伞上的水珠' + text, quality: 'high', text })),
                      ...(agent === 'okabe' ? { aside: '小伞呀～' } : {}),
                    } } : clarify
                      ? { action: 'clarify', question: '想保留哪一把呀？' }
                      : {
                          action: task === 'duel' || task === 'original' ? 'create' : medium === 'sticker' && task !== 'caption' ? 'edit' : task === 'caption' ? task : medium,
                          ...(task === 'duel' ? { description: '下雨时用来接招' } : {}),
                          ...(task === 'caption' ? { text: '下雨啦', font: 'brush', fontSize: 68, outlineColor: '#663344', outlineWidth: 5, tilt: -8, curve: 12, shadow: true, layout: 'right' } : { prompt: '雨伞上的水珠' }),
                          quality: 'high',
                          ...(batch ? { count: 3, extraPrompts: ['雨伞上的水珠在清晨', '雨伞上的水珠在黄昏'], referenceMode: 'none', prompt: '雨伞上的水珠\n' + '很长'.repeat(900) } : {}),
                          ...(task === 'image' ? { referenceMode: 'edit', size: '1280x960', count: 1,
                            extraPrompts: agent === 'main' ? ['保留伞上的水珠'] : [' '] } : {}),
                          ...(task === 'inspire' ? { extraPrompts: ['仅供参考'] } : {}),
                          ...(task === 'motion' ? { referenceMode: 'none', aspectRatio: '9:16', resolution: '2K', seconds: 9, loop: false } : {}),
                          ...(agent === 'okabe' ? { aside: '小伞呀～' } : {}),
                        },
                  );
                  assert.equal(result.details.status, 'accepted');
                  assert.equal(tools.get('amadeus_workshop')!(job), null);
                  await assert.rejects(workshop.execute('w2', {}), /expired/);
                }
              } catch (error) {
                errors.push(error);
              }
              return { sessionKey: job.sessionKey, runId: 'worker' };
            },
            async waitForRun() {
              return { status: task === 'timeout' ? 'timeout' : 'ok' };
            },
            async deleteSession() {},
          },
          imageGeneration: {
            async generate(input: { size: string; imageRouteContext: {runId: string}; prompt: string; quality: string; inputImages: { buffer: Buffer }[] }) {
              sent.push(input.quality);
              generated.add(input.imageRouteContext.runId);
              if (generationFailed || (task === 'partial' && generated.size === 2))
                throw Object.assign(Error('private-provider-detail'), { status: 503 });
              if (batch) {
                if (generated.size === 1 && (!input.prompt.includes('\n很长') || input.prompt.length < 1800)) errors.push('long prompt');
                if (generated.size === 2 && !input.prompt.endsWith('清晨')) errors.push('morning');
                if (generated.size === 3 && !input.prompt.endsWith('黄昏')) errors.push('evening');
                if (input.prompt.includes('编辑范围约束')) errors.push('batch references');
              }
              if (pack && input.prompt.includes('伞下四季')) errors.push('pack title in artwork');
              if (pack && task !== 'motion-pack' && JSON.parse(input.prompt).renderText !== false) errors.push('lettered edit');
              if (task === 'inspire' && (!input.prompt.includes('灵感') || input.prompt.includes('编辑范围约束'))) errors.push('inspire');
              if (task === 'image' && (input.size !== '1280x960' || !input.prompt.includes('编辑范围约束'))) errors.push('strict');
              if (task === 'motion' && (input.size !== '1152x2048' || !input.prompt.includes('9 seconds') || !input.prompt.includes('once'))) errors.push('motion');
              if (!input.prompt.includes('雨伞上的水珠') || (task === 'duel' || task === 'original' || batch || task === 'motion' ? !!input.inputImages : !png.equals(input.inputImages[0]!.buffer)))
                errors.push('wrong artwork');
              return { images: [{ buffer: medium === 'animation' || task === 'motion-pack' ? Buffer.from('GIF89a') : png }] };
            },
          },
        },
      } as unknown as OpenClawPluginApi;
      const boundary = registerDeliveryBoundary(api, {
        captionEnricher: async () => ({ caption: '小雨伞' }),
        stickerCaption: async () => undefined,
        stickerPackBuilder: buildTestPack,
        stickerMotionRenderer: async (_, options) => Buffer.from('motion:' + options.text),
        stickerRenderer: async (source, options) => {
          if (task === 'caption') {
            assert.deepEqual(source, png);
            assert.equal(options.text, '下雨啦');
            assert.deepEqual([options.font, options.fontSize, options.outlineColor, options.outlineWidth,
              options.tilt, options.curve, options.shadow, options.layout], ['brush', 68, '#663344', 5, -8, 12, true, 'right']);
            assert.equal(options.keepBackground, true);
          }
          const webp = Buffer.from('524946462e000000574542505650384c220000002fffc17f100750d55695a880018140b2bff70c45f43fe33ffff9cf7ffef39ffffc1f','hex');
          return { variants: [pack && generated.size === 2 ? blue : webp], preview: webp };
        },
        animationRenderer: async () => Buffer.from('video'),
      });
      registerArtDelegate(api, boundary.groupRoundsEnabled);
      const unexpected = async () => {
        errors.push('unexpected');
        throw Error();
      };
      if (task === 'duel') {
        boundary.stickerDuel.route(group, runId, 'start', true, ['secondary', 'okabe', 'mayuri'], agent === 'main' ? 'secondary' : 'okabe');
      }
      const states: string[] = [];
      rememberArt({ group, sender: 'mayuri', request: '第一幅', messageId: 'first',
        orders: { scope: runId, recent: () => [], record() {} } }, 'first-receipt', 'image', '蓝伞');
      const plan = boundary.createWhatsAppPlan({
        artOrders: { scope: runId, recent: () => [], record: (_, state) => states.push(state) },
        sessionKey,
        accountId,
        conversationId: group,
        messageId: runId,
        ...(task === 'duel' ? { sendSavedSticker: unexpected } : { artRequest: originalRequest }),
        referenceImages: [task === 'sticker-missing' ? join(dir, 'missing.png') : path],
        inboundVoice: false,
        start() {},
        stop() {},
        sendVoice: unexpected,
        sendImage: unexpected,
        sendDocument: unexpected,
        deferAnimation: (job) => jobs.push(job),
        async sendText(line, progress, theater, purpose) {
          assert.equal(purpose, 'art_handoff');
          assert.equal(progress, task !== 'clarify' && !offline);
          sent.push(line + (theater ? '+story' : ''));
          if (medium !== 'sticker') theater?.play(async frame => { frames.push(frame); });
          if (medium === 'sticker' && theater) {
            frames.push(theater.first);
            if (task === 'status-failed') throw Error('receipt unavailable');
            if (slow) await status.wait;
            theater.play(async frame => {
              frames.push(frame);
              if (task === 'edit-failed') throw Error('edit unavailable');
            });
          }
          return receipt;
        },
        async openMayuri() {
          return {
            online: () => !offline,
            async react(icon) {
              sent.push(icon);
              if (icon === '✂️' && slow) await status.wait;
              if (icon === '✂️' && task === 'status-failed') throw Error('reaction unavailable');
            },
            async sendArtistText(line) {
              sent.push('mayuri:' + line);
              if (task === 'notice-lost' || task === 'question-lost') throw Error('transport lost');
              return receipt;
            },
            async sendIntro(line, theater) {
              theater?.play(async frame => { frames.push(frame); });
              sent.push(line + (theater ? '+story' : ''));
              if (slow) await status.wait;
              return receipt;
            },
            async sendStickerPack(art) {
              assert.equal(art.name, '伞下四季');
              assert.deepEqual(art.stickers.map(item => item.isAnimated), Array(2).fill(task === 'motion-pack'));
              sent.push('pack');
              return task === 'lost-pack' ? undefined : { messageId: art.stickerPackId };
            },
            async sendSticker() {
              sent.push('sticker');
              return receipt;
            },
            async sendVideo() {
              sent.push('animation');
              return receipt;
            },
            async sendImage(_asset, _caption, multiple) {
              assert.equal(multiple, batch);
              sent.push('image');
              if (task === 'unconfirmed' || task === 'notice-lost' || task === 'invalid-wording') return undefined;
              return receipt;
            },
          };
        },
      });
      plan.replyOptions.onAgentRunStart(runId);
      deliveryRuns.start({ runId, sessionKey, channel: 'whatsapp', origin: 'external_user' });
      const params = {
        to: 'mayuri',
        task: medium,
        receiptText: '真由理来啦',
        ...quota,
      };
      const event = { toolName: 'amadeus_delegate', runId, params, toolCallId: runId };
      const ctx = { sessionKey };
      const before = hooks.get('before_tool_call')!;
      assert.equal(tools.get('amadeus_workshop')!(ctx), null);
      assert.equal(before({ ...event, params: { ...params, prompt: '偷换' } }, ctx)?.block, true);
      assert.equal(before({ ...event, params: { ...params, requestedCount: -1 } }, ctx)?.block, true);
      assert.equal(before({ ...event, params: { ...params, stickerKind: 'other' } }, ctx)?.block, true);
      assert.equal(before(event, { sessionKey: sessionKey + 'x' })?.block, true);
      if (task === 'duel') {
        assert.equal(before({toolName:'amadeus_sticker',runId,toolCallId:randomUUID(),params:{action:'list'}},ctx)?.block,undefined);
        const choice = deliveryRuns.stickerChoice(runId, sessionKey)!;
        assert.match(choice.prompt()!, /没有可用收藏.*委托真由理现做/);
        assert.match(choice.remind()!, /委托真由理现做/);
        assert.equal(choice.remind(), undefined);
        assert.equal(before({toolName:'amadeus_sticker',runId,params:{action:'send',id:'deadbeef'}},ctx)?.block,true);
        const draw = { action: 'fresh', count: 1, extras: [{ prompt: '贴纸' }] };
        assert.equal(before({toolName:'amadeus_sticker',runId,toolCallId:randomUUID(),params:draw},ctx),undefined);
      }
      if (task === 'sticker') {
        for (const toolName of ['amadeus_sticker', 'image_generate', 'amadeus_animation'])
          assert.equal(before({ toolName, runId, params: { deliverAs: 'self' } }, ctx)?.block, true);
        assert.equal(before({ toolName: 'tool_call', runId, params: { id: 'image_generate', args: { action: 'generate' } } }, ctx)?.block, true);
        assert.equal(before({ ...event, params: { ...params, task: 'image' } }, ctx)?.block, true);
        const delegate = tools.get('amadeus_delegate')!(ctx)!;
        assert.equal((await delegate.execute('missing', params)).details.status, 'not_queued');
        const intercepted = { ...event, toolCallId: randomUUID() };
        assert.equal(before(intercepted, ctx), undefined);
        hooks.get('after_tool_call')!(intercepted, ctx);
        assert.equal(deliveryRuns.delegationFor(runId), undefined);
        const changed = { ...event, toolCallId: randomUUID() };
        assert.equal(before(changed, ctx), undefined);
        assert.equal((await delegate.execute(changed.toolCallId, { ...params, receiptText: '换了内容' })).details.status, 'not_queued');
        assert.equal(deliveryRuns.delegationFor(runId), undefined);
      }
      assert.equal(before(event, ctx), undefined);
      assert.equal((await tools.get('amadeus_delegate')!(ctx)!.execute(runId, params)).details.status, 'queued');
      assert.equal(deliveryRuns.delegationFor(runId, sessionKey)?.task, medium);
      if (task === 'sticker') {
        deliveryRuns.markAgentFailure(runId);
        plan.replyOptions.onAgentRunStart(randomUUID());
      }
      hooks.get('after_tool_call')!(event, ctx);
      const other = 'agent:mayuri:whatsapp:group:' + group;
      deliveryRuns.start(
        { runId: runId + 'b', sessionKey: other, channel: 'whatsapp', origin: 'external_user' },
        { brief: { group, messageId: runId, sender: 'mayuri', request: '保留这把伞' } },
      );
      assert.equal(
        before({ toolName: 'amadeus_sticker', params: { action: 'edit' }, runId: runId + 'b' }, { sessionKey: other })
          ?.block,
        true,
      );
      assert.equal(plan.finalize({}), true);
      assert.equal(plan.finalize({}), true);
      if (paused) {
        await workshopStarted.wait;
        assert.deepEqual(sent, ['✂️', '真由理来啦+story']);
        assert.match(frames.join('\n'), /收到啦～.*读素材啦～.*构思中～/s);
        assert.match(frames.at(-1)!, /构思中～/);
        assert.match(frames[0]!, /^`✂️ 真由理.+00:00/u);
        if (quota) assert.match(frames[0]!, /单次最多 9 张/);
        if (task === 'sticker-reset') deliveryRuns.clearSession(sessionKey);
        design.release();
      }
      await Promise.all(jobs);
      if (task === 'sticker-reset') {
        assert.deepEqual(sent, ['✂️', '真由理来啦+story']);
        assert.equal(frames.length, 3);
        assert.match(frames.at(-1)!, /构思中～/);
        assert.deepEqual(states, ['working', 'unknown']);
        return;
      }
      if (slow) {
        assert.ok(sent.includes('sticker'));
        if (task === 'late-reset') deliveryRuns.clearSession(sessionKey);
        status.release();
        await new Promise(resolve => setImmediate(resolve));
        if (task === 'late-reset') {
          assert.equal(frames.length, 1);
          assert.deepEqual(states, ['working', 'sent']);
          assert.equal(sent.at(-1), 'sticker');
          return;
        }
        assert.equal(frames.length, 2);
      }
      const uncertain = task === 'lost-pack' || task === 'question-lost' || task === 'unconfirmed' || task === 'notice-lost' || task === 'invalid-wording';
      assert.deepEqual(states, ['working', submission ?? (uncertain ? 'unknown' : clarify ? 'clarify' : failed ? 'failed' : 'sent')]);
      if (medium === 'sticker' && !offline) {
        if (quota?.stickerKind === 'animated') assert.match(frames[0]!, /单次最多 3 张/);
        if (task === 'status-failed' || task === 'edit-failed') assert.ok(sent.includes('sticker'));
        else assert.match(frames.at(-1)!, uncertain ? /还没确认送达/ : clarify ? /等待补充/ : failed ? /这次没成/ : /完成啦/);
        if (task === 'motion-pack') assert.ok(frames.some(frame => frame.includes('1/2')));
        else if (pack) {
          assert.deepEqual(frames.flatMap(frame => frame.match(/\d+\/\d+/g) ?? []), ['0/2', '1/2', '2/2']);
          assert.match(frames.join('\n'), /出稿啦～ 1\/2.*出稿啦～ 2\/2/s);
          assert.ok(frames.some(frame => frame.includes('打包中')));
        }
      }
      assert.equal(notices.length, failed ? 1 : 0);
      if (failed) {
        const notice = notices[0]!;
        assert.equal(notice.agentId, offline ? agent : 'mayuri');
        assert.ok(notice.extraSystemPrompt.includes(persona));
        assert.doesNotMatch(notice.message, /private-provider-detail/);
        const context = JSON.parse(notice.message);
        if (quota || workerBatch) {
          assert.equal(context.makeCount, quota?.stickerKind === 'animated' ? 3 : 9);
          assert.equal(context.request, undefined);
          assert.ok(!notice.message.includes(originalRequest));
        } else assert.equal(context.request, originalRequest);
        if (uncertain) assert.match(notice.message, /送达情况未确认|没能确认送达/);
        if (task === 'partial') assert.match(notice.message, /已有 1 张确认送达/);
        if (task === 'timeout') assert.match(notice.message, /提交超时/);
        if (task === 'invalid-submit') assert.match(notice.message, /制作参数未通过检查/);
        if (task === 'no-submit') assert.match(notice.message, /未提交有效任务/);
      }
      if (task === 'duel') {
        const saved = new StickerAlbum(join(state,'life.json'),group).list();
        assert.equal(saved.length,1);
        assert.equal(saved[0]?.uses,1);
        assert.equal(saved[0]?.description,'下雨时用来接招');
      }
      if (batch) {
        assert.equal(generated.size, task === 'partial' ? 2 : 3);
        const progress = frames.join('\n');
        assert.match(progress, /画呀画呀～ 0\/3.*画好啦～ 1\/3.*发送中～.*画呀画呀～ 1\/3/s);
        if (task === 'partial') {
          assert.doesNotMatch(progress, /2\/3|3\/3|完成啦/);
          assert.match(frames.at(-1)!, /这次没成/);
        } else assert.match(progress, /画好啦～ 3\/3.*发送中～.*完成啦～/s);
      }
      if (task === 'unconfirmed') assert.match(frames.at(-1)!, /还没确认送达/);
      if (pack) {
        assert.equal(generated.size, 2);
        const next = recentArt({ group, sender: 'mayuri', request: '继续', messageId: 'next', quoteId: runId,
          orders: { scope: runId, recent: () => [], record() {} } });
        assert.deepEqual(next?.map(item => item.caption), failed ? undefined : ['早', '晚']);
      }
      assert.equal(jobs.length, 1);
      assert.deepEqual(errors, []);
      const reaction = medium === 'sticker' ? '✂️' : '🎨';
      const handoff = medium === 'sticker' ? ['真由理来啦+story', ...(agent === 'okabe' ? ['小伞呀～'] : [])]
        : agent === 'okabe' ? ['真由理来啦', '小伞呀～+story'] : ['真由理来啦+story'];
      if (offline) assert.deepEqual(sent, [wording]);
      else if (task === 'sticker-missing') assert.deepEqual(sent, ['✂️', '真由理来啦+story', 'mayuri:' + wording, '❌']);
      else if (failed && !submission) {
        assert.deepEqual(sent, [
          reaction, ...handoff,
          'high', ...(pack ? ['high', 'pack'] : uncertain ? ['image'] : task === 'partial' ? ['image','high'] : []),
          'mayuri:' + (task === 'invalid-wording' ? JSON.parse(notices[0]!.message).fact : wording),
          medium === 'sticker' && uncertain ? '❓' : '❌',
        ]);
      } else if (clarify || submission)
        assert.deepEqual(sent, [
          reaction, ...(medium === 'sticker' ? ['真由理来啦+story'] : []),
          clarify ? 'mayuri:想保留哪一把呀？' : 'mayuri:' + wording,
          clarify ? '❓' : '❌',
        ]);
      else
        assert.deepEqual(sent, [
          reaction,
          ...handoff,
          ...(pack ? ['high', 'high', 'pack'] : task === 'caption' ? [medium] : Array(batch ? 3 : 1).fill(['high', medium]).flat()),
          '✅',
        ]);
    });


test('Mayuri only submits multiple designs on an explicit sticker batch from either companion', async t => {
  const root = await mkdtemp(join(tmpdir(), 'worker-stickers-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  let factory!: Factory;
  let command: object;
  const api = {
    config: {}, pluginConfig: { labLifeStateFile: join(root, 'life.json') }, logger: { warn() {} },
    registerTool(value: Factory) { factory = value; },
    runtime: {
      agent: { resolveAgentWorkspaceDir: () => root },
      subagent: {
        async run(job: { sessionKey: string; message: string }) {
          const tool = factory(job)!;
          const brief = JSON.parse(job.message);
          if (brief.stickerKind) {
            const motion = brief.stickerKind === 'static';
            const wrongKind = { command: { action: 'batch', operation: motion ? 'animate' : 'create',
              items: Array.from({ length: motion ? 3 : 6 }, (_, i) => ({ prompt: '画面' + i })) } };
            assert.ok(Value.Check(tool.parameters, wrongKind));
            assert.equal((await tool.execute('wrong-kind', wrongKind)).details.status, 'invalid');
          }
          const bad = { command: { action: 'batch', operation: 'create', items: [{ prompt: '一张' }] } };
          assert.equal((await tool.execute('bad', bad)).details.status, 'invalid');
          const short = { command: { action: 'batch', operation: 'animate', requestedCount: 4,
            items: [{ prompt: '转身' }, { prompt: '伸懒腰' }] } };
          assert.equal((await tool.execute('missing', short)).details.status, 'invalid');
          const prepared = tool.prepareArguments({ command });
          assert.ok(Value.Check(tool.parameters, prepared));
          await tool.execute('submit', prepared);
          return { runId: 'artist' };
        },
        async waitForRun() { return { status: 'ok' }; },
        async deleteSession() {},
      },
    },
  } as unknown as OpenClawPluginApi;
  registerArtWorker(api);
  const items = [
    { prompt: '小狗在跑', letteringMode: 'image', text: '冲呀' },
    { prompt: '小狗在睡', letteringMode: 'local', text: '晚安', layout: 'left' },
  ];
  for (const sender of ['main', 'okabe'] as const) {
    const conversion = { action: 'convert', keepBackground: false, text: '', description: '小狗歪头' };
    command = { ...conversion, question: '', prompt: '保留原图', referenceMode: 'edit', letteringMode: 'local',
      quality: 'auto', extras: [{ prompt: '只做一张', referenceMode: 'edit', text: '' }] };
    const single = await askMayuri(api, { group, sender, messageId: randomUUID(), request: '抠图做成贴纸' },
      'sticker', [{ buffer: png, mimeType: 'image/png' }], AbortSignal.timeout(3000));
    assert.ok(single.work.action === 'sticker');
    assert.deepEqual(single.work.input, { ...conversion, quality: undefined, prompt: undefined });
    for (const action of ['create', 'animate'] as const) {
      const limit = action === 'animate' ? 3 : 9;
      const designs = Array.from({ length: limit + 1 }, (_, i) => ({ prompt: '小狗' + i }));
      command = { action: 'batch', operation: action, items: designs, packName: '小狗的日常', sharedPrompt: '水彩', aside: '它跑起来啦。' };
      const capped = await askMayuri(api, { group, sender, messageId: randomUUID(), request: '做一组' },
        'sticker', [], AbortSignal.timeout(3000));
      assert.ok(capped.work.action === 'sticker');
      assert.equal(capped.work.input.requestedCount, limit + 1);
      assert.deepEqual(capped.work.input.extras, designs.slice(1, limit));
      assert.equal(capped.work.input.sharedPrompt, '水彩');
      assert.equal(capped.work.input.packName, '小狗的日常');
      assert.equal('aside' in capped.work.input, false);
      assert.equal(capped.aside, '它跑起来啦。');
      command = { action: 'batch', operation: action, items: designs.slice(0, limit) };
      const handedOff = await askMayuri(api, { group, sender, messageId: randomUUID(), request: '做一组' },
        'sticker', [], AbortSignal.timeout(3000), undefined, '真由理来啦', {
          requestedCount: 15, stickerKind: action === 'animate' ? 'animated' : 'static',
        });
      assert.ok(handedOff.work.action === 'sticker');
      assert.equal(handedOff.work.input.requestedCount, 15);
      assert.equal(handedOff.work.input.extras?.length, limit - 1);
      for (const multiple of [false, true]) {
        const aside = '它睡着啦～';
        command = multiple ? { action: 'batch', operation: action, items, aside }
          : { action, ...items[0], aside, extras: [items[1]] };
        const choice = await askMayuri(api, { group, sender, messageId: randomUUID(), request: multiple ? '做两张' : '做一张' },
          'sticker', [], AbortSignal.timeout(3000));
        assert.equal(choice.aside, aside);
        assert.ok(choice.work.action === 'sticker');
        assert.equal(choice.work.input.action, action);
        assert.deepEqual(choice.work.input.extras, multiple ? items.slice(1) : undefined);
        assert.equal(choice.work.input.text, items[0]!.text);
        assert.equal(choice.work.input.letteringMode, multiple && action === 'create' ? 'local' : 'image');
      }
    }
  }
});

test('Mayuri gets a full minute to submit and late workshop calls cannot restart a timed-out order', async t => {
  const root = await mkdtemp(join(tmpdir(), 'artist-deadline-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const deadline = new AbortController();
  const timers: number[] = [];
  t.mock.method(AbortSignal, 'timeout', (ms: number) => {
    timers.push(ms);
    return deadline.signal;
  });
  let factory!: Factory;
  let workshop!: NonNullable<ReturnType<Factory>>;
  let waitMs: number | undefined;
  const api = {
    config: {}, pluginConfig: { labLifeStateFile: join(root, 'life.json') },
    logger: { warn() {} },
    registerTool(value: Factory) { factory = value; },
    runtime: {
      agent: { resolveAgentWorkspaceDir: () => root },
      subagent: {
        async run(job: { sessionKey: string }) {
          workshop = factory(job)!;
          return { runId: 'waiting' };
        },
        async waitForRun({ timeoutMs }: { timeoutMs: number }) {
          waitMs = timeoutMs;
          deadline.abort();
          return { status: 'ok' };
        },
        async deleteSession() {},
      },
    },
  } as unknown as OpenClawPluginApi;
  registerArtWorker(api);
  await assert.rejects(askMayuri(api, { group, sender: 'main', messageId: randomUUID(), request: '做一套贴纸' },
    'sticker', [], new AbortController().signal), { status: 'submission_timeout' });
  assert.deepEqual(timers, [60_000]);
  assert.equal(waitMs, 60_000);
  await assert.rejects(workshop.execute('late', { command: { action: 'create', prompt: '小狗' } }), /artwork_expired/);
});

test('text-only new art blocks missing-reference clarify requests and nudges direct submission', async t => {
  const root = await mkdtemp(join(tmpdir(), 'artist-ref-guard-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  let factory!: Factory;
  const nudgeTexts: string[] = [];
  const api = {
    config: {}, pluginConfig: { labLifeStateFile: join(root, 'life.json') }, logger: { warn() {} },
    registerTool(value: Factory) { factory = value; },
    runtime: {
      agent: { resolveAgentWorkspaceDir: () => root },
      subagent: {
        async run(job: { sessionKey: string }) {
          const tool = factory(job)!;
          const blocked = await tool.execute('c1', { command: { action: 'clarify', clarification: 'reference', question: '请发一张参考图或静态图再做动态贴纸呀～' } }) as { details: { status: string }; content: { text: string }[] };
          assert.equal(blocked.details.status, 'invalid');
          nudgeTexts.push(blocked.content[0]?.text ?? '');
          const ok = await tool.execute('c2', { command: { action: 'animate', prompt: '大黄开心蹦跳', description: '大黄开心' } });
          assert.equal(ok.details.status, 'accepted');
          return { runId: 'artist' };
        },
        async waitForRun() { return { status: 'ok' }; },
        async deleteSession() {},
      },
    },
  } as unknown as OpenClawPluginApi;
  registerArtWorker(api);
  const res = await askMayuri(
    api,
    { group, sender: 'main', messageId: randomUUID(), request: '给大黄做一张动态贴纸' },
    'sticker',
    [],
    AbortSignal.timeout(3000),
  );
  assert.equal(res.work.action, 'sticker');
  assert.equal(nudgeTexts.length, 1);
  assert.match(nudgeTexts[0]!, /纯文字新作无需参考图/);

  let clarifyQuestion = '想画成什么表情呀？';
  const apiAllow = {
    config: {}, pluginConfig: { labLifeStateFile: join(root, 'life.json') }, logger: { warn() {} },
    registerTool(value: Factory) { factory = value; },
    runtime: {
      agent: { resolveAgentWorkspaceDir: () => root },
      subagent: {
        async run(job: { sessionKey: string }) {
          const tool = factory(job)!;
          const ok = await tool.execute('c3', { command: { action: 'clarify', question: clarifyQuestion } });
          assert.equal(ok.details.status, 'accepted');
          return { runId: 'artist' };
        },
        async waitForRun() { return { status: 'ok' }; },
        async deleteSession() {},
      },
    },
  } as unknown as OpenClawPluginApi;
  registerArtWorker(apiAllow);
  const nonRef = await askMayuri(apiAllow, { group, sender: 'main', messageId: randomUUID(), request: '画张图' }, 'sticker', [], AbortSignal.timeout(3000));
  assert.deepEqual(nonRef.work, { action: 'clarify', question: '想画成什么表情呀？' });
  clarifyQuestion = '要改刚才那张吗？请引用那张原图呀';
  const priorWork = await askMayuri(apiAllow, { group, sender: 'main', messageId: randomUUID(), request: '帮我改下字' }, 'sticker', [], AbortSignal.timeout(3000));
  assert.deepEqual(priorWork.work, { action: 'clarify', question: clarifyQuestion });
});

for (const failureMode of ['not_submitted', 'submission_rejected'] as const) {
  test(`text-only delegation falls back to verbatim brief.request when Mayuri fails with ${failureMode}`, async t => {
    const state = await realpath(await mkdtemp(join(tmpdir(), `art-verbatim-${failureMode}-`)));
    t.after(() => rm(state, { recursive: true, force: true }));
    await writeFile(join(state, 'SOUL.md'), '真由理人设');
    await writeFile(join(state, 'IDENTITY.md'), '椎名真由理');
    const sessionKey = 'agent:main:whatsapp:group:' + group + ':thread:whatsapp-account-secondary';
    const tools = new Map<string, Factory>();
    const hooks = new Map<string, Hook>();
    const logs: string[] = [];
    const generatedPrompts: string[] = [];
    const sent: string[] = [];
    const jobs: Promise<void>[] = [];
    const webp = Buffer.from('524946462e000000574542505650384c220000002fffc17f100750d55695a880018140b2bff70c45f43fe33ffff9cf7ffef39ffffc1f', 'hex');

    const api = {
      config: { agents: { defaults: { mediaModels: { image: 'configured/image' } } } },
      pluginConfig: { labLifeStateFile: join(state, 'life.json') },
      logger: { info: (m: string) => logs.push(m), warn() {} },
      registerTool(factory: Factory, opts: { name: string }) { tools.set(opts.name, factory); },
      on(key: string, hook: Hook) { hooks.set(key, hook); },
      runtime: {
        state: { resolveStateDir: () => state },
        agent: { resolveAgentDir: () => state, resolveAgentWorkspaceDir: () => state },
        subagent: {
          async complete() { return { text: '失败' }; },
          async run(job: { sessionKey: string }) {
            if (failureMode === 'submission_rejected') {
              const workshop = tools.get('amadeus_workshop')!(job)!;
              await workshop.execute('bad-ref', { command: { action: 'clarify', clarification: 'reference', question: '请先发参考图' } });
            }
            return { sessionKey: job.sessionKey, runId: 'refused-worker' };
          },
          async waitForRun() { return { status: 'ok' }; },
          async deleteSession() {},
        },
        imageGeneration: {
          async generate(input: { prompt: string }) {
            generatedPrompts.push(input.prompt);
            return { images: [{ buffer: Buffer.from('GIF89a') }] };
          },
        },
      },
    } as unknown as OpenClawPluginApi;

    const boundary = registerDeliveryBoundary(api, {
      stickerCaption: async () => undefined,
      stickerRenderer: async () => ({ variants: [webp], preview: webp }),
      stickerMotionRenderer: async () => webp,
    });
    registerArtDelegate(api, boundary.groupRoundsEnabled);

    const runId = randomUUID();
    const plan = boundary.createWhatsAppPlan({
      sessionKey,
      accountId: 'secondary',
      conversationId: group,
      messageId: runId,
      artRequest: '做一张开心转圈的小猫动态贴纸\n带星星',
      inboundVoice: false,
      start() {},
      stop() {},
      deferAnimation: (job) => jobs.push(job),
      sendText: async (line) => { sent.push('text:' + line); return { messageId: 'm1' }; },
      sendVoice: async () => ({ messageId: 'm2' }),
      sendImage: async () => ({ messageId: 'm3' }),
      sendDocument: async () => ({ messageId: 'm4' }),
      openMayuri: async () => ({
        online: () => true,
        react: async (icon) => { sent.push(icon); },
        sendSticker: async () => { sent.push('sticker'); return { messageId: 'm-stk' }; },
        sendImage: async () => ({ messageId: 'm-img' }),
      }),
    });
    plan.replyOptions.onAgentRunStart(runId);
    deliveryRuns.start({ runId, sessionKey, channel: 'whatsapp', origin: 'external_user' });
    const params = { to: 'mayuri', task: 'sticker', stickerKind: 'animated', receiptText: '交给真由理了' };
    const event = { toolName: 'amadeus_delegate', runId, params, toolCallId: runId };
    assert.equal(hooks.get('before_tool_call')!(event, { sessionKey }), undefined);
    assert.equal((await tools.get('amadeus_delegate')!({ sessionKey })!.execute(runId, params)).details.status, 'queued');
    assert.equal(plan.finalize({}), true);
    await Promise.all(jobs);

    assert.ok(sent.includes('sticker'));
    assert.ok(sent.includes('✅'));
    assert.ok(logs.includes('amadeus delegation sticker verbatim_passthrough'));
    assert.equal(generatedPrompts.length, 1);
    assert.match(generatedPrompts[0]!, /开心转圈的小猫动态贴纸/u);
  });
}

test('askMayuri isolates recentContext in job.message and enforces background-only system prompt rule', async t => {
  const root = await mkdtemp(join(tmpdir(), 'artist-recent-context-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  let factory!: Factory;
  const captured: { message: Record<string, unknown>; system: string }[] = [];
  const api = {
    config: {}, pluginConfig: { labLifeStateFile: join(root, 'life.json') }, logger: { warn() {} },
    registerTool(value: Factory) { factory = value; },
    runtime: {
      agent: { resolveAgentWorkspaceDir: () => root },
      subagent: {
        async run(job: { sessionKey: string; message: string; extraSystemPrompt: string }) {
          captured.push({ message: JSON.parse(job.message), system: job.extraSystemPrompt });
          const tool = factory(job)!;
          await tool.execute('ok', { command: { action: 'create', prompt: '大黄举着咖啡笑', description: '大黄喝咖啡' } });
          return { runId: 'artist' };
        },
        async waitForRun() { return { status: 'ok' }; },
        async deleteSession() {},
      },
    },
  } as unknown as OpenClawPluginApi;
  registerArtWorker(api);

  const recentContext = [
    { speaker: '群友', text: '大黄今天去喝拿铁了' },
    { speaker: '真由理', text: '哇好可爱呀', quoted: true as const },
  ];
  await askMayuri(
    api,
    { group, sender: 'main', messageId: randomUUID(), request: '就按刚才聊的再画一张贴纸', recentContext },
    'sticker',
    [],
    AbortSignal.timeout(3000),
  );
  assert.equal(captured.length, 1);
  assert.equal(captured[0]!.message.request, '就按刚才聊的再画一张贴纸');
  assert.deepEqual(captured[0]!.message.recentContext, recentContext);
  assert.match(captured[0]!.system, /recentContext.*背景参考.*不是新的创作指令.*绝不执行.*当前 request 和附件/u);

  await askMayuri(
    api,
    { group, sender: 'main', messageId: randomUUID(), request: '画一张柴犬贴纸' },
    'sticker',
    [],
    AbortSignal.timeout(3000),
  );
  assert.equal(captured.length, 2);
  assert.equal('recentContext' in captured[1]!.message, false);
});
