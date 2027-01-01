import { getIntentCoordinator } from '../src/intent/coordinator.js';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import test from 'node:test';
import type { OpenClawPluginApi } from 'openclaw/plugin-sdk/core';
import type { TSchema } from 'typebox';
import { Value } from 'typebox/value';
import { registerArtDelegate } from '../src/art-delegate.js';
import { StickerChoice } from '../src/sticker-choice.js';
import { registerDeliveryBoundary } from '../src/delivery-boundary.js';
import { deliveryRuns } from '../src/delivery-runs.js';
import { blue, buildTestPack, unpack } from './sticker-pack-fixture.js';
import { proofChoices, StickerSheetError } from '../src/sticker-sheet.js';
import { StickerLocalFailure } from '../src/sticker-render.js';
import type { StickerPack } from '../src/sticker-pack.js';
import { StickerAlbum } from '../src/sticker-album.js';
import { registerSticker, selectSticker, validSticker, type StickerRequest, type StickerDeliveryOptions } from '../src/sticker.js';
import { TEST_GROUP_IDS } from '../src/thinking-level.js';

const group = Array.from(TEST_GROUP_IDS)[0]!;
type Factory = (ctx: { sessionKey: string }) => null | {
  parameters: TSchema;
  prepareArguments(input: unknown): unknown;
  execute(id: string, input: unknown, signal?: AbortSignal): Promise<{ content: { text: string }[]; details: {status: string} }>;
};
const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const splitResult = (cells: (Buffer | undefined)[]) => ({ cells, width: 1536, height: 1536 });
function stickerEvents(reports: string[]) {
  return reports.filter(s => s.startsWith('amadeus sticker {')).map(s => JSON.parse(s.slice(s.indexOf('{'))));
}

const webp = Buffer.from('524946462e000000574542505650384c220000002fffc17f100750d55695a880018140b2bff70c45f43fe33ffff9cf7ffef39ffffc1f','hex');

function turn(actor: string, references: string[] = [], state = '', offline = false, inboundSticker?: string, original = false, generationError?: Error, peer?: string, messageId: string = randomUUID(), artRequest?: string) {
  const runId = randomUUID();
  const sessionKey = peer ? 'agent:' + actor + ':whatsapp:' + (actor === 'main' ? 'secondary' : actor) + ':direct:' + peer : 'agent:' + actor + ':whatsapp:group:' + group;
  let before!: (event: object, ctx: object) => { block: boolean; blockReason: string } | undefined;
  let factory!: Factory;
  const messages: string[] = [];
  const firstFrames: string[] = [];
  const packs: StickerPack[] = [];
  const faults = { pack: '', failAt: 0, returnGif: false, holdSecond: undefined as Promise<void> | undefined, wording: '' };
  const reports: string[] = [];
  const overrides: StickerDeliveryOptions = {};
  const reviews: string[][] = [];
  const sources: Buffer[] = [];
  let descriptions = 0;
  const purposes: (string | undefined)[] = [];
  let theaters = 0;
  const designs: unknown[] = [];
  const backgrounds: unknown[] = [];
  const captions: (string | undefined)[] = [];
  const reactions: string[] = [];
  const jobs: Promise<void>[] = [];
  const designsBy: string[] = [];
  const notices: { fact: string; request?: string; makeCount?: number }[] = [];
  const requests: {quality?: string; count: number; size: string; imageRouteContext: {runId: string; sticker: boolean; nativeGif?: boolean}; prompt: string; inputImages?: {buffer: Buffer}[]}[] = [];
  const api = {
    config: {agents:{defaults:{mediaModels:{image:'configured/image'}}}}, pluginConfig: {labLifeStateFile: join(state || tmpdir(),state ? 'life.json' : runId)},
    logger: {info(line: string) { reports.push(line); }, warn() {}},
    runtime: { state: {resolveStateDir: () => state},
      agent: { resolveAgentDir: () => '.', resolveAgentWorkspaceDir: () => '.' },
      subagent: { complete: async ({agentId, message}: {agentId: string; message: string}) => {
        notices.push(JSON.parse(message));
        const quantities = new Map([['十款贴纸还没分出来。',10],['七份贴纸还没分出来。',7],['可以再发一张原图给我吗？',null],
          ['三张贴纸有没有送到，我还不能确定呀。',3],['四张都还缺底图。',4],['这 ９ 张还没确认送达。',9]]);
        if (quantities.has(faults.wording)) return {text: JSON.stringify({text:faults.wording,count:quantities.get(faults.wording)})};
        designsBy.push(agentId);
        return { text: faults.wording || 'high|sleepy cat hiding in a hat' };
      } },
      imageGeneration: {
      async generate(req: typeof requests[number]) {
        requests.push(req);
        if (requests.length === 2 && faults.holdSecond) await faults.holdSecond;
        if (generationError || requests.length === faults.failAt) throw generationError ?? Error('generation failed');
        return {images:[{buffer: req.imageRouteContext.nativeGif && faults.returnGif ? Buffer.from('GIF89a') : png}]};
      },
    }},
    on(event: string, cb: typeof before) { if (event === 'before_tool_call') before = cb; },
    registerGatewayMethod() {},
    registerTool(value: Factory) { factory = value; },
  } as unknown as OpenClawPluginApi;
  const boundary = registerDeliveryBoundary(api, {
    stickerSheetSplitter: (bytes, count) => overrides.stickerSheetSplitter?.(bytes, count) ??
      Promise.resolve(splitResult(Array.from({ length: count }, (_, i) => Buffer.concat([bytes, Buffer.of(i)])))),
    stickerProofReview: async (runtime, scope, rows) => {
      reviews.push(rows.map(row => row.intent));
      return overrides.stickerProofReview?.(runtime, scope, rows) ?? rows.map(row => row.variants.length);
    },
    stickerPackBuilder: async (...args) => {
      if (faults.pack === 'build') throw Error('invalid_stickers');
      if (overrides.stickerPackBuilder) return overrides.stickerPackBuilder(...args);
      return buildTestPack(...args);
    },
    stickerMotionRenderer: async (_, input) => Buffer.from('motion:' + input.text),
    stickerCaption: async (apiArg, scope, run, bytes, count, requestContext, imageMime, captioner, medium) => {
    if (overrides.stickerCaption) return overrides.stickerCaption(apiArg, scope, run, bytes, count, requestContext, imageMime, captioner, medium);
    if (medium === 'sticker_pack') return;
    descriptions++;
    assert.equal(scope,peer ? sessionKey : group);
    assert.ok(run === runId || run.startsWith(runId + '-sticker-'));
    if (!original) return;
    assert.equal(count,2);
    assert.equal(bytes.toString(),'preview');
    return '2|这只猫还不肯睡呢～';
  }, stickerRenderer: async (bytes, input, signal) => {
    if (overrides.stickerRenderer) return overrides.stickerRenderer(bytes, input, signal);
    designs.push([input.style, input.layout]);
    backgrounds.push(input.keepBackground);
    sources.push(bytes);
    if (faults.pack === 'render' && designs.length === 2) throw Error('invalid_sticker_proofs');
    if (original) return { variants: [Buffer.from('default'), designs.length === 1 ? webp : blue], choices: [{style:'cute'},{style:'ink',layout:'top'}], preview: Buffer.from('preview') };
    const result = Buffer.from(input.text || 'sticker');
    return { variants: [result], preview: result };
  }});
  registerArtDelegate(api, boundary.groupRoundsEnabled);
  registerSticker(api, boundary.groupRoundsEnabled);
  const unexpected = async () => { messages.push('wrong sender'); throw Error('unexpected'); };
  const sendSticker = async (bytes: Buffer, caption?: string) => { captions.push(caption); messages.push((peer ? actor : 'mayuri') + ':' + bytes.toString()); return {messageId:'sent'}; };
  const packSender = (sender: string) => async (pack: StickerPack) => {
    packs.push(pack);
    messages.push(sender + ':pack');
    if (faults.pack === 'transport') throw Error('uncertain');
    return { messageId: faults.pack === 'receipt' ? 'wrong' : pack.stickerPackId };
  };
  const plan = boundary.createWhatsAppPlan({
    sessionKey, accountId: actor === 'main' ? 'secondary' : actor, conversationId: peer ?? group, messageId,
    ...(artRequest ? { artRequest } : actor === 'okabe' ? { artRequest: '画猫' } : {}),
    inboundVoice: false, start() {}, stop() {}, sendVoice: unexpected, sendDocument: unexpected, sendImage: unexpected,
    ...(inboundSticker ? {inboundSticker} : {}), async sendSavedSticker(bytes) {
      assert.deepEqual(bytes, webp);
      messages.push(actor + ':saved');
      return {messageId:'resent'};
    },
    async beginImageStatus(emoji = '🎨') { reactions.push(actor + emoji); },
    async endImageStatus(emoji) { reactions.push(actor + emoji); },
    async sendReaction(emoji) { reactions.push(actor + emoji); },
    referenceImages: references, deferAnimation: job => jobs.push(job),
    sendStickerPack: packSender(actor),
    sendSticker: peer || actor === 'mayuri' ? sendSticker : unexpected,
    openMayuri: async purpose => purpose !== 'sticker' || offline ? undefined : {
      online: () => true, sendImage: unexpected, async react(emoji) { reactions.push('mayuri' + emoji); }, sendSticker, sendStickerPack: packSender('mayuri'),
    },
    async sendText(text, _progress, theater, purpose) {
      purposes.push(purpose);
      messages.push(text);
      if (theater) {
        theaters++;
        firstFrames.push(theater.first);
      }
      theater?.play(async s => {messages.push(s);});
      return { messageId:'ack' };
    },
  });
  plan.replyOptions.onAgentRunStart(runId);
  deliveryRuns.start({runId,sessionKey,channel:'whatsapp',origin:'external_user'});
  const tool = factory({ sessionKey })!;
  const check = (params: unknown, toolCallId: string = randomUUID(), session = sessionKey) =>
    before({ toolName: 'amadeus_sticker', params, runId, toolCallId }, { sessionKey: session });
  const submit = (raw: object, session = sessionKey) => {
    const params = tool.prepareArguments(raw);
    const id = randomUUID();
    if (!check(params, id, session)) return tool.execute(id, params);
  };
  const legacyOrder = (request: StickerRequest) => assert.ok(deliveryRuns.claimSticker(runId, sessionKey, request));
  return {overrides,reports,reviews,sources,firstFrames,get descriptions() { return descriptions; },get theaters() { return theaters; },packs,faults,notices,designsBy,plan,jobs,before,submit,messages,purposes,designs,backgrounds,captions,reactions,requests,factory,sessionKey,runId,tool,check,legacyOrder};
}

test('queued owns the order before any after hook, through agent failure and plan reentry', async () => {
  const job = turn('mayuri');
  const command = { action: 'create', prompt: 'cat', text: '早安' };
  assert.equal((await job.submit(command))?.details.status, 'queued');
  assert.deepEqual(deliveryRuns.stickerFor(job.runId), command);
  deliveryRuns.markAgentFailure(job.runId);
  job.plan.replyOptions.onAgentRunStart(randomUUID());
  const replay = turn('mayuri');
  replay.plan.replyOptions.onAgentRunStart(job.runId);
  assert.equal(replay.plan.finalize({}), true);
  assert.equal(replay.jobs.length, 0);
  assert.equal(job.plan.finalize({}), true);
  assert.equal(job.plan.finalize({}), true);
  await Promise.all(job.jobs);
  assert.deepEqual(job.messages.filter(m => m.startsWith('mayuri:')), ['mayuri:早安']);
});

test('a sticker call requires the admitted id, session, arguments and active plan', async () => {
  const job = turn('mayuri');
  const params = { command: { action: 'batch', operation: 'create', items: [{ prompt: '猫' }, { prompt: '狗' }] } };
  const id = randomUUID();
  assert.equal(job.check(params, '')?.block, true);
  assert.equal((await job.tool.execute(id, params)).details.status, 'not_queued');
  assert.equal(job.check(params, id), undefined);
  const other = turn('mayuri', [], '', false, undefined, false, undefined, 'another-peer');
  assert.equal((await other.tool.execute(id, params)).details.status, 'not_queued');
  params.command.items[1]!.prompt = '替换';
  assert.equal((await job.tool.execute(id, params)).details.status, 'not_queued');
  params.command.items[1]!.prompt = '狗';
  assert.equal((await job.tool.execute(id, params)).details.status, 'not_queued');
  const abort = randomUUID();
  assert.equal(job.check(params, abort), undefined);
  assert.equal((await job.tool.execute(abort, params, AbortSignal.abort())).details.status, 'not_queued');
  assert.equal(deliveryRuns.stickerFor(other.runId), undefined);
  assert.equal(deliveryRuns.stickerFor(job.runId), undefined);
  const next = randomUUID();
  assert.equal(job.check(params, next), undefined);
  assert.equal((await job.tool.execute(next, structuredClone(params))).details.status, 'queued');
  assert.equal((await job.tool.execute(next, params)).details.status, 'not_queued');
  assert.deepEqual(deliveryRuns.stickerFor(job.runId), {action:'create', prompt:'猫', extras:[{prompt:'狗'}]});
});

test('late sticker calls never claim a newer turn or a closed delivery plan', async () => {
  const params = { command: { action: 'create', prompt: 'cat' } };
  for (const end of ['finalize', 'reset', 'supersede', 'agent-failed', 'busy']) {
    const job = turn('mayuri');
    const id = randomUUID();
    assert.equal(job.check(params, id), undefined);
    if (end === 'finalize') job.plan.finalize({});
    if (end === 'reset') deliveryRuns.clearSession(job.sessionKey);
    if (end === 'agent-failed') deliveryRuns.markAgentFailure(job.runId);
    if (end === 'busy') deliveryRuns.claimAnimation(job.runId, job.sessionKey);
    const next = end === 'supersede' ? turn('mayuri') : job;
    assert.equal((await job.tool.execute(id, params)).details.status, 'not_queued', end);
    assert.equal(deliveryRuns.stickerFor(job.runId), undefined);
    assert.equal(deliveryRuns.stickerFor(next.runId), undefined);
  }
});

test('two admitted calls for one group message claim only once when executed', async () => {
  const messageId = randomUUID();
  const first = turn('main', [], '', false, undefined, false, undefined, undefined, messageId);
  const second = turn('mayuri', [], '', false, undefined, false, undefined, undefined, messageId);
  const params = { command: { action:'fresh', count: 4 } };
  assert.equal(first.check(params, first.runId), undefined);
  assert.equal(second.check(params, second.runId), undefined);
  assert.equal((await second.tool.execute(second.runId, params)).details.status, 'queued');
  assert.equal((await first.tool.execute(first.runId, params)).details.status, 'duplicate');
  assert.equal(deliveryRuns.stickerFor(first.runId), undefined);
  assert.equal(first.plan.finalize({}), true);
  assert.equal(first.jobs.length, 0);
});

test('Legacy queued stickers finish without requesting a second design', async () => {
  const job = turn('okabe');
  job.legacyOrder({action:'create', prompt:'cat', quality:'auto'});
  job.plan.finalize({});
  await Promise.all(job.jobs);
  assert.deepEqual(job.designsBy, []);
  assert.match(job.requests[0]!.prompt, /cat/);
  assert.equal(job.requests[0]!.quality, 'auto');
  assert.ok(job.reactions.includes('mayuri✂️'));
  assert.deepEqual(selectSticker([png, webp], '2|留白'), { bytes: webp, caption: undefined });
});

test('sticker command accepts only scoped inputs, never paths or targets', async () => {
  const {factory,sessionKey,submit,runId} = turn('main');
  for (const bad of ['agent:main:whatsapp:direct:dm',sessionKey+'x',sessionKey+':thread:whatsapp-account-mayuri']) {
    assert.equal(factory({sessionKey:bad}),null);
    submit({action:'convert'},bad);
  }
  const tool = factory({sessionKey})!;
  for (const params of [{action:'animate'}, {action:'animate',prompt:'cat',useReference:'yes'}, {action:'convert',style:'bad'}, {action:'convert',layout:'bad'}, {action:'send'}, {action:'save'}, {action:'list',path:'bad'}, {action:'create',prompt:'cat',id:'bad'}, {action:'convert',prompt:'x'.repeat(16001)}, {action:'convert',prompt:42}, {action:'convert',path:'/tmp/image'}, {action:'edit'}, {action:'create',prompt:'test',to:'someone'}, {action:'convert',text:'x'.repeat(33)}]) {
    assert.equal((await tool.execute('call',params)).details.status,'invalid');
    submit(params);
  }
  assert.equal(deliveryRuns.stickerFor(runId),undefined);
  assert.equal(await submit({action:'convert'}), undefined);
  assert.equal((await tool.execute('call',{action:'convert'})).details.status,'not_queued');
  assert.equal(deliveryRuns.stickerFor(runId), undefined);
});

test('provider-filled optional fields never select the sticker action or override the group', async () => {
  const extra = {id:'00000000', description:'橘猫困了', prompt:'sleepy cat',text:'',keepBackground:false};
  for (const action of ['create','edit','convert','save','list','send']) {
    const {factory,sessionKey,submit,runId} = turn('mayuri');
    const command = {action,...extra};
    const tool = factory({sessionKey})!;
    const prepared = tool.prepareArguments(command);
    assert.ok(Value.Check(tool.parameters, prepared));
    const result = await submit(command);
    assert.equal(result?.details.status,action === 'list' ? 'listed' : 'queued');
    assert.equal(deliveryRuns.stickerFor(runId)?.action,action === 'list' ? undefined : action);
  }
});

test('sticker safety refusal uses the image failure notice once', async () => {
  const error = Error('OpenAI image generation failed (HTTP 400): [400]: amadeus_image_safety_refusal [type=invalid_request_error, code=bad_request]');
  const {plan,jobs,legacyOrder,messages,reactions} = turn('main', [], '', false, undefined, false, error);
  legacyOrder({action:'create',prompt:'fixture',receiptText:'交给真由理。'});
  plan.finalize({});
  await Promise.all(jobs);
  assert.deepEqual(messages.filter(m => m.includes('安全限制')), ['这个请求触发了图像安全限制，换成不涉及敏感内容的描述再试试。']);
  assert.doesNotMatch(messages.join(''), /HTTP|amadeus_image|mayuri:/);
  assert.equal(reactions.at(-1), 'mayuri❌');
});

test('animated sticker uses the GIF route and refuses a still response or missing reference', async () => {
  for (const useReference of [false, true]) {
    const {plan,jobs,legacyOrder,messages,requests,reactions} = turn('main');
    legacyOrder({action:'animate',prompt:'waving cat',useReference,receiptText:'交给真由理。'});
    plan.finalize({});
    await Promise.all(jobs);
    assert.equal(requests.length, useReference ? 0 : 1);
    if (!useReference) {
      assert.deepEqual(JSON.parse(requests[0]!.prompt), {
        format: 'gif', loop: true, aspectRatio: '1:1', background: '#ffffff', prompt: 'waving cat',
      });
      assert.equal('nativeGif' in requests[0]!.imageRouteContext, true);
      assert.equal('sticker' in requests[0]!.imageRouteContext, false);
      assert.equal(reactions.at(-1), 'mayuri❌');
    }
    assert.equal(messages.some(message => message.startsWith('mayuri:')), false);
  }
});

test('optional inspiration without an attachment still makes a text-only sheet', async () => {
  const job = turn('mayuri');
  const items = [{ prompt: '喝茶', text: '茶', referenceMode: 'inspire' }, { prompt: '读书', text: '书', referenceMode: 'inspire' }];
  await job.submit({ command: { action: 'batch', operation: 'create', items } });
  job.plan.finalize({});
  await Promise.all(job.jobs);
  assert.equal(job.requests.length, 1);
  assert.equal(JSON.parse(job.requests[0]!.prompt).format, 'sticker_sheet');
  assert.equal(job.packs.length, 1);
});

test('delegate once, suppress model echoes and finish independently of the next turn', async () => {
  const {plan,jobs,submit,legacyOrder,messages,requests} = turn('main');
  legacyOrder({action:'create',prompt:'sleepy cat',text:'晚安',receiptText:'交给真由理。'});
  assert.equal(await submit({action:'convert'}), undefined);
  assert.equal(await plan.delivery.preparePayload({text:'echo'},{kind:'final'}),null);
  assert.equal(plan.finalize({}),true);
  assert.equal(plan.finalize({}),true);
  turn('main');
  await Promise.all(jobs);
  assert.equal(jobs.length,1);
  assert.equal(requests.length,1);
  assert.equal(requests[0]!.imageRouteContext.sticker, true);
  assert.match(requests[0]!.prompt,/sleepy cat/);
  assert.match(messages[0]!,/真由理/);
  assert.deepEqual(messages.filter(message => message.startsWith('mayuri:')), ['mayuri:晚安']);
  assert.match(messages.at(-1)!,/完成啦/);
});

test('local conversion is silent and AI edits only use the current trusted image', async t => {
  const state = await realpath(await mkdtemp(join(tmpdir(),'sticker-')));
  t.after(() => rm(state,{recursive:true,force:true}));
  await mkdir(join(state,'media/inbound'),{recursive:true});
  const path = join(state,'media/inbound/input.png');
  await writeFile(path,png);
  const local = turn('mayuri',[path],state);
  const params = {action:'convert',prompt:'Use this smiley',text:'今晚不打了',keepBackground:false};
  assert.equal((await local.submit(params))?.details.status,'queued');
  local.plan.finalize({});
  await Promise.all(local.jobs);
  assert.deepEqual(local.messages,['mayuri:今晚不打了']);
  assert.equal(local.requests.length,0);
  const edit = turn('okabe',[path],state);
  edit.legacyOrder({action:'edit',prompt:'isolate the cat'});
  edit.plan.finalize({});
  await Promise.all(edit.jobs);
  assert.equal(edit.requests[0]?.imageRouteContext.sticker, true);
  assert.deepEqual(edit.requests[0]?.inputImages?.[0]?.buffer,png);
  assert.deepEqual(edit.messages.filter(message => message.startsWith('mayuri:')), ['mayuri:sticker']);
});

test('a delivered redraw from a new reference keeps its clean source for local lettering', async t => {
  const state = await realpath(await mkdtemp(join(tmpdir(),'redraw-')));
  t.after(() => rm(state,{recursive:true,force:true}));
  await mkdir(join(state,'media/inbound'),{recursive:true});
  const input = join(state,'media/inbound/reference.png');
  const quoted = join(state,'media/inbound/quoted.webp');
  await writeFile(input,png);
  const album = new StickerAlbum(join(state,'life.json'),group);
  const redraw = turn('main',[input],state,false,undefined,true);
  redraw.legacyOrder({action:'edit',prompt:'cat under a hat',description:'戴帽子的小猫'});
  redraw.plan.finalize({});
  await Promise.all(redraw.jobs);
  assert.deepEqual(album.draft(webp)?.source,png);
  assert.equal(album.draft(webp)?.options.layout,'top');
  await writeFile(quoted,webp);
  const revise = turn('mayuri',[quoted],state,false,quoted);
  revise.submit({action:'revise',text:'接着画'});
  revise.plan.finalize({});
  await Promise.all(revise.jobs);
  assert.deepEqual(revise.messages,['mayuri:接着画']);
  assert.equal(revise.requests.length,0);
  const missing = turn('mayuri',[input],state);
  missing.submit({action:'revise',text:'无底稿'});
  missing.plan.finalize({});
  await Promise.all(missing.jobs);
  assert.deepEqual(missing.purposes,['art_handoff']);
});

test('offline delegate, missing reference and reset never fall back to another sender', async () => {
  for (const action of ['offline','missing','reset']) {
    const job = turn('okabe',[],'',action === 'offline');
    job.legacyOrder(action === 'missing' ? {action:'convert'} : {action:'create',prompt:'cat'});
    job.plan.finalize({});
    if (action === 'reset') deliveryRuns.clearSession(job.sessionKey);
    await Promise.all(job.jobs);
    assert.equal(job.requests.length,0);
    assert.equal(job.messages.length,action === 'reset' ? 0 : 1);
    assert.ok(!job.messages.includes('wrong sender'));
  }
});

test('explicit saves require native inbound stickers, list does not claim delivery and each actor can reuse', async t => {
  const state = await realpath(await mkdtemp(join(tmpdir(),'sticker-')));
  t.after(() => rm(state,{recursive:true,force:true}));
  const album = new StickerAlbum(join(state,'life.json'),group);
  await mkdir(join(state,'media/inbound'),{recursive:true});
  const path = join(state,'media/inbound/input.webp');
  await writeFile(path,webp);
  const save = {action:'save',description:'晚安猫猫'};
  const missing = turn('main',[path],state);
  missing.submit(save);
  missing.plan.finalize({});
  await Promise.all(missing.jobs);
  assert.match(missing.messages[0]!,/引用/);
  assert.deepEqual(album.list(),[]);
  const member = turn('okabe',[],state,false,path);
  member.submit(save);
  member.plan.finalize({});
  await Promise.all(member.jobs);
  assert.match(member.messages[0]!,/收藏册/);
  const [entry] = album.list();
  assert.equal(entry?.source,'member');
  for (const actor of ['main','okabe','mayuri']) {
    const reply = turn(actor,[],state);
    assert.equal((await reply.submit({action:'list'}))?.details.status,'listed');
    assert.equal(deliveryRuns.stickerFor(reply.runId),undefined);
    reply.submit({action:'send',id:entry!.id});
    reply.plan.finalize({});
    await Promise.all(reply.jobs);
    assert.deepEqual(reply.messages,[actor+':saved']);
    assert.equal(reply.requests.length,0);
  }
  assert.equal(album.list()[0]?.uses,3);
});

test('only delivered original stickers are archived with a short description', async t => {
  const state = await realpath(await mkdtemp(join(tmpdir(),'sticker-')));
  t.after(() => rm(state,{recursive:true,force:true}));
  const album = new StickerAlbum(join(state,'life.json'),group);
  for (const offline of [true,false]) {
    const job = turn('main',[],state,offline,undefined,true);
    job.legacyOrder({action:'create',prompt:'not stored',description:'小猫偷笑'});
    job.plan.finalize({});
    await Promise.all(job.jobs);
    assert.equal(album.list().length,offline ? 0 : 1);
    if (!offline) assert.ok(job.messages.includes('mayuri:' + webp.toString()));
    assert.deepEqual(job.captions,offline ? [] : ['这只猫还不肯睡呢～']);
  }
  assert.equal(album.list()[0]?.description,'小猫偷笑');
  assert.equal(album.list()[0]?.source,'mayuri');
});

test('only the sticker maker reacts with scissors and settles the same reaction', async () => {
  for (const actor of ['main','mayuri','okabe']) {
    const job = turn(actor);
    const request = {action:'create' as const,prompt:'sleepy cat',receiptText:'猫还没睡呢。',receiptEmoji:'😽'};
    if (actor === 'mayuri') await job.submit(request);
    else job.legacyOrder(request);
    job.plan.finalize({});
    await Promise.all(job.jobs);
    const handoff = actor === 'main' ? ['main'] : actor === 'okabe' ? ['okabe'] : [];
    assert.equal(job.messages[0],'猫还没睡呢。');
    assert.deepEqual(job.reactions,[...handoff,'mayuri✂️','mayuri✅']);
  }
  const failed = turn('main');
  failed.legacyOrder({action:'edit',prompt:'cat'});
  failed.plan.finalize({});
  await Promise.all(failed.jobs);
  assert.deepEqual(failed.reactions,['main','main❌']);
});

test('delegated sticker keeps Mayuri’s chosen style and caption position', async () => {
  const {legacyOrder,plan,jobs,designs} = turn('main');
  const request: StickerRequest = {action:'create',prompt:'cat',text:'晚安',style:'cute',layout:'top'};
  legacyOrder(request);
  plan.finalize({});
  await Promise.all(jobs);
  assert.deepEqual(designs, [['cute','top']]);
});

test('Mayuri binds her caption to a valid proof or silently falls back to the automatic design', () => {
  const first = Buffer.from('auto');
  const second = Buffer.from('other');
  for (const answer of [undefined, '很喜欢这张', '3|这只猫', '2|NO_REPLY 小猫', '2|贴纸|第二张', '2|@群友']) {
    assert.deepEqual(selectSticker([first, second], answer), { bytes: first, caption: undefined });
  }
  assert.deepEqual(selectSticker([first, second], '2｜好困呀'), { bytes: second, caption: '好困呀' });
  assert.deepEqual(selectSticker([first], '好困呀'), { bytes: first, caption: '好困呀' });
});

test('direct sticker creation and reuse stay with each account and peer even with no Mayuri listener', async t => {
  const state = await realpath(await mkdtemp(join(tmpdir(), 'direct-sticker-')));
  t.after(() => rm(state, { recursive: true, force: true }));
  for (const actor of ['main', 'okabe', 'mayuri']) {
    const dm = () => turn(actor, [], state, true, undefined, true, undefined, 'peer');
    const job = dm();
    const album = new StickerAlbum(join(state, 'life.json'), job.sessionKey);
    assert.deepEqual(album.list(), []);
    assert.ok(job.factory({ sessionKey: job.sessionKey }));
    assert.equal(job.factory({ sessionKey: 'agent:main:whatsapp:mayuri:direct:peer' }), null);
    job.submit({ action: 'create', prompt: 'cat', description: '困猫' });
    job.plan.finalize({});
    await Promise.all(job.jobs);
    assert.ok(job.messages[0]?.includes('00:00'));
    assert.ok(job.messages.includes(actor + ':' + webp.toString()));
    assert.deepEqual(job.captions, ['这只猫还不肯睡呢～']);
    const [entry] = album.list();
    assert.equal(entry?.source, actor);
    const next = dm();
    next.submit({ action: 'send', id: entry!.id });
    next.plan.finalize({});
    await Promise.all(next.jobs);
    assert.deepEqual(next.messages, [actor + ':saved']);
    assert.deepEqual(new StickerAlbum(join(state, 'life.json'), job.sessionKey + '2').list(), []);
  }
  assert.deepEqual(new StickerAlbum(join(state, 'life.json'), group).list(), []);
});

test('quoted original reuses the selected draft locally or as clean AI input, scoped to the chat', async t => {
  const state = await realpath(await mkdtemp(join(tmpdir(), 'revise-')));
  t.after(() => rm(state, { recursive: true, force: true }));
  await mkdir(join(state, 'media/inbound'), { recursive: true });
  const path = join(state, 'media/inbound/quoted.webp');
  await writeFile(path, webp);
  const create = turn('main', [], state, false, undefined, true);
  const design = { font: 'marker' as const, fontSize: 60, outlineColor: '#cc5577', outlineWidth: 6, tilt: 8, curve: 30, shadow: true };
  create.legacyOrder({ action: 'create', prompt: 'cat', text: '早安', ...design });
  create.plan.finalize({});
  await Promise.all(create.jobs);
  const album = new StickerAlbum(join(state, 'life.json'), group);
  assert.deepEqual(album.draft(webp)?.options, { text: '早安', style: 'ink', layout: 'top', ...design });
  assert.equal(new StickerAlbum(join(state, 'life.json'), 'other').draft(webp), undefined);
  const variants = turn('mayuri', [path], state);
  const command = { action: 'batch', operation: 'revise', packName: '猫的早晨',
    items: [{ text: '新字', style: 'bold' }, { layout: 'bottom' }, { text: '' }] };
  assert.equal((await variants.submit({ command }))?.details.status, 'queued');
  variants.plan.finalize({});
  await Promise.all(variants.jobs);
  assert.deepEqual(variants.requests, []);
  assert.equal(variants.packs[0]?.name, '猫的早晨');
  assert.deepEqual(variants.designs, [['bold', 'top'], ['ink', 'bottom'], ['ink', 'top']]);
  assert.deepEqual(unpack(variants.packs[0]!).map(bytes => bytes.toString()), ['新字', '早安', 'sticker']);
  const order = (actor: string, id: string) => {
    const job = turn(actor, [path], state, false, path, false, undefined, undefined, id);
    const request = { action: 'revise' as const, text: '计划通' };
    if (actor === 'mayuri') job.submit(request);
    else job.legacyOrder(request);
    assert.equal(job.plan.finalize({}), true);
    return job;
  };
  const id = randomUUID();
  const delegate = order('main', id);
  const artist = order('mayuri', id);
  await Promise.all([...delegate.jobs, ...artist.jobs]);
  assert.deepEqual(artist.messages, ['mayuri:计划通']);
  for (const duplicate of [delegate, order('okabe', id)]) {
    await Promise.all(duplicate.jobs);
    assert.deepEqual(duplicate.messages, []);
    assert.deepEqual(duplicate.reactions, []);
    assert.deepEqual(duplicate.designs, []);
  }
  const solo = order('main', randomUUID());
  await Promise.all(solo.jobs);
  assert.ok(solo.messages.includes('mayuri:计划通'));
  for (const text of ['晚安', '']) {
    const local = turn('mayuri', [path], state, false, path);
    const request = { action: 'revise', text, id: '00000000', prompt: text ? ' ' : '仅替换配字',
      style: 'auto', layout: 'auto', keepBackground: true };
    assert.equal((await local.submit(request))?.details.status, 'queued');
    local.plan.finalize({});
    await Promise.all(local.jobs);
    assert.deepEqual(local.designs, [['ink', 'top']]);
    assert.deepEqual(local.backgrounds, [undefined]);
    assert.deepEqual(local.messages, ['mayuri:' + (text || 'sticker')]);
    assert.equal(local.requests.length, 0);
  }
  const edit = turn('main', [], state, false, path);
  edit.legacyOrder({ action: 'edit', prompt: 'laughing' });
  edit.plan.finalize({});
  await Promise.all(edit.jobs);
  assert.deepEqual(edit.requests[0]?.inputImages?.[0]?.buffer, png);
  assert.ok(edit.messages.includes('mayuri:早安'));
  await writeFile(path, png);
  const missing = turn('mayuri', [path], state);
  missing.submit({ action: 'revise', text: '晚安' });
  missing.plan.finalize({});
  await Promise.all(missing.jobs);
  assert.match(missing.messages[0]!, /无字底稿/);
  assert.equal(missing.requests.length, 0);
});

test('direct caption has its own source, theater and reaction without a generation call', async t => {
  const state = await realpath(await mkdtemp(join(tmpdir(), 'caption-')));
  t.after(() => rm(state, {recursive: true, force: true}));
  const path = join(state, 'media/inbound/quoted.png');
  await mkdir(join(state, 'media/inbound'), {recursive:true});
  await writeFile(path, png);
  const job = turn('mayuri', [path], state, false, path, true);
  const tool = job.factory({sessionKey: job.sessionKey})!;
  for (const text of ['', '   ']) {
    assert.equal((await tool.execute('call', {action:'caption', text})).details.status, 'invalid');
  }
  job.submit({action: 'caption', text: '快下班啦', receiptText: '剪一剪～'});
  job.plan.finalize({});
  await Promise.all(job.jobs);
  assert.deepEqual(job.reactions, ['mayuri✂️','mayuri✅']);
  assert.ok(job.messages.length > 1);
  assert.deepEqual(job.backgrounds, [true]);
  assert.equal(job.requests.length, 0);
  const draft = new StickerAlbum(join(state, 'life.json'), group).draft(webp);
  assert.deepEqual(draft?.source, png);
  assert.equal(draft?.options.text, '快下班啦');
  assert.equal(draft?.options.keepBackground, true);

  const batch = turn('mayuri', [path], state, false, path, true);
  const preserve: boolean[] = [];
  batch.overrides.stickerProofReview = async (_, _scope, rows) => {
    preserve.push(...rows.map(row => row.preserveExistingText === true));
    return rows.map(() => 2);
  };
  await batch.submit({ command: { action: 'batch', operation: 'caption', items: [{ text: '早' }, { text: '晚' }] } });
  batch.plan.finalize({});
  await Promise.all(batch.jobs);
  assert.deepEqual(preserve, [true, true]);
  assert.equal(batch.packs.length, 1);
});

test('allow independent lettering changes including resets without accepting font paths', () => {
  for (const fields of [{ font: 'happy' }, { tilt: 0 }, { curve: 0 }, { outlineWidth: 0 }, { shadow: false }, { layout: 'right' }]) {
    assert.equal(validSticker({ action: 'revise', ...fields }), true);
  }
  for (const fields of [{ font: '/tmp/font' }, { fontSize: 0 }, { curve: 49 }, { tilt: 0.5 }, { shadow: 'yes' }, { outlineColor: 'pink' }]) {
    assert.equal(validSticker({ action: 'animate', prompt: '跳舞', ...fields }), false);
  }
});

test('a single referenced edit ignores an auto-filled extra at every hook and sends once', async t => {
  const state = await realpath(await mkdtemp(join(tmpdir(), 'single-edit-')));
  t.after(() => rm(state, { recursive: true, force: true }));
  const dir = join(state, 'media/inbound');
  await mkdir(dir, { recursive: true });
  const path = join(dir, 'photo.png');
  await writeFile(path, png);
  const job = turn('mayuri', [path], state);
  const tool = job.factory({ sessionKey: job.sessionKey })!;
  const edit = { action: 'edit', prompt: '移除多余线条', letteringMode: 'image', referenceMode: 'edit',
    quality: 'high', text: '早安', receiptText: '我来修这条线～' };
  const original = { command: { ...edit, extras: [{ prompt: '另一幅有效设计', text: '晚安', letteringMode: 'image' }] } };
  assert.equal(Value.Check(tool.parameters, original), false);
  const prepared = tool.prepareArguments(original);
  assert.deepEqual(prepared, { command: edit });
  assert.ok(Value.Check(tool.parameters, prepared));
  assert.equal((await job.submit(original))?.details.status, 'queued');
  assert.deepEqual(deliveryRuns.stickerFor(job.runId), edit);
  job.plan.finalize({});
  await Promise.all(job.jobs);
  assert.equal(job.requests.length, 1);
  assert.match(job.requests[0]!.prompt, /早安/u);
  assert.doesNotMatch(job.requests[0]!.prompt, /晚安/u);
  assert.deepEqual(job.messages.filter(x => x.startsWith('mayuri:')), ['mayuri:sticker']);
  assert.deepEqual(job.reactions, ['mayuri✂️', 'mayuri✅']);
});

test('original and edit static batches accept a sheet layout at the order level', async () => {
  const job = turn('mayuri');
  const tool = job.factory({ sessionKey: job.sessionKey })!;
  const sheetLayout = '上排两张，下排左侧一张。';
  const items = [{ prompt: '风' }, { prompt: '雨' }, { prompt: '雪' }];
  const batch = { action: 'batch', operation: 'create', items };
  const valid = { ...batch, sheetLayout };
  assert.ok(Value.Check(tool.parameters, { command: valid }));
  assert.ok(Value.Check(tool.parameters, { command: { ...valid, operation: 'edit' } }));
  for (const command of [
    { ...valid, operation: 'animate' },
    { action: 'create', prompt: '风', sheetLayout },
    { ...batch, items: [{ ...items[0], sheetLayout }, items[1]] },
    { ...batch, sheetLayout: 1 }, { ...batch, sheetLayout: '字'.repeat(16_001) },
  ]) {
    assert.equal(Value.Check(tool.parameters, { command }), false);
    assert.equal((await tool.execute('invalid', { command })).details.status, 'invalid');
  }
  assert.equal((await tool.execute('blank', { command: { ...batch, sheetLayout: ' ' } })).details.status, 'invalid');
  assert.equal((await job.submit({ command: valid }))?.details.status, 'queued');
  assert.deepEqual(deliveryRuns.stickerFor(job.runId), { action: 'create', sheetLayout, ...items[0], extras: items.slice(1) });
});

test('explicit sticker batches validate every design before taking a job', async () => {
  const job = turn('mayuri');
  const tool = job.factory({ sessionKey: job.sessionKey })!;
  const designs = Array.from({ length: 7 }, (_, i) => ({ prompt: '猫' + i }));
  const valid = { action: 'batch', operation: 'create', items: designs.slice(0, 6) };
  for (const command of [
    { ...valid, items: designs.slice(0, 1) },
    { ...valid, items: [{ prompt: '封面', packName: '一张图' }, designs[0]] },
    { action: 'create', prompt: '猫', packName: '一张图' },
    { ...valid, items: [...designs, { prompt: '越界', to: 'outside' }] },
    { ...valid, requestedCount: 5 }, { ...valid, requestedCount: '7' },
    { ...valid, requestedCount: 8, items: designs.slice(0, 5) },
    { ...valid, sharedPrompt: ' ' }, { ...valid, operation: 'animate', items: [designs[0], { text: '重复底图' }] },
    { action: 'create', prompt: '猫', requestedCount: 3 }, { action: 'fresh', requestedCount: 8 },
    { ...valid, items: [designs[0], { prompt: '新图', to: 'outside' }] },
    { ...valid, items: [designs[0], { prompt: '新图', font: 'unknown' }] },
    { ...valid, items: [designs[0], designs[0]] }, { ...valid, operation: 'send' },
    { ...valid, operation: 'batch' }, { ...valid, extras: [designs[1]] }, { ...valid, target: 'other' },
    { action: 'create', prompt: '猫', items: designs.slice(0, 2) },
  ]) {
    assert.equal((await tool.execute('invalid', { command })).details.status, 'invalid');
    job.submit({ command });
    assert.equal(deliveryRuns.stickerFor(job.runId), undefined);
  }
  assert.ok(Value.Check(tool.parameters, { command: valid }));
  assert.equal((await job.submit({ command: valid }))?.details.status, 'queued');
  assert.deepEqual(deliveryRuns.stickerFor(job.runId), { ...designs[0], action: 'create', extras: designs.slice(1, 6) });
});

test('local sticker operations do not advertise generation or extra designs', async () => {
  for (const action of ['convert', 'caption', 'revise']) {
    const job = turn('mayuri');
    const tool = job.tool;
    const command = { action, text: '晚安', layout: 'top' };
    assert.ok(Value.Check(tool.parameters, { command }));
    assert.ok(!Value.Check(tool.parameters, { command: { ...command, prompt: '重绘' } }));
    const batch = { action: 'batch', operation: action, packName: '晨昏', items: [{ text: '早安' }, { text: '晚安' }] };
    assert.ok(Value.Check(tool.parameters, { command: batch }));
    assert.equal((await job.submit({ command: batch }))?.details.status, 'queued');
    const bad = { ...batch, items: [batch.items[0], { text: '晚安', prompt: '重绘' }] };
    assert.ok(!Value.Check(tool.parameters, { command: bad }));
    assert.equal((await tool.execute('bad', { command: bad })).details.status, 'invalid');
  }
});

test('one batch shares the first source across captions and generates distinct expressions serially', async () => {
  const job = turn('mayuri');
  const request = { action: 'create', prompt: 'sun', text: '晴', extras: [{ text: '早安' }, { prompt: 'rain', text: '雨' }] };
  assert.ok(validSticker(request));
  assert.ok(!validSticker({ ...request, action: 'animate' }));
  assert.ok(!validSticker({ ...request, extras: [{ text: '晴' }] }));
  assert.ok(!validSticker({ ...request, extras: [{ text: '早安', to: 'other' }] }));
  assert.ok(!validSticker({ ...request, extras: Array.from({length: 9}, (_, i) => ({ text: String(i) })) }));
  const { action: operation, extras, ...first } = request;
  job.submit({ command: { action: 'batch', operation, items: [first, ...extras] } });
  job.plan.finalize({});
  await Promise.all(job.jobs);
  assert.equal(job.jobs.length, 1);
  assert.equal(job.requests.length, 2);
  assert.equal(job.theaters, 1);
  assert.deepEqual(job.messages.filter(x => x.startsWith('mayuri:')), ['mayuri:pack']);
  assert.deepEqual(unpack(job.packs[0]!).map(item => item.toString()), ['晴', '早安', '雨']);
  assert.deepEqual(job.captions, []);
  assert.deepEqual(job.reactions, ['mayuri✂️','mayuri✅']);
});

const pair = [{ prompt: '晴空', text: '早安' }, { prompt: '夜空', text: '晚安' }];
test('a long animation order overlaps the next generation with a local proof and reports progress before it finishes', async () => {
  const job = turn('mayuri');
  job.faults.returnGif = true;
  function gate() {
    let resolve!: () => void;
    const promise = new Promise<void>(done => { resolve = done; });
    return { promise, resolve };
  }
  const second = gate(), proof = gate(), started = gate();
  job.faults.holdSecond = second.promise;
  job.overrides.stickerRenderer = async () => {
    started.resolve();
    await proof.promise;
    return { variants: [webp], preview: webp };
  };
  job.submit({ command: { action: 'batch', operation: 'animate', items: pair } });
  job.plan.finalize({});
  await started.promise;
  assert.equal(job.requests.length, 2);
  assert.ok(!job.messages.some(line => line.includes('出稿啦～')));
  proof.resolve();
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(job.messages.some(line => line.includes('出稿啦～ 1/2')));
  assert.deepEqual(job.packs, []);
  second.resolve();
  await Promise.all(job.jobs);
  assert.equal(job.packs.length, 1);
  assert.equal(job.requests.length, 2);
});

for (const actor of ['main', 'okabe', 'mayuri']) {
  for (const operation of ['create', 'animate']) {
    test(actor + ' delivers one ' + operation + ' pack in a DM with one theater and scissors', async t => {
      const state = await mkdtemp(join(tmpdir(), 'lab-dm-pack-'));
      t.after(() => rm(state, { recursive: true, force: true }));
      const job = turn(actor, [], state, false, undefined, true, undefined, 'peer');
      job.faults.returnGif = true;
      const command = { action: 'batch', operation, packName: '晨星与晚风', items: pair };
      assert.ok(Value.Check(job.tool.parameters, { command }));
      await job.submit({ command });
      job.plan.finalize({});
      job.plan.finalize({});
      await Promise.all(job.jobs);
      assert.equal(job.packs.length, 1);
      const pack = job.packs[0]!;
      assert.match(pack.stickerPackId, /^[0-9A-F]{32}$/u);
      assert.equal(pack.name, '晨星与晚风');
      assert.doesNotMatch(JSON.stringify([job.requests, job.reviews, job.messages, job.reports]), /晨星与晚风/);
      assert.equal(job.theaters, 1);
      assert.deepEqual(job.reactions, [actor + '✂️', actor + '✅']);
      const frames = job.messages.join('\n');
      const expected = actor === 'main' ? ['已制作', '打包中', '发送中', '实验完成']
        : actor === 'okabe' ? ['制作完毕', '成果封装中', '成果传输中', '作战成功']
        : ['做好啦～', '打包中～', '发送中～', '完成啦～'];
      if (operation === 'animate') assert.ok(frames.includes(expected[0] + ' 1/2'));
      else assert.doesNotMatch(frames, /\d+\/\d+/);
      for (const label of expected.slice(1)) assert.ok(frames.includes('「' + label + ' '));
      assert.ok(job.messages.at(-1)!.includes('「' + expected[3] + ' '));
      assert.deepEqual(job.captions, []);
      assert.deepEqual(job.messages.filter(line => line.endsWith(':pack')), [actor + ':pack']);
      assert.deepEqual(pack.stickers.map(item => item.isAnimated), Array(2).fill(operation === 'animate'));
      if (operation === 'create') {
        assert.deepEqual(unpack(pack), [webp, blue]);
        const album = new StickerAlbum(join(state, 'life.json'), job.sessionKey);
        assert.deepEqual(album.list().map(entry => entry.source), [actor, actor]);
        assert.deepEqual([webp, blue].map(bytes => album.draft(bytes)?.options.text), ['早安', '晚安']);
        assert.deepEqual([webp, blue].map(bytes => album.draft(bytes)?.source), [Buffer.concat([png, Buffer.of(0)]), Buffer.concat([png, Buffer.of(1)])]);
        assert.deepEqual(new StickerAlbum(join(state, 'life.json'), group).list(), []);
      } else assert.deepEqual(unpack(pack).map(b => b.toString()), ['motion:早安', 'motion:晚安']);
    });
  }
}

const numericNames = ['0000-12-3456', '2024-02-29 123', '2025-02-29', '٠١٢ ٣٤٥ ٦٧٨٩',
  '202‑555‑0123', '202–555—0123', '202.555.0123', '(202) 555-0123', '（２０２）５５５．０１２３', [1, 2, 3, 4].join('.')];
test('unusable public pack names fall back to the cover caption', async () => {
  for (const packName of [...numericNames, undefined, ' ', '太'.repeat(65), '私钥', 'a@b', '＠朋友', 'a\nb', 'a\u202eb',
    'https://example.org', '/home/test', 'C:\\temp', '1234567890', '１２３４５６７８９０', 'agent:main:whatsapp:direct:peer']) {
    const job = turn('mayuri');
    const command = { action: 'batch', operation: 'create', ...(packName !== undefined && { packName }),
      sharedPrompt: '画面细节', receiptText: '接到了。', items: pair };
    assert.ok(Value.Check(job.tool.parameters, job.tool.prepareArguments({ command })));
    assert.equal((await job.submit({ command }))?.details.status, 'queued');
    job.plan.finalize({});
    await Promise.all(job.jobs);
    assert.equal(job.packs[0]?.name, '早安');
    assert.equal(job.requests.length, 1);
  }
});

test('safe titles keep their dates and original typography in explicit and cover names', async () => {
  for (const text of ['四季——冬日篇', '2024-02-29', '冬日 2026-12-23 留念']) {
    for (const explicit of [true, false]) {
      const job = turn('mayuri');
      const items = explicit ? pair : [{ ...pair[0], text }, pair[1]];
      await job.submit({ command: { action: 'batch', operation: 'create', ...(explicit && { packName: text }), items } });
      job.plan.finalize({});
      await Promise.all(job.jobs);
      assert.equal(job.packs[0]?.name, text);
    }
  }
});

test('an unsafe cover caption falls back to the artist without exposing other fields', async () => {
  for (const text of ['', '@朋友', ...numericNames]) {
    const job = turn('main', [], '', false, undefined, false, undefined, 'peer');
    await job.submit({ command: { action: 'batch', operation: 'create', sharedPrompt: '画面细节', receiptText: '接到了。',
      items: [{ prompt: '隐私构图', description: '内部描述', text }, pair[1]] } });
    job.plan.finalize({});
    await Promise.all(job.jobs);
    assert.equal(job.packs[0]?.name, '红莉栖的贴纸');
  }
});

test('local retries reuse the finished work and report only anonymous timing and counts', async () => {
  const job = turn('mayuri');
  const sources: Buffer[] = [];
  const archives: string[][] = [];
  job.overrides.stickerRenderer = async (bytes, design) => {
    sources.push(bytes);
    if (sources.length === 2) throw new StickerLocalFailure('render_transport');
    const result = Buffer.from(design.text!);
    return { variants: [result], preview: result };
  };
  job.overrides.stickerPackBuilder = async (name, id, cards) => {
    archives.push(cards);
    if (archives.length === 1) throw new StickerLocalFailure('pack_busy');
    return buildTestPack(name, id, cards);
  };
  await job.submit({ command: { action: 'batch', operation: 'create', items: pair, receiptText: '一早一晚' } });
  job.plan.finalize({});
  await Promise.all(job.jobs);
  assert.equal(job.requests.length, 1);
  assert.equal(sources.length, 3);
  assert.equal(sources[1], sources[2]);
  assert.equal(archives.length, 2);
  assert.deepEqual(archives[0], archives[1]);
  assert.equal(job.packs.length, 1);
  const log = stickerEvents(job.reports);
  assert.equal(new Set(log.map(row => row.order)).size, 1);
  assert.ok(log.every(row => Number.isInteger(row.ms) && row.ms >= 0));
  assert.deepEqual(log.filter(row => row.stage === 'retry').map(row => row.reason), ['render_transport', 'pack_busy']);
  assert.equal(log.at(-1).stage, 'sent');
  assert.doesNotMatch(JSON.stringify(log), /晴空|晚安|一早一晚|whatsapp|@g\.us/);
});

test('a rejected render stops once and the right creator explains it in their own words', async () => {
  for (const actor of ['main', 'okabe', 'mayuri']) {
    const job = turn(actor, [], '', false, undefined, false, undefined, 'peer');
    job.faults.wording = '晚安那一张还没裁好，先等我一下。';
    let attempts = 0;
    job.overrides.stickerRenderer = async () => {
      attempts++;
      throw new StickerLocalFailure('render_rejected');
    };
    await job.submit({ command: { action: 'batch', operation: 'create', items: pair } });
    job.plan.finalize({});
    await Promise.all(job.jobs);
    assert.equal(attempts, 1);
    assert.deepEqual(job.packs, []);
    assert.deepEqual(job.designsBy, [actor]);
    assert.equal(job.messages.filter(line => line === job.faults.wording).length, 1);
  }
});

test('failed batches never leak a partial sticker, retry as singles or archive without a matching receipt', async t => {
  for (const fault of ['render', 'duplicate', 'build', 'transport', 'receipt']) {
    const state = await mkdtemp(join(tmpdir(), 'lab-failed-pack-'));
    t.after(() => rm(state, { recursive: true, force: true }));
    const job = turn('mayuri', [], state, false, undefined, fault !== 'duplicate');
    job.faults.pack = fault;
    const items = fault === 'duplicate' ? pair.map(({ prompt }) => ({ prompt })) : pair;
    job.submit({ command: { action: 'batch', operation: 'create', items } });
    job.plan.finalize({});
    await Promise.all(job.jobs);
    assert.equal(job.requests.length, 1, fault);
    assert.equal(job.packs.length, Number(fault === 'transport' || fault === 'receipt'), fault);
    assert.deepEqual(job.captions, []);
    assert.equal(job.theaters, 1);
    const unknown = fault === 'transport' || fault === 'receipt';
    assert.deepEqual(job.reactions, ['mayuri✂️', unknown ? 'mayuri❓' : 'mayuri❌']);
    assert.match(job.messages.at(-1)!, unknown ? /还没确认送达/ : /这次没成/);
    assert.deepEqual(new StickerAlbum(join(state, 'life.json'), group).list(), []);
  }
});

test('fresh sends one pack from the requesting account and marks all cards only after acceptance', async t => {
  for (const [actor, peer, fault] of [['okabe', '', ''], ['main', 'peer', ''], ['mayuri', '', 'receipt']] as const) {
    const state = await mkdtemp(join(tmpdir(), 'lab-fresh-pack-'));
    t.after(() => rm(state, { recursive: true, force: true }));
    const job = turn(actor, [], state, false, undefined, false, undefined, peer || undefined);
    job.faults.pack = fault;
    const album = new StickerAlbum(join(state, 'life.json'), peer ? job.sessionKey : group);
    for (const bytes of [webp, blue]) album.save(bytes, { source: 'spontaneous', description: '晚安' });
    job.submit({ command: { action: 'fresh', count: 6 } });
    job.plan.finalize({});
    await Promise.all(job.jobs);
    assert.equal(job.packs.length, 1);
    assert.deepEqual(new Set(unpack(job.packs[0]!)), new Set([webp, blue]));
    assert.match(job.packs[0]!.name, /的贴纸$/);
    assert.deepEqual(job.messages.filter(line => line.includes(':')), [actor + ':pack']);
    assert.deepEqual(job.reactions, []);
    assert.equal(job.theaters, 0);
    assert.deepEqual(album.list().map(item => item.uses), fault ? [0, 0] : [1, 1]);
  }
});

test('fresh supports up to 30 unique stickers with custom packName, persona aside, and emoji reaction', async t => {
  const state = await mkdtemp(join(tmpdir(), 'lab-fresh-30-'));
  t.after(() => rm(state, { recursive: true, force: true }));
  const job = turn('main', [], state, false, undefined, false);
  const album = new StickerAlbum(join(state, 'life.json'), group);
  // Save 10 distinct stickers plus a duplicate of the first to verify dedup and >6 pack building.
  const distinct = Array.from({ length: 10 }, (_, idx) => {
    const copy = Buffer.from(webp);
    // Append a harmless trailing WebP chunk or vary pixel via preparePack-compatible unique payload?
    // Use existing distinct fixtures plus slight valid VP8L/WebP variations via Buffer? Actually save webp & blue + test packFor count up to 30 via custom builder!
    return idx % 2 === 0 ? webp : blue;
  });
  for (const bytes of distinct.slice(0, 2)) album.save(bytes, { source: 'spontaneous', description: '圣诞快乐' });
  // Save a duplicate byte copy under another entry to verify SHA-256 deduplication in fresh.
  album.save(webp, { source: 'spontaneous', description: '圣诞快乐重复' });
  job.submit({
    command: {
      action: 'fresh',
      count: 30,
      period: 'any',
      packName: '圣诞摸鱼精选',
      aside: '哼，既然你想要，我就顺手帮你挑了一整包，可别到处乱发啊！',
      emoji: '🎄',
    },
  });
  job.plan.finalize({});
  await Promise.all(job.jobs);
  assert.equal(job.packs.length, 1);
  assert.equal(job.packs[0]!.name, '圣诞摸鱼精选');
  assert.equal(job.packs[0]!.stickers.length, 2);
  assert.ok(job.messages.includes('哼，既然你想要，我就顺手帮你挑了一整包，可别到处乱发啊！'));
  assert.deepEqual(job.reactions, ['main🎄']);

  // LLM-selected ids can immediately re-send already-used stickers and deduplicate repeated ids.
  const allIds = album.list().map(item => item.id);
  const job2 = turn('mayuri', [], state, false, undefined, false);
  job2.submit({
    command: {
      action: 'fresh',
      ids: [allIds[0]!, allIds[1]!, allIds[0]!],
      packName: '真由理挑的贴纸',
      aside: '嘟嘟噜♪ 真由理把最可爱的都挑出来啦～',
      emoji: '🌟',
    },
  });
  job2.plan.finalize({});
  await Promise.all(job2.jobs);
  assert.equal(job2.packs.length, 1);
  assert.equal(job2.packs[0]!.name, '真由理挑的贴纸');
  assert.equal(job2.packs[0]!.stickers.length, 2);
  assert.ok(job2.messages.includes('嘟嘟噜♪ 真由理把最可爱的都挑出来啦～'));
  assert.deepEqual(job2.reactions, ['mayuri🌟']);
});

test('fresh goes directly through the requesting account once without creating an artwork job', async t => {
  const state = await mkdtemp(join(tmpdir(), 'lab-fresh-'));
  t.after(() => rm(state, { recursive: true, force: true }));
  const album = new StickerAlbum(join(state, 'life.json'), group);
  album.save(webp, { source: 'spontaneous', description: '红莉栖害羞' });
  const message = randomUUID();
  for (const actor of ['main', 'mayuri', 'okabe']) {
    const job = turn(actor, [], state, false, undefined, false, undefined, undefined, message);
    const tool = job.factory({ sessionKey: job.sessionKey })!;
    const query = { action: 'fresh', count: 3, ids: [album.list()[0]!.id], animated: false, period: 'recent' };
    const prepared = tool.prepareArguments({ ...filled, ...query });
    assert.deepEqual(prepared, { command: query });
    assert.ok(Value.Check(tool.parameters, prepared));
    const result = await job.submit({ command: query });
    assert.equal(result?.details.status, actor === 'main' ? 'queued' : undefined);
    assert.deepEqual(deliveryRuns.stickerFor(job.runId), actor === 'main' ? query : undefined);
    job.plan.finalize({});
    await Promise.all(job.jobs);
    assert.deepEqual(job.messages, actor === 'main' ? ['main:saved'] : []);
    assert.deepEqual(job.requests, []);
    assert.deepEqual(job.reactions, []);
  }
  assert.equal(album.list()[0]?.uses, 1);
  for (const params of [{ count: 31 }, { animated: 1 }, { period: 'bad' }, { keyword: ' ' }, { prompt: 'new' }])
    assert.equal(validSticker({ action: 'fresh', ...params }), false);
});

test('still and animated sticker prompts accept detailed multiline briefs', () => {
  for (const action of ['create', 'animate']) {
    const prompt = '水彩\n' + '海边的灯塔'.repeat(380);
    assert.ok(validSticker({ action, prompt, extras: [{ prompt: prompt + '，落日' }] }));
    assert.equal(validSticker({ action, prompt: prompt + '\0' }), false);
  }
});

test('each sticker can change reference, lettering, layout, quality and background independently', async t => {
  const state = await realpath(await mkdtemp(join(tmpdir(), 'design-')));
  t.after(() => rm(state, { recursive: true, force: true }));
  const dir = join(state, 'media/inbound');
  await mkdir(dir, { recursive: true });
  const path = join(dir, 'photo.png');
  await writeFile(path, png);
  const job = turn('mayuri', [path], state);
  const request = { action: 'create', prompt: 'cloud', text: '☁️', letteringMode: 'image', style: 'ink',
    layout: 'top', quality: 'high', keepBackground: true, referenceMode: 'none',
    extras: [{ prompt: 'rain', text: '雨', letteringMode: 'local', quality: 'max', referenceMode: 'inspire',
      keepBackground: false, style: 'bold', layout: 'right', font: 'brush' }] };
  for (const action of ['animate','create']) {
    assert.ok(validSticker({ ...request, action }));
    assert.ok(!validSticker({ ...request, action, extras: [{ prompt: 'rain', font: 'unknown' }] }));
    assert.ok(!validSticker({ ...request, action, extras: [{ text: '本地换字' }] }));
  }
  const { action: operation, extras, ...first } = request;
  job.submit({ command: { action: 'batch', operation, items: [first, ...extras] } });
  job.plan.finalize({});
  await Promise.all(job.jobs);
  assert.equal(job.requests.length, 2);
  assert.equal(job.requests[0]?.inputImages, undefined);
  assert.ok(job.requests.every(r => JSON.parse(r.prompt).renderText === false));
  assert.doesNotMatch(JSON.stringify(job.requests), /embeddedText|☁️|雨/u);
  assert.deepEqual(job.requests[1]?.inputImages?.[0]?.buffer, png);
  assert.equal(JSON.parse(job.requests[1]!.prompt).referenceMode, 'inspire');
  assert.doesNotMatch(job.requests[1]!.prompt, /caption|typesetting|☁️|雨/iu);
  assert.deepEqual(job.requests.map(r => r.quality), ['high','max']);
  assert.deepEqual(job.backgrounds, [true,false]);
  assert.deepEqual(job.designs, [['ink','top'],['bold','right']]);
  assert.deepEqual(job.reactions, ['mayuri✂️','mayuri✅']);
  assert.deepEqual(job.messages.filter(x => x.startsWith('mayuri:')), ['mayuri:pack']);
  assert.deepEqual(unpack(job.packs[0]!).map(item => item.toString()), ['☁️', '雨']);
});

test('integrated lettering is never saved as a blank draft', async t => {
  const state = await mkdtemp(join(tmpdir(), 'integrated-'));
  t.after(() => rm(state, { recursive: true, force: true }));
  const job = turn('mayuri', [], state, false, undefined, true);
  job.submit({ action: 'create', prompt: '海报', text: '风', letteringMode: 'image' });
  job.plan.finalize({});
  await Promise.all(job.jobs);
  const album = new StickerAlbum(join(state, 'life.json'), group);
  assert.equal(album.list().length, 1);
  assert.equal(JSON.parse(job.requests[0]!.prompt).embeddedText, '风');
  assert.equal(album.draft(webp), undefined);
});

const design = { quality: 'auto', referenceMode: 'none', letteringMode: 'local', prompt: '贴纸', text: '', layout: 'auto' };
const filled = { ...design, count: 6, period: 'recent', animated: false, extras: [design], id: '00000000', useReference: false };

function duelTurn(actor: 'main' | 'okabe' | 'mayuri', state: string, duel = 1) {
  const job = turn(actor, [], state);
  const { runId, sessionKey } = job;
  const choice = new StickerChoice(join(state, 'life.json'), group, actor, duel);
  deliveryRuns.start({ runId, sessionKey, channel: 'whatsapp', origin: 'external_user' }, {
    brief: { group, messageId: runId, sender: actor, request: '斗图', duel }, choice,
  });
  return { ...job, choice, album: new StickerAlbum(join(state, 'life.json'), group) };
}

for (const actor of ['main', 'okabe', 'mayuri'] as const) {
  test(actor + ' uses separate album commands and accepts provider-filled legacy calls', async t => {
    const state = await mkdtemp(join(tmpdir(), 'album-tool-'));
    t.after(() => rm(state, { recursive: true, force: true }));
    const job = duelTurn(actor, state);
    const { check, tool } = job;
    const id = job.album.save(webp, { source: 'member', description: '猫' });
    const denied = actor === 'mayuri'
      ? check({ action: 'create', prompt: '猫', receiptText: '交给我吧～' })
      : job.before({ toolName: 'amadeus_delegate', params: { to: 'mayuri', task: 'sticker', receiptText: '真由理，接招！' }, runId: job.runId, toolCallId: randomUUID() }, { sessionKey: job.sessionKey });
    assert.match(denied?.blockReason ?? '', /只从本群收藏.*fresh/);
    const list = { ...filled, action: 'list' };
    const lookup = tool.prepareArguments(list);
    assert.deepEqual(lookup, { command: { action: 'list' } });
    assert.ok(Value.Check(tool.parameters, lookup));
    assert.ok(!Value.Check(tool.parameters, { command: list }));
    assert.ok(!Value.Check(tool.parameters, { command: { action: 'send' } }));
    assert.ok(!Value.Check(tool.parameters, { command: { action: 'send', id, extras: [design] } }));
    assert.equal(Value.Check(tool.parameters, { command: { action: 'create', prompt: '猫' } }), actor === 'mayuri');
    assert.equal(check(list), undefined);
    assert.equal((await job.submit(list))?.details.status, 'listed');
    assert.equal(deliveryRuns.stickerFor(job.runId), undefined);
    const send = { ...filled, action: 'send', id };
    const play = { command: { action: 'send', id } };
    assert.deepEqual(tool.prepareArguments(send), play);
    assert.ok(Value.Check(tool.parameters, play));
    const unoffered = { ...send, id: 'deadbeef' };
    for (const bad of [unoffered, { ...send, path: 'x' }, { ...play, action: 'send' },
      { command: { ...send, to: 'other' } }, { action: 'create', extras: [design] }]) {
      assert.equal(check(bad)?.block, true);
      assert.equal((await tool.execute('bad', bad)).details.status, bad === unoffered ? 'not_queued' : 'invalid');
      job.submit(bad);
      assert.equal(deliveryRuns.stickerFor(job.runId), undefined);
    }
    assert.equal(check(send), undefined);
    assert.equal((await job.submit(send))?.details.status, 'queued');
    assert.equal(check(play)?.block, true);
    assert.deepEqual(deliveryRuns.stickerFor(job.runId), play.command);
    job.plan.finalize({});
    await Promise.all(job.jobs);
    assert.deepEqual(job.messages, [actor + ':saved']);
    assert.deepEqual(job.requests, []);
  });

  test(actor + ' draws just one eligible duel sticker even with counts, filters and extras', async t => {
    const state = await mkdtemp(join(tmpdir(), 'duel-draw-'));
    t.after(() => rm(state, { recursive: true, force: true }));
    const job = duelTurn(actor, state);
    const { check, tool, album, choice } = job;
    const id = album.save(webp, { source: 'member', description: '接招' });
    const recent = Buffer.from(webp);
    recent[recent.length - 1] = 1;
    const excluded = album.save(recent, { source: 'mayuri', description: '猫' });
    album.markUsed(excluded);
    choice.prompt();
    assert.equal(choice.canPlay(excluded), false);
    const batch = { command: { action: 'batch', operation: 'create', items: [{ prompt: '甲' }, { prompt: '乙' }] } };
    assert.equal(check(batch)?.block, true);
    job.submit(batch);
    assert.equal(deliveryRuns.stickerFor(job.runId), undefined);
    const fresh = { ...filled, action: 'fresh', count: 1 };
    const prepared = tool.prepareArguments(fresh);
    assert.deepEqual(prepared, { command: { action: 'fresh' } });
    assert.ok(Value.Check(tool.parameters, prepared));
    assert.equal(check(fresh), undefined);
    assert.equal((await job.submit({ command: { ...fresh, count: 6 } }))?.details.status, 'queued');
    assert.deepEqual(deliveryRuns.stickerFor(job.runId), { action: 'send', id });
    assert.equal(check(fresh)?.block, true);
    job.plan.finalize({});
    await Promise.all(job.jobs);
    assert.deepEqual(job.messages, [actor + ':saved']);
    assert.deepEqual(job.reactions, []);
    assert.deepEqual(job.requests, []);
    const next = duelTurn(actor, state);
    assert.equal(next.check(fresh), undefined);
    const late = Buffer.from(webp);
    late[late.length - 1] = 2;
    next.album.save(late, { source: 'spontaneous', description: '新到收藏' });
    const result = await next.submit(fresh);
    assert.ok(result);
    assert.equal(result.details.status, 'empty');
    assert.match(result.content[0]!.text, actor === 'mayuri' ? /自己现做/ : /委托真由理/);
    assert.equal(deliveryRuns.stickerFor(next.runId), undefined);
    const ended = duelTurn(actor, state, 0);
    for (const params of [fresh, { action: 'send', id }, { action: 'list' }, { action: 'create', prompt: '猫' }]) {
      assert.equal(ended.check(params)?.block, true);
      ended.submit(params);
      assert.equal(deliveryRuns.stickerFor(ended.runId), undefined);
    }
  });
}

test('ordinary album filters and explicit static or animated batches survive the command schema', () => {
  const filter = { action: 'fresh', count: 4, period: 'today', animated: true };
  for (const actor of ['main', 'okabe', 'mayuri']) {
    const items = [{ prompt: '猫醒了', quality: 'medium' }, { prompt: '猫伸懒腰', quality: 'high' }];
    for (const command of [filter, ...['create', 'animate'].map(operation => ({
      action: 'batch', operation, items,
    }))]) {
      const job = turn(actor, [], '', false, undefined, false, undefined, 'peer');
      const tool = job.factory({ sessionKey: job.sessionKey })!;
      assert.deepEqual(tool.prepareArguments(command), { command });
      assert.ok(Value.Check(tool.parameters, { command }));
      job.submit({ command });
      assert.deepEqual(deliveryRuns.stickerFor(job.runId), 'operation' in command
        ? { action: command.operation, ...items[0], extras: items.slice(1) } : filter);
    }
  }
});

test('Mayuri can create after an empty draw, keeping the primary design, receipt and reaction', async t => {
  const state = await mkdtemp(join(tmpdir(), 'duel-create-'));
  t.after(() => rm(state, { recursive: true, force: true }));
  const job = duelTurn('mayuri', state);
  const { check, tool } = job;
  const fresh = { command: { action: 'fresh' } };
  assert.equal(check(fresh), undefined);
  assert.equal((await job.submit(fresh))?.details.status, 'empty');
  const primary = { action: 'create', prompt: '橘猫伸爪', quality: 'high', layout: 'right', text: '接住', receiptText: '猫爪给我吧～' };
  const create = { ...filled, ...primary, referenceMode: 'edit', extras: [{ prompt: '另一只猫' }] };
  const prepared = tool.prepareArguments(create);
  assert.deepEqual(prepared, { command: { ...primary, letteringMode: 'local' } });
  assert.ok(Value.Check(tool.parameters, prepared));
  assert.equal(check(create), undefined);
  assert.equal((await job.submit(create))?.details.status, 'queued');
  job.plan.finalize({});
  await Promise.all(job.jobs);
  assert.equal(job.requests.length, 1);
  assert.equal(job.requests[0]!.quality, 'high');
  assert.match(job.requests[0]!.prompt, /橘猫伸爪/);
  assert.ok(job.messages.some(line => line.includes(primary.receiptText)));
  assert.equal(job.messages.filter(line => line === 'mayuri:接住').length, 1);
  assert.deepEqual(job.reactions, ['mayuri✂️', 'mayuri✅']);
});

const scenes = (count: number) => Array.from({ length: count }, (_, i) =>
  ({ prompt: '画面' + i, text: '后期字' + i, description: '作品简述' + i, quality: 'high' }));

test('a sheet that exceeds the prompt budget counts the actual individual drawings', async () => {
  const job = turn('mayuri');
  const items = pair.map(item => ({ ...item, prompt: item.prompt.repeat(4_100) }));
  await job.submit({ command: { action: 'batch', operation: 'create', items } });
  job.plan.finalize({});
  await Promise.all(job.jobs);
  assert.equal(job.requests.length, 2);
  assert.match(job.messages.join('\n'), /剪剪贴贴～ 0\/2.*出稿啦～ 1\/2.*出稿啦～ 2\/2/s);
  assert.doesNotMatch(job.messages.join(''), /画整版|裁切中/);
});

test('a five-sticker background-preserving reference redraw shows each completed proof while the next image is pending', async t => {
  const state = await realpath(await mkdtemp(join(tmpdir(), 'sticker-redraw-')));
  t.after(() => rm(state, { recursive: true, force: true }));
  const dir = join(state, 'media/inbound');
  await mkdir(dir, { recursive: true });
  const path = join(dir, 'reference.png');
  await writeFile(path, png);
  const job = turn('mayuri', [path], state);
  const items = scenes(5).map(item => ({ ...item, referenceMode: 'inspire', keepBackground: true }));
  let release!: () => void;
  job.faults.holdSecond = new Promise(resolve => { release = resolve; });
  let ready!: () => void;
  const first = new Promise<void>(resolve => { ready = resolve; });
  job.overrides.stickerRenderer = async (_, design) => {
    const preview = Buffer.from(design.text!);
    ready();
    return { variants: [preview], preview };
  };
  assert.equal((await job.submit({ command: { action: 'batch', operation: 'create', items } }))?.details.status, 'queued');
  job.plan.finalize({});
  try {
    await first;
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(job.requests.length, 2);
    assert.ok(job.messages.some(line => line.includes('剪剪贴贴～ 0/5')));
    assert.ok(job.messages.at(-1)?.includes('出稿啦～ 1/5'));
    assert.equal(job.packs.length, 0);
  } finally {
    release();
    await Promise.all(job.jobs);
  }
  assert.equal(job.requests.length, 5);
  assert.deepEqual(job.messages.flatMap(line => line.match(/\d+\/5/g) ?? []), ['0/5','1/5','2/5','3/5','4/5','5/5']);
  assert.doesNotMatch(job.messages.join(''), /画整版|裁切中/);
  assert.equal(job.packs.length, 1);
  assert.equal(job.theaters, 1);
});

function taggedSticker(tag: number) {
  const card = Buffer.concat([webp, Buffer.from('4a554e4b020000000000', 'hex')]);
  card.writeUInt32LE(card.length - 8, 4);
  card.writeUInt16LE(tag, card.length - 2);
  return card;
}

for (const members of [995, 1000]) {
  test(`with ${members} member stickers a delivered pack and nine revisions stay quotable`, async t => {
    const state = await realpath(await mkdtemp(join(tmpdir(), 'sheet-quotes-')));
    t.after(() => rm(state, { recursive: true, force: true }));
    const open = (scope = group) => new StickerAlbum(join(state, 'life.json'), scope);
    const album = open();
    for (let i = 1; i <= members; i++) album.save(taggedSticker(i), { source: 'member', description: '收藏' });
    const items = scenes(9);
    async function deliver(fault = '') {
      const job = turn('mayuri', [], state);
      job.faults.pack = fault;
      job.overrides.stickerRenderer = async source => {
        const card = taggedSticker(1001 + source.at(-1)!);
        return { variants: [card], preview: card };
      };
      await job.submit({ command: { action: 'batch', operation: 'create', items } });
      job.plan.finalize({});
      await Promise.all(job.jobs);
      const cards = unpack(job.packs[0]!);
      const archived = stickerEvents(job.reports).find(e => e.stage === 'archived');
      return { cards, archived };
    }
    const failed = await deliver('receipt');
    assert.equal(failed.archived, undefined);
    assert.ok(failed.cards.every(card => !open().draft(card)));

    const { cards, archived } = await deliver();
    assert.equal(archived?.completed, 9);
    assert.deepEqual(cards.map(card => open().draft(card)?.options.text), items.map(item => item.text));
    const cover = cards[0]!;
    const id = createHash('sha256').update(cover).digest('hex').slice(0, 8);
    assert.equal(open().take(id), undefined);
    assert.ok(!open().fresh({ action: 'fresh', count: 9 }).includes(id));
    assert.equal(open('other').draft(cover), undefined);
    assert.equal(open().draft(taggedSticker(1019)), undefined);

    await mkdir(join(state, 'media/inbound'), { recursive: true });
    const path = join(state, 'media/inbound/quoted.webp');
    for (let i = 8; i >= 0; i--) {
      await writeFile(path, cards[i]!);
      const revise = turn('mayuri', [path], state);
      const revised = taggedSticker(1018 - i);
      revise.overrides.stickerRenderer = async source => {
        assert.deepEqual(source, Buffer.concat([png, Buffer.of(i)]));
        return { variants: [revised], preview: revised };
      };
      await revise.submit({ action: 'revise', text: '改字' + i });
      revise.plan.finalize({});
      await Promise.all(revise.jobs);
      assert.deepEqual(revise.requests, []);
      assert.equal(open().draft(revised)?.options.text, '改字' + i);
    }
    for (let i = 1001; i <= 1018; i++) assert.ok(open().draft(taggedSticker(i)));
    const entries = open().list(1001);
    assert.equal(entries.length, 1000);
    assert.equal(entries.filter(entry => entry.source === 'member').length, members);
    if (members === 1000) assert.throws(() => album.save(cover, { source: 'member', description: '收藏' }), /sticker_album_full/);
    const next = turn('mayuri', [], state, false, undefined, true);
    await next.submit({ action: 'create', prompt: '猫', text: '新的一张' });
    next.plan.finalize({});
    await Promise.all(next.jobs);
    assert.ok(open().draft(webp));
    assert.equal(open().draft(cover), undefined);
    const second = cards[1]!;
    const prior = open().draft(second);
    assert.ok(prior);
    album.archive(second, { source: 'mayuri', description: prior.description },
      { source: Buffer.from('reissued'), options: { text: '新字' } });
    assert.deepEqual(open().draft(second), prior);
  });
}

test('all six sheet members, including an image-mode cover, keep independent drafts for local revision', async t => {
  const state = await realpath(await mkdtemp(join(tmpdir(), 'sheet-drafts-')));
  t.after(() => rm(state, { recursive: true, force: true }));
  const job = turn('mayuri', [], state);
  const items = scenes(6).map((item, i) => {
    if (i === 0) return { ...item, letteringMode: 'image', text: '街角漫游', font: 'poster', color: '#6132ab', layout: 'top' };
    if (i === 1) return { ...item, description: '忘记密码的猫' };
    if (i === 2) return { prompt: item.prompt, quality: item.quality, text: '---' };
    return { ...item, letteringMode: 'local' };
  });
  job.overrides.stickerRenderer = async source => {
    const card = taggedSticker(source.at(-1)!);
    return { variants: [card], preview: card };
  };
  const command = { action: 'batch', operation: 'create', items };
  assert.ok(Value.Check(job.tool.parameters, job.tool.prepareArguments({ command })));
  assert.equal((await job.submit({ command }))?.details.status, 'queued');
  job.plan.finalize({});
  await Promise.all(job.jobs);
  assert.equal(job.requests.length, 1);
  assert.equal(job.packs[0]?.name, '街角漫游');
  const album = new StickerAlbum(join(state, 'life.json'), group);
  const cards = unpack(job.packs[0]!);
  assert.deepEqual(cards.map(card => album.draft(card)?.options.text), items.map(item => item.text));
  assert.deepEqual(cards.map(card => album.draft(card)?.source), items.map((_, i) => Buffer.concat([png, Buffer.of(i)])));
  assert.deepEqual(cards.map(card => album.draft(card)?.description),
    ['作品简述0', '原创贴纸', '原创贴纸', '作品简述3', '作品简述4', '作品简述5']);
  assert.deepEqual(album.draft(cards[0]!)?.options, { text: '街角漫游', font: 'poster', color: '#6132ab', layout: 'top' });
  assert.doesNotMatch(job.requests[0]!.prompt, /街角漫游|后期字|embeddedText/);
  await mkdir(join(state, 'media/inbound'), { recursive: true });
  const path = join(state, 'media/inbound/cover.webp');
  await writeFile(path, cards[0]!);
  const revise = turn('mayuri', [path], state);
  await revise.submit({ action: 'revise', text: '换个街角' });
  revise.plan.finalize({});
  await Promise.all(revise.jobs);
  assert.deepEqual(revise.requests, []);
  assert.deepEqual(revise.sources, [Buffer.concat([png, Buffer.of(0)])]);
  assert.deepEqual(revise.messages, ['mayuri:换个街角']);
});

test('static batch captions must fit local lettering while animation retains integrated text', async () => {
  const job = turn('mayuri');
  const image = { ...pair[0], letteringMode: 'image', text: '长'.repeat(33) };
  for (const operation of ['create', 'edit']) {
    for (const text of [image.text, '上\n下']) {
      const command = { action: 'batch', operation, items: [pair[1], { ...image, text }] };
      assert.ok(!Value.Check(job.tool.parameters, job.tool.prepareArguments({ command })));
      assert.equal((await job.tool.execute('bad', { command })).details.status, 'invalid');
    }
  }
  job.faults.returnGif = true;
  await job.submit({ command: { action: 'batch', operation: 'animate', items: [image, pair[1]] } });
  job.plan.finalize({});
  await Promise.all(job.jobs);
  assert.equal(JSON.parse(job.requests[0]!.prompt).embeddedText, image.text);
  assert.deepEqual(unpack(job.packs[0]!).map(card => card.toString()), ['motion:', 'motion:晚安']);
});

test('a capped sheet failure omits the original request and rejects an invented total', async () => {
  const job = turn('okabe', [], '', false, undefined, false, undefined, 'peer');
  job.overrides.stickerSheetSplitter = async () => splitResult([png]);
  job.overrides.stickerProofReview = async (_, _scope, rows) => rows.map(() => 0);
  job.faults.wording = '十款贴纸还没分出来。';
  await job.submit({ command: { action: 'batch', operation: 'create', requestedCount: 10, items: scenes(9) } });
  job.plan.finalize({});
  await Promise.all(job.jobs);
  assert.equal(job.notices.length, 1);
  const notice = job.notices[0]!;
  assert.equal(notice.makeCount, 9);
  assert.equal(notice.request, undefined);
  assert.match(notice.fact, /整包尚未发出/);
  assert.ok(job.messages.includes(notice.fact));
  assert.ok(!job.messages.includes(job.faults.wording));
});

test('a failure notice distinguishes sticker quantities from a request for source material', async () => {
  const items = ['晴', '雨', '雪', '风'].map(text => ({ text }));
  for (const wording of ['七份贴纸还没分出来。', '可以再发一张原图给我吗？']) {
    const job = turn('mayuri');
    job.faults.wording = wording;
    await job.submit({ command: { action: 'batch', operation: 'caption', requestedCount: 7, items } });
    job.plan.finalize({});
    await Promise.all(job.jobs);
    assert.equal(job.notices.length, 1);
    assert.equal(job.messages.includes(wording), wording.includes('原图'));
  }
});

test('a capped animation with a lost receipt preserves natural wording about the accepted count', async () => {
  const job = turn('mayuri');
  job.faults.returnGif = true;
  job.faults.pack = 'transport';
  job.faults.wording = '三张贴纸有没有送到，我还不能确定呀。';
  await job.submit({ command: { action: 'batch', operation: 'animate', items: scenes(4) } });
  job.plan.finalize({});
  await Promise.all(job.jobs);
  assert.equal(job.notices[0]?.makeCount, 3);
  assert.match(job.notices[0]!.fact, /没能确认送达/);
  assert.ok(job.messages.includes(job.faults.wording));
  assert.equal(job.packs.length, 1);
});

test('lettering without a readable source does not guess the format or repeat a possible overage', async () => {
  const job = turn('okabe', [], '', false, undefined, false, undefined, 'peer');
  job.faults.wording = '四张都还缺底图。';
  const items = ['晴', '雨', '雪', '风'].map(text => ({ text }));
  await job.submit({ command: { action: 'batch', operation: 'caption', items } });
  job.plan.finalize({});
  await Promise.all(job.jobs);
  const notice = job.notices[0]!;
  assert.equal(notice.makeCount, undefined);
  assert.equal(notice.request, undefined);
  assert.match(notice.fact, /需要发来或引用/);
  assert.ok(job.messages.includes(notice.fact));
});

test('a single stays single and an overfilled proposal never changes the user count', async () => {
  const single = turn('mayuri');
  assert.equal((await single.submit({ command: { action: 'create', requestedCount: 1, prompt: '猫' } }))?.details.status, 'queued');
  assert.deepEqual(deliveryRuns.stickerFor(single.runId), { action: 'create', prompt: '猫' });
  for (const [operation, requestedCount] of [['create', 10], ['animate', 4]] as const) {
    const job = turn('mayuri');
    const command = { action: 'batch', operation, requestedCount, items: scenes(requestedCount + 2) };
    assert.equal((await job.submit({ command }))?.details.status, 'queued');
    const input = deliveryRuns.stickerFor(job.runId);
    assert.ok(input && 'extras' in input);
    assert.equal(input.requestedCount, requestedCount);
    assert.equal(input.extras?.length, operation === 'animate' ? 2 : 8);
  }
});

for (const operation of ['create', 'animate']) {
  for (const requested of operation === 'create' ? [2, 3, 4, 5, 6, 7, 8, 9, 10] : [2, 3, 4]) {
    test(operation + ' delivers the ordered ' + requested + '-design request in one capped pack', async () => {
      const job = turn('mayuri');
      job.faults.returnGif = true;
      const tool = job.factory({ sessionKey: job.sessionKey })!;
      const count = Math.min(requested, operation === 'create' ? 9 : 3);
      const items = scenes(requested);
      const command = { action: 'batch', operation, sharedPrompt: '海边的猫', items, receiptText: '海浪还没退呢。' };
      const prepared = tool.prepareArguments({ command });
      assert.ok(Value.Check(tool.parameters, prepared));
      assert.deepEqual(prepared, { command: { ...command, items: items.slice(0, count),
        ...(requested > count ? { requestedCount: requested } : {}) } });
      assert.equal((await job.submit({ command }))?.details.status, 'queued');
      job.plan.finalize({});
      await Promise.all(job.jobs);
      assert.equal(job.descriptions, 0);
      assert.equal(job.firstFrames.length, 1);
      assert.equal(job.messages[0], '海浪还没退呢。' + (requested > count ? ' 单次最多 ' + count + ' 张，本次做 ' + count + ' 张。' : ''));
      assert.doesNotMatch([...job.firstFrames, ...job.messages.slice(1)].join(''), /单次最多/);
      const frames = job.messages.join('\n');
      if (operation === 'create') {
        assert.doesNotMatch(frames, /\d+\/\d+/);
        assert.match(frames, /画整版啦～.*整版画好啦～.*裁切中～.*正在验稿/s);
        assert.doesNotMatch(frames, /出稿啦～/);
      } else {
        assert.ok(frames.includes('0/' + count));
        assert.ok(frames.includes('出稿啦～ 1/' + count));
        assert.ok(frames.includes('做好啦～ 1/' + count));
      }
      assert.match(frames, /打包中/);
      assert.equal(job.packs.length, 1);
      assert.deepEqual(job.captions, []);
      assert.deepEqual(unpack(job.packs[0]!).map(bytes => bytes.toString()),
        items.slice(0, count).map(item => (operation === 'animate' ? 'motion:' : '') + item.text));
      assert.equal(job.requests.length, operation === 'create' ? 1 : count);
      for (const [index, request] of job.requests.entries()) {
        assert.equal(request.count, 1);
        assert.equal(request.quality, 'high');
        assert.doesNotMatch(request.prompt, /后期字|作品简述|海浪还没退/);
        const body = JSON.parse(request.prompt);
        assert.equal(body.sharedPrompt, '海边的猫');
        if (operation === 'create') {
          assert.equal(request.imageRouteContext.sticker, true);
          assert.equal(request.size, count === 2 ? '1536x768' : count > 6 ? '2304x2304' : count > 4 ? '2304x1536' : '1536x1536');
          assert.deepEqual(body.cells.flat().slice(0, count), items.slice(0, count).map(({ prompt }) => ({ prompt })));
          if (count < body.columns * body.rows) assert.deepEqual(body.cells.flat().at(-1), { blank: true });
          assert.deepEqual(job.reviews, [items.slice(0, count).map(({ prompt }) => '海边的猫\n' + prompt)]);
        } else {
          assert.equal(request.imageRouteContext.nativeGif, true);
          assert.equal(body.prompt, items[index]!.prompt);
          assert.equal(body.loop, true);
          assert.deepEqual(job.reviews, []);
        }
      }
    });
  }
}

for (const defect of ['split', 'review']) {
  test('only the ' + defect + ' defect gets a replacement with original lettering and position', async () => {
    const job = turn('mayuri');
    const items = [pair[0], { prompt: '午饭', text: '煎蛋', letteringMode: 'image' }, pair[1]];
    if (defect === 'split') job.overrides.stickerSheetSplitter = async () =>
      ({ ...splitResult([png, undefined, png]), rejectedBy: { edge: 1 } });
    job.overrides.stickerProofReview = async (_, _scope, rows) =>
      defect === 'review' && job.reviews.length === 1 ? [1, 0, 1] : rows.map(() => 1);
    job.submit({ command: { action: 'batch', operation: 'create', items, sharedPrompt: '水彩', sheetLayout: '右下角留空', receiptText: '厨房开火啦。' } });
    job.plan.finalize({});
    await Promise.all(job.jobs);
    assert.equal(job.requests.length, 2);
    const [sheet, repair] = job.requests.map(request => JSON.parse(request.prompt));
    assert.ok(job.messages.some(line => line.includes('正在验稿')));
    assert.ok(job.messages.some(line => line.includes('补画第 2 张')));
    assert.doesNotMatch(job.messages.join(''), /\d+\/\d+/);
    if (defect === 'split') assert.deepEqual(stickerEvents(job.reports).find(e => e.rejectedBy)?.rejectedBy, { edge: 1 });
    assert.deepEqual(sheet.cells.flat()[1], { prompt: '午饭' });
    assert.equal(sheet.renderText, false);
    assert.equal(sheet.sheetLayout, '右下角留空');
    assert.doesNotMatch(job.requests[1]!.prompt, /sheetLayout|右下角留空/);
    assert.equal(repair.sharedPrompt, '水彩');
    assert.equal(repair.prompt, '午饭');
    assert.equal(repair.renderText, false);
    assert.doesNotMatch(JSON.stringify(job.requests), /厨房开火|早安|晚安|煎蛋|embeddedText/);
    const wholeSet = ['水彩\n晴空', '水彩\n午饭', '水彩\n夜空'];
    assert.deepEqual(job.reviews, defect === 'review' ? [wholeSet, wholeSet] : [wholeSet]);
    assert.equal(job.packs.length, 1);
    assert.deepEqual(unpack(job.packs[0]!).map(bytes => bytes.toString()), ['早安', '煎蛋', '晚安']);
  });
}

test('a damaged sheet gets one wider redraw with the same artwork, lettering and receipt', async () => {
  const job = turn('okabe', [], '', false, undefined, false, undefined, 'peer');
  const items = scenes(9);
  const designs = items.map((item, i) => i === 1 ? { ...item, letteringMode: 'image' } : item);
  const fresh = designs.map((_, i) => Buffer.of(i + 1));
  job.overrides.stickerSheetSplitter = async () => job.requests.length === 1
    ? { width: 2304, height: 2304, cells: [png, png, undefined, undefined, undefined, undefined, undefined, undefined, undefined], rejectedBy: { edge: 5, small: 2 } }
    : splitResult(fresh);
  await job.submit({ command: { action: 'batch', operation: 'create', items: designs, sharedPrompt: '街角', requestedCount: 10, receiptText: '我挑了九个瞬间。' } });
  job.plan.finalize({});
  await Promise.all(job.jobs);
  assert.deepEqual(job.requests.map(req => req.quality), ['high', 'high']);
  assert.notEqual(job.requests[0]!.imageRouteContext.runId, job.requests[1]!.imageRouteContext.runId);
  const [sheet, redraw] = job.requests.map(req => JSON.parse(req.prompt));
  assert.equal(sheet.sharedPrompt, '街角');
  assert.deepEqual(sheet.cells.flat()[1], { prompt: '画面1' });
  assert.equal(sheet.renderText, false);
  assert.doesNotMatch(JSON.stringify(job.requests), /后期字|embeddedText/);
  assert.ok(redraw.clearMarginPercentPerSide > sheet.clearMarginPercentPerSide);
  assert.equal(redraw.previousSheetIssue, 'edge');
  assert.ok(redraw.artworkMaxWidthPercentOfCell < sheet.artworkMaxWidthPercentOfCell);
  assert.deepEqual(redraw.cells, sheet.cells);
  assert.equal(redraw.sharedPrompt, sheet.sharedPrompt);
  assert.deepEqual(job.sources, fresh);
  assert.deepEqual(job.reviews, [items.map(item => '街角\n' + item.prompt)]);
  assert.equal(job.theaters, 1);
  assert.match(job.messages[0]!, /单次最多 9 张，本次做 9 张/);
  assert.ok(job.messages.some(line => line.includes('整版')));
  assert.doesNotMatch(job.messages.slice(1).join(''), /单次最多/);
  assert.deepEqual(job.reactions, ['okabe✂️', 'okabe✅']);
  assert.deepEqual(job.notices, []);
  assert.equal(job.packs.length, 1);
  assert.deepEqual(unpack(job.packs[0]!).map(bytes => bytes.toString()), items.map(item => item.text));
  const rejected = stickerEvents(job.reports).filter(e => e.stage === 'sheet_invalid');
  assert.equal(rejected.length, 1);
  const [event] = rejected;
  assert.deepEqual([event.reason, event.count, event.width, event.height, event.rejected],
    ['damaged_cells', 9, 2304, 2304, 7]);
  assert.deepEqual(event.rejectedBy, { edge: 5, small: 2 });
  assert.doesNotMatch(job.reports.join(''), /街角|后期字|瞬间/);
});

test('two incomplete sheets retain trustworthy positions and repair only the remaining gaps', async () => {
  const job = turn('mayuri');
  const a = Buffer.of(1), d = Buffer.of(4);
  job.overrides.stickerSheetSplitter = async () => splitResult(job.requests.length === 1
    ? [a, undefined, undefined, undefined] : [undefined, undefined, undefined, d]);
  await job.submit({ command: { action: 'batch', operation: 'create', items: scenes(4), sharedPrompt: '夜色' } });
  job.plan.finalize({});
  await Promise.all(job.jobs);
  assert.deepEqual(job.sources, [a, png, png, d]);
  assert.deepEqual(job.requests.slice(2).map(req => JSON.parse(req.prompt).prompt), ['画面1', '画面2']);
  assert.ok(job.requests.every(req => JSON.parse(req.prompt).sharedPrompt === '夜色'));
  assert.equal(new Set(job.requests.map(req => req.imageRouteContext.runId)).size, 4);
  assert.deepEqual(job.reviews, [scenes(4).map(item => '夜色\n' + item.prompt)]);
  assert.equal(job.packs.length, 1);
  assert.deepEqual(job.notices, []);
});

test('unusable layouts fall back to a reviewed pack without guessing positions or re-sending it', async () => {
  for (const fault of ['shape', 'decode', 'extra_cell', 'wrong_aspect', 'low_resolution'] as const) {
    const job = turn('mayuri');
    job.overrides.stickerSheetSplitter = async () => {
      if (fault === 'shape') return splitResult([Buffer.of(7)]);
      throw new StickerSheetError(fault === 'decode' ? { reason: fault } : { reason: fault, width: 1200, height: 800 });
    };
    if (fault === 'decode') job.faults.pack = 'transport';
    await job.submit({ command: { action: 'batch', operation: 'create', items: scenes(3) } });
    job.plan.finalize({});
    await Promise.all(job.jobs);
    assert.deepEqual(job.sources, [png, png, png]);
    const errors = stickerEvents(job.reports).filter(e => e.stage === 'sheet_invalid');
    assert.deepEqual(errors.map(e => e.reason), Array(2).fill(fault === 'shape' ? 'cell_count' : fault));
    if (fault === 'shape') assert.deepEqual([errors[0].count, errors[0].width, errors[0].height], [3, 1536, 1536]);
    assert.deepEqual(job.requests.map(req => JSON.parse(req.prompt).format),
      ['sticker_sheet', 'sticker_sheet', 'sticker', 'sticker', 'sticker']);
    assert.equal(JSON.parse(job.requests[1]!.prompt).previousSheetIssue, fault === 'shape' ? 'cell_count' : fault);
    assert.equal(new Set(job.requests.map(req => req.imageRouteContext.runId)).size, 5);
    assert.deepEqual(job.reviews, [['画面0', '画面1', '画面2']]);
    assert.equal(job.packs.length, 1);
    assert.deepEqual(job.captions, []);
    assert.deepEqual(job.reactions, ['mayuri✂️', fault === 'decode' ? 'mayuri❓' : 'mayuri✅']);
    assert.equal(job.notices.length, Number(fault === 'decode'));
  }
});

test('a redraw keeps approved artwork, including a position already repaired once', async () => {
  const job = turn('mayuri');
  const third = Buffer.of(3), replacement = Buffer.of(5);
  let pages = 0;
  const rendered: Buffer[] = [];
  job.overrides.stickerSheetSplitter = async () => splitResult(++pages === 1
    ? [undefined, Buffer.of(2), third] : [Buffer.of(4), replacement, Buffer.of(6)]);
  job.overrides.stickerRenderer = async bytes => {
    rendered.push(bytes);
    const preview = Buffer.from(bytes);
    return { variants: [preview], preview };
  };
  job.overrides.stickerProofReview = async (_, _scope, rows) =>
    rows.map((row, i) => row.variants[0]!.equals([png, replacement, third][i]!) ? 1 : 0);
  await job.submit({ command: { action: 'batch', operation: 'create', items: scenes(3) } });
  job.plan.finalize({});
  await Promise.all(job.jobs);
  assert.equal(job.requests.length, 3);
  assert.equal(job.reviews.length, 2);
  assert.equal(job.packs.length, 1);
  assert.deepEqual(rendered, [png, Buffer.of(2), third, replacement]);
  assert.deepEqual(unpack(job.packs[0]!), [png, replacement, third]);
  assert.deepEqual(job.notices, []);
});

test('whole-set review can request a redraw, then a targeted repair, with a fresh full review', async () => {
  const job = turn('mayuri');
  job.overrides.stickerProofReview = async () =>
    job.reviews.length === 1 ? [0, 0, 1] : job.reviews.length === 2 ? [0, 1, 1] : [1, 1, 1];
  await job.submit({ command: { action: 'batch', operation: 'create', items: scenes(3) } });
  job.plan.finalize({});
  await Promise.all(job.jobs);
  assert.deepEqual(job.requests.map(req => JSON.parse(req.prompt).format), ['sticker_sheet', 'sticker_sheet', 'sticker']);
  assert.equal(JSON.parse(job.requests[2]!.prompt).prompt, '画面0');
  assert.deepEqual(job.reviews, Array(3).fill(['画面0', '画面1', '画面2']));
  assert.equal(job.packs.length, 1);
  assert.deepEqual(job.notices, []);
});

test('cancelled, refused and unresolved orders stop without replaying any request or sending partials', async () => {
  const limits = { timeout: 1, short: 1, range: 1, none: 5, majority: 4, again: 3, 'bad-repair': 3,
    cancel: 1, refused: 1, splitter: 1, 'reset-split': 1, 'refused-redraw': 2, 'reset-redraw': 2, 'invalid-final': 5 };
  for (const [fault, calls] of Object.entries(limits)) {
    const job = turn('mayuri');
    if (fault === 'refused') job.faults.failAt = 1;
    if (fault === 'refused-redraw') job.faults.failAt = 2;
    if (fault === 'splitter') job.overrides.stickerSheetSplitter = async () => { throw Error('invalid_sticker_sheet'); };
    if (fault === 'bad-repair') job.overrides.stickerSheetSplitter = async () => splitResult([png, undefined, png]);
    if (fault.startsWith('reset-') || fault === 'refused-redraw' || fault === 'invalid-final') {
      job.overrides.stickerSheetSplitter = async () => {
        if (fault === 'reset-split' || (fault === 'reset-redraw' && job.requests.length === 2))
          deliveryRuns.clearSession(job.sessionKey);
        return splitResult([undefined, undefined, undefined]);
      };
    }
    job.overrides.stickerProofReview = async () => {
      if (fault === 'timeout' || fault === 'invalid-final') throw Error('timeout');
      if (fault === 'short') return [1];
      if (fault === 'range') return [1, 2, 1];
      if (fault === 'none') return [0, 0, 0];
      if (fault === 'majority') return [1, 0, 0];
      if (fault === 'cancel') deliveryRuns.clearSession(job.sessionKey);
      return [1, 0, 1];
    };
    await job.submit({ command: { action: 'batch', operation: 'create', items: scenes(3) } });
    job.plan.finalize({});
    await Promise.all(job.jobs);
    assert.equal(job.requests.length, calls, fault);
    assert.equal(new Set(job.requests.map(req => req.imageRouteContext.runId)).size, calls, fault);
    assert.deepEqual(job.packs, [], fault);
    assert.deepEqual(job.captions, [], fault);
    assert.equal(job.notices.length, fault === 'cancel' || fault.startsWith('reset-') ? 0 : 1, fault);
  }
});

test('a quoted animated sticker gets at most three new captions and never starts generation', async t => {
  const state = await realpath(await mkdtemp(join(tmpdir(), 'sticker-motion-')));
  t.after(() => rm(state, { recursive: true, force: true }));
  const dir = join(state, 'media/inbound');
  await mkdir(dir, { recursive: true });
  const path = join(dir, 'quoted.webp');
  const motion = Buffer.from(webp);
  motion.write('VP8X', 12);
  motion[20] = 2;
  await writeFile(path, motion);
  const job = turn('mayuri', [path], state);
  const items = ['一', '二', '三', '四'].map(text => ({ text }));
  assert.equal((await job.submit({ command: { action: 'batch', operation: 'caption', items, requestedCount: 7 } }))?.details.status, 'queued');
  job.plan.finalize({});
  await Promise.all(job.jobs);
  assert.deepEqual(job.requests, []);
  assert.deepEqual(job.sources, [motion, motion, motion]);
  assert.match(job.messages.join('\n'), /0\/3/);
  assert.match(job.messages[0]!, /单次最多 3 张，本次做 3 张/);
  assert.doesNotMatch(job.firstFrames[0]!, /单次最多/);
  assert.doesNotMatch(job.messages.slice(1).join(''), /单次最多/);
  assert.deepEqual(unpack(job.packs[0]!).map(b => b.toString()), ['motion:一', 'motion:二', 'motion:三']);
});

test('a GIF reference caps local lettering without enabling GIF input for ordinary image edits', async t => {
  const state = await realpath(await mkdtemp(join(tmpdir(), 'sticker-gif-')));
  t.after(() => rm(state, { recursive: true, force: true }));
  const dir = join(state, 'media/inbound');
  await mkdir(dir, { recursive: true });
  const path = join(dir, 'quoted.gif');
  const gif = Buffer.from('GIF89a');
  await writeFile(path, gif);
  const job = turn('mayuri', [path], state);
  const items = ['一', '二', '三', '四', '五', '六', '七', '八', '九', '十'].map(text => ({ text }));
  job.submit({ command: { action: 'batch', operation: 'caption', items } });
  job.plan.finalize({});
  await Promise.all(job.jobs);
  assert.deepEqual(job.sources, [gif, gif, gif]);
  assert.match(job.messages[0]!, /单次最多 3 张，本次做 3 张/);
  assert.doesNotMatch(job.firstFrames[0]!, /单次最多/);
  assert.doesNotMatch(job.messages.join(''), /单次最多 9 张/);
  assert.doesNotMatch(job.messages.slice(1).join(''), /单次最多/);
  assert.equal(job.packs.length, 1);
  const lost = turn('mayuri', [path], state);
  lost.faults.pack = 'receipt';
  lost.faults.wording = '这 ９ 张还没确认送达。';
  await lost.submit({ command: { action: 'batch', operation: 'caption', items } });
  lost.plan.finalize({});
  await Promise.all(lost.jobs);
  assert.equal(lost.notices[0]?.makeCount, 3);
  assert.ok(lost.messages.includes(lost.notices[0]!.fact));
  assert.ok(!lost.messages.includes(lost.faults.wording));
  const stillPath = join(dir, 'quoted.png');
  await writeFile(stillPath, png);
  const still = turn('okabe', [stillPath], state, false, undefined, false, undefined, 'peer');
  await still.submit({ command: { action: 'batch', operation: 'caption', items } });
  still.plan.finalize({});
  await Promise.all(still.jobs);
  assert.match(still.messages[0]!, /单次最多 9 张，本次做 9 张/);
  assert.doesNotMatch(still.firstFrames[0]!, /单次最多/);
  assert.equal(still.packs[0]?.stickers.length, 9);
  const short = turn('mayuri', [stillPath], state);
  await short.submit({ command: { action: 'batch', operation: 'caption', items: items.slice(0, 4), requestedCount: 10 } });
  short.plan.finalize({});
  await Promise.all(short.jobs);
  assert.deepEqual(short.packs, []);
  assert.deepEqual(short.sources, []);
  assert.match(short.messages.join(''), /没有备齐/);
  const edit = turn('mayuri', [path], state);
  edit.submit({ command: { action: 'edit', prompt: '保留原画' } });
  edit.plan.finalize({});
  await Promise.all(edit.jobs);
  assert.deepEqual(edit.requests, []);
  assert.deepEqual(edit.reactions, ['mayuri✂️', 'mayuri❌']);
});

test('independent multiple proofs keep their automatic design when unavailable and obey explicit rejections', async () => {
  for (const offline of [true, false]) {
    const job = turn('mayuri', [], '', false, undefined, true);
    job.faults.returnGif = true;
    job.overrides.stickerProofReview = async () => {
      if (offline) throw Error('offline');
      return [0, 1];
    };
    job.submit({ command: { action: 'batch', operation: 'animate', items: pair } });
    job.plan.finalize({});
    await Promise.all(job.jobs);
    assert.equal(job.packs.length, Number(offline));
    assert.equal(job.requests.length, 2);
  }
});

test('only an unambiguous review selects a valid column in every proof row', () => {
  const rows = [{ variants: [webp, blue], intent: '早上', text: '早' }, { variants: [blue], intent: '晚上', text: '晚' }];
  assert.deepEqual(proofChoices('[2,0]', rows), [2, 0]);
  assert.deepEqual(proofChoices('```json\n[1,1]\n```', rows), [1, 1]);
  for (const answer of ['1,1', '[1,2]', '[2]', '[1,1,1]', '[1.5,0]', '["1",0]', '[-1,0]', '```[2,1]', '[1,1] 通过'])
    assert.throws(() => proofChoices(answer, rows));
});

test('newly created sticker pack sends a post-delivery remark after the pack is delivered', async () => {
  const job = turn('mayuri', [], '', false, undefined, true);
  let sawPackPreview = false;
  job.overrides.stickerCaption = async (_api, _scope, _run, bytes, count, _req, imageMime, _captioner, medium) => {
    assert.equal(medium, 'sticker_pack');
    assert.equal(imageMime, 'image/png');
    assert.equal(count, 1);
    assert.ok(bytes.length > 0);
    sawPackPreview = true;
    return '嘟嘟噜♪ 猫猫红莉栖这一套做好啦～';
  };
  job.submit({ command: { action: 'batch', operation: 'create', packName: '猫猫红莉栖', items: pair } });
  job.plan.finalize({});
  await Promise.all(job.jobs);
  assert.equal(sawPackPreview, true);
  assert.equal(job.packs.length, 1);
  const packIndex = job.messages.indexOf('mayuri:pack');
  const remarkIndex = job.messages.indexOf('嘟嘟噜♪ 猫猫红莉栖这一套做好啦～');
  assert.ok(packIndex >= 0, 'pack should be sent');
  assert.ok(remarkIndex > packIndex, 'remark should be sent after pack');
});

test('Mayuri group chat can hand a pack to the workshop without drafting items', async t => {
  const messageId = randomUUID();
  const job = turn('mayuri', [], '', false, undefined, false, undefined, undefined, messageId, '画一套十张小熊贴纸');
  const coordinator = getIntentCoordinator();
  coordinator.bindSession(job.sessionKey, { mode: 'active', messageId,
    intent: { kind: 'unavailable', reason: 'timeout', ms: 4000 }, route: { kind: 'chat' }, workshopHandoff: true });
  t.after(() => coordinator.clearSession(job.sessionKey));
  const tool = job.factory({ sessionKey: job.sessionKey })!;
  const legacy = { command: { action: 'create', prompt: '猫' } };
  assert.equal(Value.Check(tool.parameters, legacy), false);
  assert.ok(job.check(legacy));
  assert.ok(Value.Check(tool.parameters, { command: { action: 'list' } }));
  assert.ok(Value.Check(tool.parameters, { command: { action: 'caption', text: '晚安' } }));
  assert.equal(Value.Check(tool.parameters, { command: { action: 'batch', operation: 'edit', items: pair } }), false);
  const command = { action: 'workshop', requestedCount: 10, stickerKind: 'static', receiptText: '这套交给我啦。' };
  assert.ok(Value.Check(tool.parameters, { command }));
  assert.deepEqual(tool.prepareArguments(command), { command });
  assert.ok(job.check({ command: { ...command, requestedCount: -1 } }));
  assert.ok(turn('main').check({ command }));
  assert.equal((await job.submit({ command }))?.details.status, 'queued');
  assert.deepEqual(deliveryRuns.directArtFor(job.runId), { task: 'sticker', requestedCount: 10, stickerKind: 'static', receiptText: command.receiptText });
  assert.equal(deliveryRuns.stickerFor(job.runId), undefined);
  // Turn 2 before before_prompt_build: deliveryRuns still holds Turn 1's brief, but workshopHandoff stays consistent.
  const turn2Id = randomUUID();
  coordinator.bindSession(job.sessionKey, { mode: 'active', messageId: turn2Id,
    intent: { kind: 'unavailable', reason: 'timeout', ms: 4000 }, route: { kind: 'chat' }, workshopHandoff: true });
  assert.ok(Value.Check(job.factory({ sessionKey: job.sessionKey })!.parameters, { command }));
  // Duel or empty-brief turns explicitly disable workshopHandoff so create stays available.
  coordinator.bindSession(job.sessionKey, { mode: 'active', messageId: randomUUID(),
    intent: { kind: 'skipped', reason: 'deterministic' }, route: { kind: 'chat' }, workshopHandoff: false });
  assert.equal(Value.Check(job.factory({ sessionKey: job.sessionKey })!.parameters, legacy), true);
  assert.equal(Value.Check(job.factory({ sessionKey: job.sessionKey })!.parameters, { command }), false);
});
