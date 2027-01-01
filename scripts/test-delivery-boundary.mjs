#!/usr/bin/env node
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { amadeusRelayStickerPack, amadeusRelaySoundSticker } from '../integrations/openclaw/delivery-boundary/install.mjs';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname } from 'node:path';
import vm from 'node:vm';
import { mock } from 'node:test';
import { patch as installCompanionMentions } from './patch-openclaw-okabe-mention.mjs';
import { patchCompactionStatus, pins as compactionPins } from '../integrations/openclaw/delivery-boundary/compaction-status.mjs';
import { patchCoreSource, patchWhatsAppSource, patchWhatsAppIngressQueueSource, patchWhatsAppConversationBatchingSource, patchWhatsAppNativeBatchingSource } from './patch-openclaw-whatsapp-voice-lifecycle.mjs';
import { patchWhatsAppMonitorSource } from './patch-openclaw-whatsapp-image-burst.mjs';
import { patchSource as patchHabitatContext } from './patch-openclaw-habitat-context.mjs';
import { PIN, installSource, upstream, boundaryHookKeys, verifyLiveSource } from '../integrations/openclaw/delivery-boundary/install.mjs';
import { CORE_PIN as IMAGE_COMPLETION_PIN, assertPinnedCoreVersion, installCoreCompletionSource } from '../integrations/openclaw/delivery-boundary/core-completion.mjs';
const require = createRequire(new URL('../plugins/amadeus/package.json', import.meta.url));
const host = dirname(dirname(dirname(require.resolve('openclaw/plugin-sdk/core'))));
const original = process.env.AMADEUS_WHATSAPP_UPSTREAM_MODULE ? await readFile(process.env.AMADEUS_WHATSAPP_UPSTREAM_MODULE,'utf8') : await upstream(process.env.AMADEUS_WHATSAPP_ARCHIVE);
const template = await readFile(new URL('../integrations/openclaw/delivery-boundary/whatsapp-plan.js', import.meta.url),'utf8');
const statusTemplate = await readFile(new URL('../integrations/openclaw/delivery-boundary/whatsapp-status-reaction.js', import.meta.url),'utf8');
const acorn=createRequire(host+'/package.json')('acorn');
function acornParse(source){return acorn.parse(source,{ecmaVersion:'latest',sourceType:'module'});}
import { patchArtWorker, workerModule } from '../integrations/openclaw/delivery-boundary/art-worker.mjs';
const workerSource = await readFile(host+'/dist/'+workerModule,'utf8');
const workerPatch = patchArtWorker(workerSource);
acornParse(workerPatch);
assert.ok(workerPatch.includes('pluginSubagentToolsAllow: ["amadeus_workshop"]'));
assert.ok(workerPatch.includes('attachments: params.artworkAttachments'));
assert.throws(()=>patchArtWorker(workerSource+' '), /upstream_changed/);
const transformed=installSource(original,template,host,statusTemplate);
// Live-module verification: the installed module carries every template hook;
// a stale boundary (e.g. without sendReaction) must fail the deploy.
assert.ok(boundaryHookKeys(template,host).includes('sendReaction'));
assert.deepEqual(verifyLiveSource(transformed,template,host,statusTemplate),boundaryHookKeys(template,host));
assert.throws(()=>verifyLiveSource(installSource(original,template.replace('sendReaction: (emoji) =>','staleReaction: (emoji) =>'),host,statusTemplate),template,host,statusTemplate),/hooks_missing:sendReaction/u);
assert.throws(()=>verifyLiveSource(installSource(original,template,host),template,host,statusTemplate),/hooks_missing:status_reaction_controller/u);
assert.throws(()=>verifyLiveSource(original,template,host),/hooks_missing|port_missing/u);
console.log('DELIVERY_BOUNDARY_LIVE_VERIFY=passed');
// Exercise the exact pinned OpenClaw accepted + terminal lifecycle functions.
// Only task identity/origin and persisted attachment facts cross this bridge.
const coreOriginal=await readFile(`${host}/dist/${IMAGE_COMPLETION_PIN.module}`,'utf8');
assertPinnedCoreVersion('2026.9.4');
assert.throws(()=>assertPinnedCoreVersion('2026.9.5'),/version_mismatch/u);
const corePatched=installCoreCompletionSource(coreOriginal,host);
assert.throws(()=>installCoreCompletionSource(coreOriginal+'\n',host),/digest_mismatch/u);
assert.throws(()=>installCoreCompletionSource(coreOriginal.replace('async function wakeMediaGenerationTaskCompletion(params)','async function wakeMediaGenerationTaskCompletionChanged(params)'),host),/anchor_mismatch/u);
const coreAst=acornParse(corePatched);
const functionNode=(name,source=corePatched)=>acornParse(source).body.find(node=>node.type==='FunctionDeclaration'&&node.id?.name===name);
{
  // Execute the deployed group admission function, before model or tool selection.
  const source = installCompanionMentions(transformed);
  const parts = ['applyGroupGating','amadeusDuelRecipient','amadeusArtworkRecipient','amadeusOkabeNativeMentionAllowed','amadeusGroupBot']
    .map(name => { const node = functionNode(name,source); return source.slice(node.start,node.end); });
  const accounts = ['secondary','okabe','mayuri'];
  const cfg = {channels:{whatsapp:{accounts:Object.fromEntries(accounts.map(a=>[a,{enabled:true}]))}}};
  const gate = vm.runInNewContext(parts.join('\n')+'\napplyGroupGating',{
    __amadeusDeliveryBoundaryV2_20260930:{ groupRoundsEnabled: group => group==='lab',
      stickerDuel: { route: (_group, _id, text, sticker, _accounts, target) =>
        text === '来斗图吧' || sticker ? target ?? 'okabe' : undefined } },
    getSenderIdentity: msg=>msg.sender, getSelfIdentity: msg=>msg.self,
    requireWhatsAppInboundAdmission: msg=>msg.admission,
    resolveWhatsAppInboundPolicy: ({accountId})=>({account:{accountId},resolveConversationGroupPolicy:()=>({})}),
    resolveWhatsAppAccount: ({accountId})=>({authDir:accountId}),readWebSelfId:id=>({jid:id}),
    identitiesOverlap:(a,b)=>Boolean(a?.jid && a.jid===b?.jid),
    getMentionIdentities:msg=>msg.mentions, getReplyContext:msg=>msg.quote,
    amadeusGroupVoicePaired:()=>false, noteGroupMember(){}, buildMentionConfig:()=>({}),
    stripMentionsForCommand:s=>s, parseActivationCommand:()=>({}),isOwnerSender:()=>false,
    debugMention:msg=>({wasMentioned:msg.mentions.some(m=>m.jid===msg.self.jid)}),
    resolveGroupActivationFor:({accountId})=>accountId==='secondary'?'always':'mention',
    implicitMentionKindWhen:(_,yes)=>yes?['quoted_bot']:[],
    resolveInboundMentionDecision:({facts,policy})=>({shouldSkip:policy.requireMention&&!facts.wasMentioned&&!facts.implicitMentionKinds.length}),
    shouldWarnForGroupDrop:()=>false,skipGroupMessageAndStoreHistory:()=>({shouldProcess:false}),
  });
  async function recipients(kind, mentions=[], author='mayuri', sender='human',group='lab',body='继续',sticker=false) {
    const enabled=[];
    for(const accountId of accounts) {
      const msg={admission:{accountId,conversation:{id:group}},platform:{senderJid:sender},sender:{jid:sender},
        self:{jid:accountId},event:{id:'new'},mentions:mentions.map(jid=>({jid})),payload:{body,...(sticker ? {media:{kind:'sticker',path:sticker==='missing'?undefined:'/inbound/one.webp'},
          ...(sticker==='quoted'?{}:{channelStructuredContext:[{type:'media',payload:{kind:'sticker'}}]})} : {})},
        quote:{id:'original',sender:{jid:author,label:'Mayuri'},media:{kind}}};
      if((await gate({cfg,msg,replyLogger:{debug(){}}})).shouldProcess) enabled.push(accountId);
    }
    return enabled;
  }
  for(const kind of ['sticker','image','video']){
    assert.deepEqual(await recipients(kind),['mayuri']);
    for(const target of accounts) assert.deepEqual(await recipients(kind,[target]),[target]);
    assert.deepEqual(await recipients(kind,[],'someone'),['secondary']);
  }
  assert.deepEqual(await recipients(undefined),['secondary','mayuri']);
  assert.deepEqual(await recipients('image',[],'mayuri','human','elsewhere'),['secondary','mayuri']);
  // The transport alone cannot infer an invitation. The intent hook owns text routing.
  assert.deepEqual(await recipients(undefined, [], 'someone', 'human', 'lab', '来斗图吧'), ['secondary']);
  assert.deepEqual(await recipients(undefined, [], 'someone', 'human', 'lab', '', true), ['okabe']);
  assert.deepEqual(await recipients(undefined, ['mayuri'], 'someone', 'human', 'lab', '', true), ['mayuri']);
  assert.deepEqual(await recipients(undefined, [], 'someone', 'human', 'lab', '', 'missing'), ['secondary']);
  assert.deepEqual(await recipients('sticker', [], 'mayuri', 'human', 'lab', '加字', 'quoted'), ['mayuri']);
  assert.deepEqual(await recipients(undefined, [], 'someone', 'human', 'other', '来斗图吧'), ['secondary']);
  assert.deepEqual(await recipients(undefined, [], 'someone', 'mayuri', 'lab', '来斗图吧'), ['secondary']);
  console.log('WHATSAPP_QUOTED_ARTWORK_SINGLE_RECIPIENT=passed');
}
{
  const source = installCompanionMentions(transformed);
  const parts = [
    'applyGroupGating',
    'amadeusDuelRecipient',
    'amadeusArtworkRecipient',
    'allGroupCompanionsIdentified',
    'amadeusMatchExternalAi',
    'amadeusResolveSpeakerIdentity',
    'amadeusResolveMentionTargets',
    'amadeusExtractQuotedMessage',
    'amadeusReadRecentOrders',
    'amadeusMergeGroupHistory',
    'amadeusIntentRecipient',
    'amadeusOkabeNativeMentionAllowed',
    'amadeusGroupBot',
  ].map(name => { const node = functionNode(name,source); return source.slice(node.start,node.end); });
  const accounts = ['secondary','okabe','mayuri'];
  const cfg = {channels:{whatsapp:{accounts:Object.fromEntries(accounts.map(a=>[a,{enabled:true}]))}}};
  const saul = { id: 'saul', name: '古德曼', lid: '5550100004@lid', e164: '+15550100004' };
  let mode = 'active';
  let classifyCalls = 0;
  let routeKind = 'direct_art_group';
  let duelAction = 'none';
  const rounds = new Map();
  let playing = false;
  const observedActors = [];
  const observedInputs = [];
  const contextBuffer = new Map();
  let editing = false;
  const sharedLookups = [];
  const attached = [];
  let recentOrdersStub = [{ medium: 'sticker', status: 'working' }, { medium: 'image', status: 'sent' }];
  const gate = vm.runInNewContext(parts.join('\n')+'\napplyGroupGating',{
    __amadeusDeliveryBoundaryV2_20260930:{
      groupRoundsEnabled: group => group==='lab',
      stickerDuel: {
        active: () => playing,
        turn: (_, id) => rounds.get(id),
        route: (_, id, action) => {
          if (action !== 'continue' && action !== 'stop') return;
          playing = action !== 'stop';
          rounds.set(id, { account: 'okabe' });
          return 'okabe';
        },
      },
      intentMode: () => mode,
      externalAis: () => [saul],
      matchesAi: (peer, value) => value === peer.lid || value === peer.e164,
      recordIntentContextMessage: (key, msg) => {
        const list = contextBuffer.get(key) ?? [];
        if (msg.id && list.some(item => item.id === msg.id)) return;
        list.push(msg);
        contextBuffer.set(key, list);
      },
      recentIntentContextMessages: (key, excludeId) => (contextBuffer.get(key) ?? []).filter(item => !excludeId || item.id !== excludeId),
      classifyInboundIntent: async ({ input }) => {
        classifyCalls++;
        observedActors.push(input.actor);
        observedInputs.push(input);
        return { kind: 'classified', text: input.text, ...(editing ? { requestRelation: { value: 'revise' } } : {}), duel: {value:duelAction, probability:1, confidence:1} };
      },
      sharedArtwork: async (group, requester, message, turn) => {
        assert.equal(turn.relation, 'revise');
        if (turn.quote) {
          assert.equal(turn.quote, 'selected');
          return;
        }
        sharedLookups.push({ group, requester, message });
        return { kind: 'image', type: 'image/png', path: 'group-reference.png' };
      },
      resolveInboundRoute: (facts) => routeKind === 'direct_art_group' && !facts.mentionedOther
        ? { kind: 'direct_art_group', ownerAccount: facts.mentionedAccount ?? 'secondary', task: 'sticker', stickerKind: 'animated', relation: 'new', verbatimFallbackAllowed: true }
        : { kind: 'chat' },
    },
    amadeusTurnJournal: () => ({
      artOrders: (group, human) => group === 'lab' && human === 'newcomer@lid'
        ? { scope: 'second-member', recent: () => [] }
        : group === 'lab' && human === 'human@lid' ? { recent: () => recentOrdersStub } : undefined,
    }),
    getSenderIdentity: msg=>msg.sender, getSelfIdentity: msg=>msg.self,
    requireWhatsAppInboundAdmission: msg=>msg.admission,
    resolveWhatsAppInboundPolicy: ({accountId})=>({account:{accountId},resolveConversationGroupPolicy:()=>({})}),
    resolveWhatsAppAccount: ({accountId})=>({authDir:accountId}),readWebSelfId:id=>({jid:id}),
    identitiesOverlap:(a,b)=>Boolean((a?.jid && a.jid===b?.jid) || (a?.lid && a.lid===b?.lid) || (a?.jid && a.jid===b?.lid)),
    getMentionIdentities:msg=>msg.mentions, getReplyContext:msg=>msg.quote,
    amadeusGroupVoicePaired:()=>false, noteGroupMember(){}, buildMentionConfig:()=>({}),
    stripMentionsForCommand:s=>s, parseActivationCommand:()=>({}),isOwnerSender:()=>false,
    debugMention:msg=>({wasMentioned:msg.mentions.some(m=>m.jid===msg.self.jid)}),
    resolveGroupActivationFor:({accountId})=>accountId==='secondary'?'always':'mention',
    implicitMentionKindWhen:(_,yes)=>yes?['quoted_bot']:[],
    resolveInboundMentionDecision:({facts,policy})=>({shouldSkip:policy.requireMention&&!facts.wasMentioned&&!facts.implicitMentionKinds.length}),
    shouldWarnForGroupDrop:()=>false,skipGroupMessageAndStoreHistory:()=>({shouldProcess:false}),
  });
  let seq = 0;
  async function admitted(mentions = [], sender = 'human', body = '做一张会动的贴纸', media = undefined, extra = {}) {
    const enabled = [];
    const eventId = extra.eventId ?? ('intent-msg-' + (++seq));
    for (const accountId of accounts) {
      const msg = {
        admission: { accountId, conversation: { id: 'lab' } },
        platform: { senderJid: sender },
        sender: typeof sender === 'string' ? { jid: sender, lid: sender === 'human' ? 'human@lid' : undefined } : sender,
        self: { jid: accountId },
        event: { id: eventId, timestamp: extra.timestamp ?? seq * 100 },
        mentions: mentions.map(jid => ({ jid })),
        payload: { body, ...(media ? { media } : {}) },
        ...(extra.quote ? { quote: extra.quote } : {}),
      };
      if ((await gate({ cfg, msg, replyLogger: { debug() {} } })).shouldProcess) enabled.push(accountId);
      if (msg.payload.media?.path === 'group-reference.png') {
        assert.equal(msg.payload.mediaList[0], msg.payload.media);
        attached.push(accountId);
      }
    }
    return enabled;
  }
  const plain = v => JSON.parse(JSON.stringify(v));
  observedActors.length = 0;
  assert.deepEqual(await admitted([]), ['secondary']);
  assert.deepEqual(observedActors, ['main', 'main']);
  assert.deepEqual(plain(observedInputs.at(-1).recentOrders), recentOrdersStub);
  assert.equal(observedInputs.at(-1).recentMessages, undefined);
  observedActors.length = 0;
  assert.deepEqual(await admitted(['mayuri']), ['mayuri']);
  assert.deepEqual(observedActors, ['mayuri', 'mayuri']);
  assert.deepEqual(plain(observedInputs.at(-1).mentionedTargets), [{ kind: 'mayuri', actor: 'mayuri' }]);
  assert.equal(observedInputs.at(-1).recentMessages.length, 1);
  observedActors.length = 0;
  assert.deepEqual(await admitted(['okabe']), ['okabe']);
  assert.deepEqual(observedActors, ['okabe', 'okabe', 'okabe']);
  assert.deepEqual(plain(observedInputs.at(-1).mentionedTargets), [{ kind: 'okabe', actor: 'okabe' }]);
  assert.deepEqual(await admitted(['13800138000@s.whatsapp.net', saul.lid]), ['secondary']);
  assert.equal(observedInputs.at(-1).mentionedOther, true);
  assert.deepEqual(plain(observedInputs.at(-1).mentionedTargets), [
    { kind: 'human' },
    { kind: 'external_ai', label: '古德曼' },
  ]);
  assert.equal(JSON.stringify(observedInputs.at(-1)).includes('13800138000'), false);
  mode = 'shadow';
  assert.deepEqual(await admitted(['mayuri']), ['secondary', 'mayuri']);
  mode = 'active';
  routeKind = 'chat';
  assert.deepEqual(await admitted(['mayuri'], 'human', '今天天气真好'), ['secondary', 'mayuri']);
  routeKind = 'direct_art_group';
  const beforeBotCalls = classifyCalls;
  assert.deepEqual(await admitted(['mayuri'], 'okabe', '做一张会动的贴纸', undefined, { eventId: 'bot-okabe-1' }), ['secondary', 'mayuri']);
  assert.equal(classifyCalls, beforeBotCalls);
  assert.equal(contextBuffer.get('group:lab').filter(item => item.id === 'bot-okabe-1').length, 1);
  assert.equal(contextBuffer.get('group:lab').find(item => item.id === 'bot-okabe-1').speakerKind, 'okabe');
  assert.deepEqual(await admitted([], saul.lid, '法律上没问题', undefined, { eventId: 'ext-saul-1', timestamp: 800 }), ['secondary']);
  assert.equal(classifyCalls, beforeBotCalls);
  assert.deepEqual(
    plain(contextBuffer.get('group:lab').find(item => item.id === 'ext-saul-1')),
    { id: 'ext-saul-1', speakerKind: 'external_ai', speakerLabel: '古德曼', text: '法律上没问题', timestampMs: 800 },
  );
  await admitted([], 'human', '就按这句改一下', undefined, {
    eventId: 'quoted-turn',
    quote: { id: 'ext-saul-1', sender: { jid: saul.lid }, body: '法律上没问题' },
  });
  assert.deepEqual(plain(observedInputs.at(-1).quotedMessage), {
    id: 'ext-saul-1',
    speakerKind: 'external_ai',
    speakerLabel: '古德曼',
    text: '法律上没问题',
  });
  assert.equal(observedInputs.at(-1).recentMessages.some(item => item.id === 'quoted-turn'), false);
  const beforeAudioCalls = classifyCalls;
  assert.deepEqual(await admitted([], 'human', '<media:audio>', { kind: 'audio', type: 'audio/ogg' }), ['secondary']);
  assert.equal(classifyCalls, beforeAudioCalls);
  routeKind = 'chat';
  playing = true;
  assert.deepEqual(await admitted([], 'human', '普通闲聊'), ['secondary']);
  duelAction = 'continue';
  assert.deepEqual(await admitted([], 'human', '换人接招'), ['okabe']);
  accounts.reverse();
  duelAction = 'stop';
  assert.deepEqual(await admitted([], 'human', '结束对战'), ['okabe']);
  assert.equal(playing, false);
  duelAction = 'none';
  assert.deepEqual(await admitted([], 'human', '普通闲聊'), ['secondary']);
  editing = true;
  const newcomer = { jid: 'newcomer', lid: 'newcomer@lid' };
  const edit = '把上一张的帽子换成蓝色';
  for (const actor of accounts) {
    await admitted([actor], newcomer, edit);
    assert.deepEqual(attached.splice(0), [actor]);
    assert.deepEqual(sharedLookups.splice(0), [{ group: 'lab', requester: 'second-member', message: edit }]);
    assert.equal(observedInputs.at(-1).recentOrders, undefined);
  }
  routeKind = 'direct_art_group';
  assert.deepEqual(await admitted([], newcomer, edit), ['secondary']);
  assert.deepEqual(attached.splice(0), ['secondary']);
  assert.equal(sharedLookups.splice(0).length, 1);
  await admitted([], newcomer, edit, { kind: 'image', path: 'original.png' });
  await admitted([], newcomer, edit, undefined, { quote: { id: 'selected', sender: { jid: 'human' } } });
  assert.deepEqual(sharedLookups, []);
  assert.deepEqual(attached, []);
  console.log('WHATSAPP_INTENT_GROUP_ROUTING=passed');
}
{
  const dmSource = ['amadeusExtractDmQuotedMessage', 'processMessage']
    .map(name => { const node = functionNode(name, transformed); return transformed.slice(node.start, node.end); })
    .join('\n');
  const dmBuffers = new Map();
  const dmInputs = [];
  const runDm = vm.runInNewContext(dmSource + '\nprocessMessage', {
    __amadeusDeliveryBoundaryV2_20260930: {
      recordIntentContextMessage: (key, msg) => {
        const list = dmBuffers.get(key) ?? [];
        if (msg.id && list.some(item => item.id === msg.id)) return;
        list.push(msg);
        dmBuffers.set(key, list);
      },
      recentIntentContextMessages: (key, excludeId) => (dmBuffers.get(key) ?? []).filter(item => !excludeId || item.id !== excludeId),
      classifyInboundIntent: async ({ input }) => {
        dmInputs.push(input);
        return { kind: 'classified' };
      },
    },
    amadeusTurnJournal: () => ({
      isHandoff: () => false,
      begin: () => ({ finish() {} }),
    }),
    requireWhatsAppInboundAdmission: msg => msg.admission,
    resolveWhatsAppAccount: ({ accountId }) => ({ authDir: accountId }),
    readWebSelfId: id => ({ jid: id + '@lid' }),
    identitiesOverlap: (a, b) => Boolean(a?.jid && a.jid === b?.jid),
    processNativeWhatsAppMessage: async () => true,
  });
  const dmParams = (accountId, id, body, quote) => ({
    route: { accountId, sessionKey: `agent:${accountId === 'secondary' ? 'main' : accountId}:whatsapp:${accountId}:direct:+8613800000000` },
    cfg: {},
    msg: {
      admission: { ingress: { admission: 'dispatch' }, conversation: { id: '+8613800000000' } },
      event: { id, timestamp: 1000 },
      platform: { chatJid: '8613800000000@s.whatsapp.net', fromMe: false },
      payload: { body },
      ...(quote ? { quote } : {}),
    },
  });
  await runDm(dmParams('secondary', 'dm-1', '先帮我画一只猫'));
  await runDm(dmParams('okabe', 'dm-2', '冈伦晚上好'));
  await runDm(dmParams('secondary', 'dm-3', '再来一张类似风格', { id: 'bot-reply', sender: { jid: 'secondary@lid' }, body: '已经画好橘猫啦' }));
  assert.equal(dmInputs[0].recentMessages, undefined);
  assert.equal(dmInputs[1].recentMessages, undefined);
  assert.deepEqual(dmInputs[2].recentMessages.map(m => [m.id, m.speakerKind, m.text]), [['dm-1', 'human', '先帮我画一只猫']]);
  assert.deepEqual(JSON.parse(JSON.stringify(dmInputs[2].quotedMessage)), { id: 'bot-reply', speakerKind: 'main', text: '已经画好橘猫啦' });
  assert.deepEqual(dmBuffers.get('dm:secondary:+8613800000000').map(m => m.id), ['dm-1', 'dm-3']);
  assert.deepEqual(dmBuffers.get('dm:okabe:+8613800000000').map(m => m.id), ['dm-2']);
  console.log('WHATSAPP_INTENT_DM_ISOLATION=passed');
}
{
  const source = ['amadeusInboundStream','downloadInboundMedia'].map(name => {
    const n = functionNode(name,transformed);
    return transformed.slice(n.start,n.end);
  }).join('\n');
  const directPath = '/v/test';
  for (const scenario of ['success','network','persistent','http','image','no-path','invalid-path','save']) {
    const msg = { key: { id: 'fixture' } };
    const stickerMessage = {directPath:scenario==='no-path'?null:scenario==='invalid-path'?'//other':directPath};
    const media = scenario === 'image' ? {imageMessage:{}} : {stickerMessage};
    let downloads = 0, saves = 0;
    const download = vm.runInNewContext(source+'\ndownloadInboundMedia', {
      resolveInboundMediaMimetype:()=> 'image/webp',console:{warn(){}},setTimeout:cb=>cb(),
      async downloadMediaMessage(original, mode, opts, ctx) {
        assert.equal(original,msg);
        assert.equal(mode,'stream');
        assert.equal(ctx.logger,'fixture');
        downloads++;
        assert.equal(opts.host,downloads===1 ? undefined : 'mmg.whatsapp.net');
        if (scenario==='http') throw Error('403');
        if (scenario==='persistent'||(downloads===1 && !['success','save'].includes(scenario))) throw TypeError('fetch failed');
        return 'body';
      },
      async saveMediaStream(data,mime,scope,limit) {
        saves++;
        assert.equal(limit,500000);
        assert.equal(data,'body');
        if(scenario==='save') throw Error('oversize');
        return {path:'fixture.webp'};
      },
    });
    const call = download(msg,{logger:'fixture'},500000,media);
    if (['success','network'].includes(scenario)) assert.equal((await call).saved.path,'fixture.webp');
    else await assert.rejects(call,/fetch failed|403|oversize/);
    assert.equal(downloads,['network','persistent'].includes(scenario)?2:1);
    assert.equal(saves,['network','success','save'].includes(scenario)?1:0);
  }
  console.log('WHATSAPP_STICKER_RECOVERY=passed');
}
const completionNode=functionNode('wakeMediaGenerationTaskCompletion');
const acceptedNode=functionNode('notifyMediaGenerationAsyncTaskStarted');
assert.ok(completionNode&&acceptedNode,'pinned lifecycle functions must remain uniquely anchored');
const accepted=[];const claimed=[];const failures=[];let nativeAnnouncements=0;let callbackText;
const boundary={version:2,
 acceptImageGeneration:async input=>{accepted.push(input);},
 completeImageGeneration:async input=>{claimed.push(input);},
 failImageGeneration:async input=>{failures.push(input);},
};
const completionScope={
 globalThis:{__amadeusDeliveryBoundaryV2_20260930:boundary},
 mediaUrlsFromGeneratedAttachments:attachments=>attachments.map(attachment=>attachment.url).filter(Boolean),
 formatAgentInternalEventsForPrompt:events=>JSON.stringify(events),
 buildMediaGenerationReplyInstruction:()=> 'process the completion update',
 deliverSubagentAnnouncement:async()=>{nativeAnnouncements++;return {delivered:true};},
 'log$7':{warn(){},error(){}}
};
const completionHandler=vm.runInNewContext(`${corePatched.slice(completionNode.start,completionNode.end)}; wakeMediaGenerationTaskCompletion`,completionScope);
const trustedAttachment={type:'image',path:'/tmp/openclaw-generated/image.png',mimeType:'image/png'};
const handle={taskId:'00000000-0000-4000-8000-000000000001',runId:'run-1',requesterSessionKey:'owner-session',requesterAgentId:'main',taskLabel:'a bounded image request',requesterOrigin:{channel:'whatsapp',accountId:'secondary',to:'owner-chat',threadId:9}};
const startedHandler=vm.runInNewContext(`${corePatched.slice(acceptedNode.start,acceptedNode.end)}; notifyMediaGenerationAsyncTaskStarted`,completionScope);
await startedHandler({toolName:'image_generate',handle,receiptText:'纸飞机交给真由理。',receiptEmoji:'🛩️',message:'OpenClaw internal started receipt',callback:async message=>{callbackText=message;},onFailure(){}});
assert.equal(accepted[0].receiptText,'纸飞机交给真由理。');assert.equal(accepted[0].receiptEmoji,'🛩️');
assert.equal(accepted.length,1);assert.equal(accepted[0].taskId,handle.taskId);assert.equal(accepted[0].requestContext,handle.taskLabel);
assert.equal(callbackText,'OpenClaw internal started receipt','the integration does not parse or reuse started prose');
const failedNotification=vm.runInNewContext(`${corePatched.slice(acceptedNode.start,acceptedNode.end)}; notifyMediaGenerationAsyncTaskStarted`,{globalThis:{__amadeusDeliveryBoundaryV2_20260930:{version:2,acceptImageGeneration:async()=>{throw new Error('notice failure');}}}});
await assert.doesNotReject(failedNotification({toolName:'image_generate',handle,message:'started',callback:async()=>{},onFailure(){}}),'accepted notification errors cannot cancel admission');
const completionResult=await completionHandler({eventSource:'image_generation',status:'ok',toolName:'image_generate',attachments:[trustedAttachment],mediaUrls:[],handle});
assert.equal(completionResult.status,'delivered');assert.equal(claimed.length,1);assert.equal(claimed[0].attachments[0],trustedAttachment);
assert.equal(claimed[0].sessionKey,'owner-session');assert.equal(claimed[0].requesterAgentId,'main');assert.equal(claimed[0].requestContext,'a bounded image request');assert.equal(claimed[0].threadId,9);
assert.equal(nativeAnnouncements,1,'native task completion continues after typed success settlement');
const failureResult=await completionHandler({eventSource:'image_generation',status:'error',toolName:'image_generate',result:'raw provider payload must not be forwarded',handle:{...handle,taskId:'00000000-0000-4000-8000-000000000002'}});
assert.equal(failureResult.status,'delivered');assert.equal(failures.length,1);assert.equal(failures[0].taskId,'00000000-0000-4000-8000-000000000002');
assert.equal('result' in failures[0],false,'raw failure payload is not forwarded');assert.equal(nativeAnnouncements,1,'failure settlement does not emit a second native completion');
const safetyFailureResult=await completionHandler({eventSource:'image_generation',status:'error',toolName:'image_generate',result:{status:400,error:{message:'content policy violation'}},handle:{...handle,taskId:'00000000-0000-4000-8000-000000000003'}});
assert.equal(safetyFailureResult.status,'delivered');assert.equal(failures.at(-1).failureReason,'safety_refusal');
// A true admission failure occurs before OpenClaw invokes the accepted observer.
const originalAst=acornParse(coreOriginal);const runnerNode=originalAst.body.find(node=>node.type==='FunctionDeclaration'&&node.id?.name==='runMediaGenerationTask');
assert.ok(runnerNode,'pinned detached task admission boundary must remain anchored');let preAdmissionAck=0;
const runnerBody=coreOriginal.slice(runnerNode.body.start,runnerNode.body.end);
assert.ok(runnerBody.indexOf('scheduleMediaGenerationTaskCompletion')<runnerBody.indexOf('notifyMediaGenerationAsyncTaskStarted'),'accepted signal must follow detached scheduling');
const runnerScope={};const runTask=vm.runInNewContext(`${coreOriginal.slice(runnerNode.start,runnerNode.end)}; runMediaGenerationTask`,runnerScope);
await assert.rejects(runTask({generationLabel:'image',lifecycle:{createTaskRun(){throw new Error('admission rejected');}},sessionKey:'owner-session',requesterAgentId:'main',prompt:'image',scheduleBackgroundWork(){},onAsyncTaskStarted(){preAdmissionAck++;}}),/admission rejected/u);
assert.equal(preAdmissionAck,0,'pre-admission failure cannot produce an accepted acknowledgement');
const withLifecycle = patchWhatsAppIngressQueueSource(patchWhatsAppSource(patchWhatsAppMonitorSource(transformed)));
assert.equal(acornParse(withLifecycle).type, 'Program');

{
  const batched = patchWhatsAppNativeBatchingSource(withLifecycle);
  const source = patchHabitatContext(PIN.module, batched);
  const previous = patchWhatsAppConversationBatchingSource(withLifecycle);
  assert.equal(patchWhatsAppNativeBatchingSource(previous), batched);
  assert.equal(patchWhatsAppNativeBatchingSource(source), source);
  assert.throws(() => patchWhatsAppNativeBatchingSource(source.replace('amadeus-whatsapp-single-text-v2', 'amadeus-whatsapp-single-text-v1')), /v1 single text patch mismatch/u);
  assert.equal(patchHabitatContext(PIN.module, source), source);
  const previousGroup = source.replace(/^.*senderJid: params.msg.platform.senderJid \},.*\n/mu, '');
  assert.notEqual(previousGroup, source);
  assert.equal(patchHabitatContext(PIN.module, previousGroup), source);
  assert.throws(() => patchHabitatContext(PIN.module, source.replace('senderJid: params.msg.platform.senderJid },', 'senderJid: params.sender.id },')), /anchor changed/u);
  const withDmIsolation = previousGroup.replace(/^.*(?:groupJid: params.msg.admission|selfMention: true).*\n/gmu, '');
  assert.notEqual(withDmIsolation, source);
  assert.equal(patchHabitatContext(PIN.module, withDmIsolation), source);
  const plainTextOnly = withDmIsolation.replace(/^.*singleText: params.msg.amadeusSingleText.*\n/mu, '');
  assert.notEqual(plainTextOnly, source);
  assert.equal(patchHabitatContext(PIN.module, plainTextOnly), source);
  assert.throws(() => patchWhatsAppNativeBatchingSource(previous.replace('trackKey(key, senderKey);', 'trackKey(key);')), /single text timer anchor count=0/u);
  assert.throws(() => patchWhatsAppNativeBatchingSource(previous.replace('const messageDebouncer =', 'const other =')), /default text account anchor count=0/u);
  const native = await import(require.resolve('openclaw/plugin-sdk/channel-inbound-debounce'));
  const { shouldDebounceTextInbound } = await import(require.resolve('openclaw/plugin-sdk/channel-inbound'));
  const { fanInChannelIngressLifecycles } = await import(require.resolve('openclaw/plugin-sdk/channel-ingress-runtime'));
  const listener = source.slice(source.indexOf('const messageDebouncer = createWhatsAppInboundMessageDebouncer('),
    source.indexOf('const shouldSkipStaleAppend ='));
  const policy = source.slice(source.indexOf('const shouldDebounce = (msg) => amadeusIsAlbumChild(msg)'), source.indexOf('let connection;'));
  const admission = functionNode('requireWhatsAppInboundAdmission', source);
  const functions = source.slice(source.indexOf('const ingressLifecycleKey = Symbol('),
    source.indexOf('//#region extensions/whatsapp/src/inbound/media.ts'));
  const roundFunctions = source.slice(source.indexOf('function createGroupRounds(dispatch)'),
    source.indexOf('function createWebOnMessageHandler(params)'));
  const activation = functionNode('resolveGroupActivationFor', source);
  const writes = [];
  const resolveActivation = vm.runInNewContext(`${source.slice(activation.start, activation.end)}; resolveGroupActivationFor`, {
    resolveStorePath: () => 'fixture', resolveWhatsAppLegacyGroupSessionKey: () => 'legacy',
    getSessionEntry: ({ sessionKey }) => sessionKey === 'legacy' ? { groupActivation: 'mention' } : {},
    patchSessionEntry: entry => writes.push(entry), DEFAULT_ACCOUNT_ID: 'default', normalizeAccountId: id => id,
    normalizeGroupActivation: mode => mode, resolveWhatsAppInboundPolicy: () => ({ resolveConversationRequireMention: () => false }),
  });
  const scoped = { cfg: {}, accountId: 'primary', agentId: 'bound', sessionKey: 'scoped', conversationId: 'room@g.us' };
  assert.equal(await resolveActivation({ ...scoped, readOnly: true }), 'mention');
  assert.deepEqual(writes, [], 'activation preview keeps legacy session metadata read-only');
  assert.equal(await resolveActivation(scoped), 'mention');
  assert.equal(writes.length, 1);
  assert.equal(writes[0].sessionKey, 'scoped');
  assert.equal(writes[0].update({}).groupActivation, 'mention');

  mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  mock.method(performance, 'now', () => Date.now());
  try {
    const tick = async ms => {
      mock.timers.tick(ms);
      await new Promise(resolve => setImmediate(resolve));
    };
    const incomplete = new Set(['帮我查一下']);
    const delivered = [], read = [], errors = [], decisions = new Map();
    const isolation = Symbol.for('amadeus.whatsapp.single-text');
    const resolveAgentRoute = mock.fn(() => ({ accountId: 'primary', agentId: 'base', sessionKey: 'base' }));
    const resolveWhatsAppGroupSessionRoute = mock.fn(route => ({ ...route, sessionKey: 'scoped' }));
    const resolveConfiguredBindingRoute = mock.fn(({ route }) => ({ route: { ...route, agentId: 'bound', sessionKey: 'bound-group' } }));
    const resolveGroupActivationFor = mock.fn(({ cfg }) => cfg.activation ? cfg.activation() : 'always');
    const create = vm.runInNewContext(`
      ${source.slice(admission.start, admission.end)}
      ${functions}
      ${roundFunctions}
      (options) => {
        const cfg = options.cfg;
        ${policy}
        options.shouldDebounce ??= shouldDebounce;
        ${listener}
        return messageDebouncer;
      }
    `, {
      Date, __amadeusDeliveryBoundaryV2_20260930: { groupRoundsEnabled: id => id === 'room@g.us',
        standaloneQuestion: async text => !incomplete.has(text),
      },
      hasControlCommand: () => false, isControlCommandMessage: () => false, amadeusGroupBot: () => false,
      ...native, fanInChannelIngressLifecycles, shouldDebounceTextInbound, setTimeout, clearTimeout, performance, getPrimaryIdentityId: sender => sender?.jid ?? sender?.lid,
      resolveAgentRoute, resolveWhatsAppGroupSessionRoute, resolveConfiguredBindingRoute, resolveGroupActivationFor,
      maybeMarkInboundAsRead: id => read.push(id), publishPendingWorkState() {},
      inboundLogger: { error: ({ error }) => errors.push(error) }, inboundConsoleLog: { error() {} },
    });
    const queue = (windowMs = 900, overrides = {}) => create({
      cfg: { channels: { whatsapp: { defaultAccount: 'primary' } }, messages: { inbound: { debounceMs: windowMs } } },
      onMessage: msg => {
        delivered.push(msg.payload.body);
        if (msg.amadeusSingleText) decisions.set(msg.payload.body, msg.amadeusSingleText[isolation]);
      },
      ...overrides,
    });
    const text = (body, payload = {}, fields = {}) => ({
      admission: { accountId: 'primary', conversation: { kind: 'direct', id: 'chat' } },
      platform: { fromMe: false }, event: { id: body }, readReceipt: body,
      payload: { body, amadeusPlainText: true, amadeusHabitatForwarded: false, ...payload },
      ...fields,
    });

    const jid = '1000001@s.whatsapp.net', lid = '1000002@lid';
    const alice = '2000001@s.whatsapp.net', bob = '2000002@lid';
    const groupText = (body, senderJid = alice, mentions = [jid]) => text(body, { commandBody: body }, {
      admission: { accountId: 'primary', sender: { id: senderJid }, conversation: { kind: 'group', id: 'room@g.us' } },
      group: { mentions: { jids: mentions } },
      platform: { fromMe: false, senderJid, self: { jid, lid } },
    });
    for (const fault of ['prepare', 'bind', 'close']) {
      const calls = [];
      const busy = Promise.withResolvers();
      const check = step => { if (step === fault) throw Error(step); };
      const enqueue = vm.runInNewContext(`${roundFunctions}\ncreateGroupRounds`, {
        setTimeout, clearTimeout, Date, __amadeusDeliveryBoundaryV2_20260930: {
          prepareGroupRoster() {
            check('prepare');
            return {
              bind(id) { calls.push('bind:' + id); check('bind'); },
              close() { calls.push('close'); check('close'); },
            };
          },
        },
      })(items => {
        calls.push(items.map(({ msg }) => msg.event.id).join('+'));
        if (calls.length === 1) return busy.promise;
        return 'sent';
      });
      const send = n => enqueue('room', {
        route: { accountId: 'primary' }, msg: { ...groupText(String(n)), receiveOrder: n },
      }, 1);
      const prior = assert.rejects(send(1), /previous_failed/u);
      await tick(1);
      const next = Promise.all([send(3), send(2)]);
      busy.reject(Error('previous_failed'));
      await prior;
      assert.deepEqual(await next, ['sent', 'sent']);
      const last = send(4);
      await tick(1);
      assert.equal(await last, 'sent');
      assert.deepEqual(calls, fault === 'prepare' ? ['1', '2+3', '4'] : ['1', 'bind:3', '2+3', 'close', '4']);
    }
    {
      const turns = [];
      const prepared = [];
      const busy = Promise.withResolvers();
      const roundQueue = queue(900, {
        onMessage: msg => processAdmitted(msg, async ({ msg }) => {
          turns.push(msg);
          if (turns.length === 1) await busy.promise;
          if (turns.length === 2) assert.deepEqual(prepared, ['room:room@g.us', 'later?']);
        }),
      });
      const processAdmitted = vm.runInNewContext(`
        ${source.slice(admission.start, admission.end)}
        ${functions}
        ${roundFunctions}
        (msg, process) => {
          const params = {};
          globalThis.processMessage = process;
          ${source.slice(source.indexOf('const processForRoute = async'), source.indexOf('return async (normalizedMsg) =>'))}
          return processForRoute({}, msg, { sessionKey: 'room', accountId: 'primary' }, 'room');
        }
      `, {
        fanInChannelIngressLifecycles, setTimeout, clearTimeout, Date,
        __amadeusDeliveryBoundaryV2_20260930: {
          prepareGroupRoster(route, group) {
            prepared.push(route.sessionKey + ':' + group);
            return { bind: id => prepared.push(id), close: () => prepared.push('closed') };
          },
        },
        getSelfIdentity: () => ({}), resolveWhatsAppInboundPolicy: () => ({ account: {} }),
        resolveChannelContextVisibilityMode: () => 'filtered',
        resolveVisibleWhatsAppReplyContext: () => ({ body: 'visible' }),
        runAmadeusWhatsAppVoiceScopedIngress: ({ run }) => run(),
      });
      const chat = (body, sender, media) => {
        const msg = groupText(body, sender, []);
        msg.admission.ingress = { admission: 'dispatch' };
        if (media) {
          msg.payload.media = media;
          msg.payload.channelStructuredContext = [{ type: 'media', payload: { kind: media.kind } }];
        }
        msg.platform.senderName = sender === alice ? 'Alice' : 'Bob';
        return msg;
      };
      const photo = n => chat('photo' + n, alice, { kind: 'image', path: String(n) });
      for (let n = 1; n <= 4; n++) {
        await roundQueue.enqueue(photo(n));
        await tick(1);
        await tick(500);
      }
      await tick(2499);
      assert.equal(turns.length, 0);
      await tick(1);
      assert.equal(turns.length, 1);
      assert.equal(turns[0].payload.channelStructuredContext.length, 4);
      assert.deepEqual(prepared, [], 'an idle queue does not prepare a second copy');
      assert.deepEqual(Array.from(turns[0].payload.mediaList, item => item.path), ['1', '2', '3', '4']);
      const first = chat('hi', alice);
      first.group.mentions.jids = [jid, bob];
      first.groupMention = { wasMentioned: true };
      await roundQueue.enqueue(first);
      await roundQueue.enqueue({ ...chat('😂', bob), quote: { body: 'private' } });
      await roundQueue.enqueue(photo(5));
      await roundQueue.enqueue(chat('later?', bob));
      await tick(1);
      assert.equal(turns.length, 1);
      assert.deepEqual(prepared, ['room:room@g.us'], 'one roster for the whole next batch while the previous send is pending');
      busy.resolve();
      await tick(0);
      assert.equal(turns.length, 2);
      assert.deepEqual(prepared, ['room:room@g.us', 'later?', 'closed']);
      assert.equal(turns[1].platform.senderJid, undefined);
      assert.equal(turns[1].amadeusMixedRound, true);
      assert.deepEqual(Array.from(turns[1].group.mentions.jids), [jid, bob]);
      assert.equal(turns[1].groupMention.wasMentioned, true);
      const lines = turns[1].payload.body.split('\n').map(line => JSON.parse(line));
      assert.deepEqual(lines.map(line => [line.name, line.text]), [
        ['Alice', 'hi'], ['Bob', '😂'], ['Alice', 'photo5'], ['Bob', 'later?'],
      ]);
      assert.deepEqual(lines[2].images, [1]);
      assert.equal(lines[1].quote.text, 'visible');
      assert.equal(turns[1].quote, undefined);
      assert.equal(read.splice(0).length, 8);
      assert.equal(roundQueue.hasPendingWork(), false);
      await roundQueue.enqueue(chat('🙂', alice));
      await tick(1);
      await tick(900);
      assert.equal(turns[2].payload.body, '🙂');
      assert.equal(turns[2].amadeusRound, true);
      assert.deepEqual(prepared, ['room:room@g.us', 'later?', 'closed']);
      assert.deepEqual(read.splice(0), ['🙂']);

      // A captionless native sticker is its own contribution even after someone else's text.
      const sticker = chat('', bob, { kind: 'sticker', type: 'image/webp', path: 'sticker.webp' });
      sticker.event.id = sticker.readReceipt = 'sticker';
      await roundQueue.enqueue(chat('Ready?', alice));
      await tick(1);
      await tick(250);
      await roundQueue.enqueue(sticker);
      await tick(1);
      await tick(3000);
      assert.equal(turns.length, 4);
      const mixed = turns[3];
      const rows = mixed.payload.body.split('\n').map(line => JSON.parse(line));
      assert.deepEqual(rows[0], { speaker: 1, name: 'Alice', text: 'Ready?' });
      assert.deepEqual(rows[1], { speaker: 2, name: 'Bob', text: '', images: [1], action: '发了贴纸（附件 1）' });
      assert.deepEqual(structuredClone(mixed.payload.channelStructuredContext[0].payload), {
        kind: 'sticker', speaker: 2, name: 'Bob', images: rows[1].images,
      });
      assert.equal(mixed.payload.mediaList[0].path, 'sticker.webp');
      assert.equal(mixed.platform.senderJid, undefined);
      assert.equal(mixed.amadeusMixedRound, true);
      assert.deepEqual(read.splice(0), ['Ready?', 'sticker']);
      assert.equal(roundQueue.hasPendingWork(), false);

      const { merge, prompt } = vm.runInNewContext(`${functions}\n${roundFunctions}
        ({ merge: (messages, visible) => mergeGroupRound(messages, visible, amadeusPayloadMediaList),
           prompt: amadeusGroupRoundPrompt })`);
      assert.match(prompt(mixed, 'base'), /^base\n[\s\S]*换人[\s\S]*称呼/u);
      assert.doesNotMatch(prompt(mixed, 'base'), /Alice|Bob|Ready\?/u);
      assert.doesNotMatch(prompt(turns[0], ''), /换人/u);
      assert.equal(prompt(sticker, 'base'), 'base');
      assert.equal(merge([sticker]), sticker);

      // A text reply may carry a downloaded copy of the quoted sticker. Only
      // native media belongs to the person replying, even with a visible quote.
      const reply = chat('Nice!', alice);
      reply.quote = { media: { kind: 'sticker' } };
      reply.payload.media = { kind: 'sticker', path: 'quoted.webp' };
      const visible = () => ({ sender: { label: 'Carol' }, body: 'visible' });
      const quoted = merge([reply, sticker], visible);
      const [comment, play] = quoted.payload.body.split('\n').map(line => JSON.parse(line));
      assert.equal(comment.images, undefined);
      assert.equal(comment.action, undefined);
      assert.deepEqual(comment.quote, { name: 'Carol', text: 'visible', images: [1], action: '发了贴纸（附件 1）' });
      assert.deepEqual(play.images, [2]);
      assert.deepEqual(Array.from(quoted.payload.mediaList, item => item.path), ['quoted.webp', 'sticker.webp']);
      const hidden = merge([reply, sticker], () => null);
      assert.doesNotMatch(hidden.payload.body, /quote|Carol|visible/u);
      assert.deepEqual(Array.from(hidden.payload.mediaList, item => item.path), ['sticker.webp']);
      assert.deepEqual(JSON.parse(hidden.payload.body.split('\n')[1]).images, [1]);
      const album = photo(6);
      album.payload.mediaList = [album.payload.media, photo(7).payload.media];
      album.platform.senderName = 'Bob';
      const alternating = merge([sticker, album, { ...sticker, quote: reply.quote }], visible);
      const contributions = alternating.payload.body.split('\n').map(line => JSON.parse(line));
      assert.deepEqual(contributions.map(row => [row.speaker, row.images]), [[1, [1]], [2, [2, 3]], [1, [4]]]);
      assert.equal(contributions[2].quote.images, undefined);
      assert.deepEqual(Array.from(alternating.payload.channelStructuredContext, entry => [entry.payload.speaker, [...entry.payload.images]]),
        [[1, [1]], [2, [2, 3]], [1, [4]]]);
      assert.equal(sticker.payload.channelStructuredContext[0].payload.speaker, undefined);
      const missing = chat('[whatsapp attachment unavailable]', alice, { kind: 'image' });
      const partial = merge([missing, sticker]);
      const [failed, loaded] = partial.payload.body.split('\n').map(line => JSON.parse(line));
      assert.equal(failed.images, undefined);
      assert.match(failed.action, /无法加载/u);
      assert.deepEqual(loaded.images, [1]);
      assert.equal(partial.payload.media.path, 'sticker.webp');
      assert.equal(partial.payload.channelStructuredContext[1].payload.name, 'Bob');
      console.log('WHATSAPP_GROUP_MEDIA_ATTRIBUTION=passed');
      console.log('WHATSAPP_GROUP_ROUNDS=passed');
    }
    const group = queue();
    const stats = '@1000001 昨天战绩', party = '@1000001 今晚几点开黑？';
    const online = '@1000001 我的Steam好友谁在线？', ping = '@1000001 在吗';
    const marked = [];
    let lastTargets;
    const recordMention = msg => {
      lastTargets = msg.group?.mentions?.jids;
      marked.push([msg.payload.body, msg.amadeusSelfMention]);
    };
    const config = activation => ({
      channels: { whatsapp: { defaultAccount: 'primary' } },
      messages: { inbound: { debounceMs: 900 } },
      activation,
    });
    let current = config(() => 'always');
    const gated = queue(900, { loadConfig: () => current, onMessage: recordMention });
    const correction = '只看我的';
    await gated.enqueue(groupText(stats));
    await tick(399);
    assert.equal(resolveAgentRoute.mock.callCount(), 0);
    current = config(() => 'mention');
    await tick(1);
    await tick(150);
    await gated.enqueue(groupText(correction, alice, []));
    await tick(899);
    assert.deepEqual(marked, [], 'mention-only groups keep a correction sent after 550 ms with the question');
    await tick(1);
    assert.deepEqual(marked.splice(0), [[stats + '\n' + correction, undefined]]);
    assert.deepEqual([...lastTargets], [jid]);
    assert.deepEqual(read.splice(0), [stats, correction]);
    await gated.drain();
    const routeInput = resolveAgentRoute.mock.calls[0].arguments[0];
    assert.deepEqual({ ...routeInput, peer: { ...routeInput.peer } }, {
      cfg: current, channel: 'whatsapp', accountId: 'primary', peer: { kind: 'group', id: 'room@g.us' },
    });
    assert.deepEqual({ ...resolveConfiguredBindingRoute.mock.calls[0].arguments[0] }, {
      cfg: current, channel: 'whatsapp', accountId: 'primary', conversationId: 'room@g.us',
      route: { accountId: 'primary', agentId: 'base', sessionKey: 'scoped' },
    });
    assert.deepEqual({ ...resolveGroupActivationFor.mock.calls[0].arguments[0] }, {
      cfg: current, accountId: 'primary', conversationId: 'room@g.us', agentId: 'bound', sessionKey: 'bound-group', readOnly: true,
    });

    const slow = Promise.withResolvers();
    for (const [name, lookup] of [
      ['mention', () => 'mention'],
      ['unknown', () => undefined],
      ['unavailable', () => { throw new Error('unavailable'); }],
      ['rejected', () => Promise.reject(new Error('rejected'))],
      ['pending', () => slow.promise],
    ]) {
      const normal = queue(900, { cfg: config(lookup), onMessage: recordMention });
      await normal.enqueue(groupText(stats));
      await tick(400);
      await tick(499);
      assert.deepEqual(marked, [], name);
      await tick(1);
      assert.deepEqual(marked.splice(0), [[stats, true]], name);
      assert.deepEqual(read.splice(0), [stats]);
      await normal.drain();
    }
    slow.resolve('always');
    await tick(0);
    assert.deepEqual(marked, []);

    for (const sender of [alice, bob]) {
      const pending = Promise.withResolvers();
      const delayed = queue(900, { cfg: config(() => pending.promise), onMessage: recordMention });
      await delayed.enqueue(groupText(stats));
      await tick(400);
      await tick(150);
      await delayed.enqueue(groupText(correction, sender, []));
      if (sender === bob) assert.deepEqual(marked.splice(0), [[stats, true]]);
      pending.resolve('always');
      await tick(0);
      await tick(899);
      assert.deepEqual(marked, [], 'a stale activation cannot dispatch a new or expanded batch');
      await tick(1);
      assert.deepEqual(marked.splice(0), [[sender === alice ? stats + '\n' + correction : correction, undefined]]);
      assert.deepEqual(read.splice(0), [stats, correction]);
      await delayed.drain();
    }
    console.log('WHATSAPP_GROUP_ACTIVATION_PREVIEW=passed');

    const proof = queue(900, { onMessage: recordMention });
    await proof.enqueue(groupText(stats));
    await tick(550);
    await proof.enqueue(groupText(party));
    await tick(899);
    assert.deepEqual(marked.splice(0), [[stats, true]]);
    await tick(1);
    assert.deepEqual(marked.splice(0), [[party, true]]);
    assert.deepEqual(read.splice(0), [stats, party]);

    const lead = '@1000001 帮我查一下', tail = '最近五场吃鸡战绩';
    await proof.enqueue(groupText(lead));
    await tick(550);
    await proof.enqueue(groupText(tail, alice, []));
    await tick(899);
    assert.deepEqual(marked, []);
    await tick(1);
    assert.deepEqual(marked.splice(0), [[lead + '\n' + tail, undefined]]);
    assert.deepEqual([...lastTargets], [jid], 'the merged request retains its original native mention');
    assert.deepEqual(read.splice(0), [lead, tail]);

    await proof.enqueue(groupText(lead));
    await tick(550);
    await proof.enqueue(groupText(stats));
    await tick(900);
    assert.deepEqual(marked.splice(0), [[lead + '\n' + stats, undefined]]);
    assert.deepEqual(read.splice(0), [lead, stats]);

    await proof.enqueue({ ...text(stats), amadeusSelfMention: true });
    await tick(900);
    assert.deepEqual(marked.splice(0), [[stats, undefined]]);
    assert.deepEqual(read.splice(0), [stats]);
    for (const [body, targets, expected] of [
      [lead, [jid], true],
      ['@1000001 帮我查一下？', [jid], true],
      ['@1000001 近5场', [jid], true],
      ['@1000001 近101场战绩', [jid], true],
      ['@1000001 昨天战绩和今天', [jid], true],
      ['@1000001 我Steam今天玩了', [jid], true],
      ['@1000001 我的Steam好友', [jid], true],
      ['@1000001 Steam', [jid], true],
      ['@1000001 今晚有人', [jid], true],
      ['@1000001 明天天气？', [jid], true],
      ['@1000001 昨天战绩还有', [jid], true],
      ['@1000001', [jid], undefined],
      ['昨天战绩', [jid], undefined],
      ['@2000002 昨天战绩', [jid], undefined],
      ['@1000001 @2000002 昨天战绩', [jid], undefined],
      ['@1000001 昨天战绩 @2000002', [jid], undefined],
      ['@1000001 昨天战绩', [bob], undefined],
      ['@1000001 昨天战绩', [], undefined],
    ]) {
      incomplete.add(body.slice('@1000001 '.length));
      await proof.enqueue(groupText(body, alice, targets));
      await tick(899);
      assert.deepEqual(marked, [], body);
      await tick(1);
      assert.deepEqual(marked.splice(0), [[body, expected]], body);
      assert.deepEqual(read.splice(0), [body]);
    }
    incomplete.clear();
    for (const [body, target = jid] of [
      [stats], [party], [online], [ping],
      ['@1000002 昨天战绩', lid], ['@1000002 昨天战绩', '1000002:3@lid'],
      ['@1000001 近5场战绩'], ['@1000001 我的近五场战绩'], ['@1000001 昨日战报'],
      ['@1000001 最近10场战绩？'], ['@1000001 近三局战报'], ['@1000001 今天战绩'],
      ['@1000001 今晚有人吃鸡吗'], ['@1000001 周五老时间吗'],
      ['@1000001 看下我的Steam资料'], ['@1000001 Steam今天玩了多久？'],
      ['@1000001 我Steam今天玩了多久？'], ['@1000001 我的 Steam 生涯总时长是多少？'],
      ['@1000001 steam 好友谁在线'], ['@1000001 看看我的 Steam 资料'],
    ]) {
      await proof.enqueue(groupText(body, alice, [target]));
      await tick(399);
      assert.deepEqual(marked, []);
      await tick(1);
      assert.deepEqual(marked.splice(0), [[body, true]], body);
      assert.deepEqual(read.splice(0), [body]);
      assert.equal(proof.hasPendingWork(), false);
      await tick(500);
      assert.deepEqual(marked, []);
    }
    await proof.drain();

    for (const [name, change, options, ms = 900, expected] of [
      ['text only', m => { delete m.group; }],
      ['forged', m => { m.amadeusSelfMention = true; m.group.mentions.jids = []; }],
      ['other target', m => { m.group.mentions.jids = [bob]; }],
      ['multiple', m => { m.group.mentions.jids = [jid, bob]; }],
      ['wrong namespace', m => { m.group.mentions.jids = ['1000001@lid']; }],
      ['invalid list', m => { m.group.mentions.jids = jid; }],
      ['invalid identity', m => { m.platform.self.jid = 'not-a-jid'; m.group.mentions.jids = ['not-a-jid']; }],
      ['missing self', m => { delete m.platform.self; }],
      ['missing sender', m => { delete m.platform.senderJid; }],
      ['outbound', m => { m.platform.fromMe = true; }],
      ['self sender', m => { m.platform.senderJid = '1000002:1@lid'; }],
      ['missing id', m => { delete m.event.id; }],
      ['batched', m => { m.event.isBatched = true; }],
      ['structured', m => { m.payload.channelStructuredContext = [{ type: 'contact' }]; }],
      ['changed text', m => { m.payload.commandBody = 'other'; }],
      ['quoted', m => { m.quote = {}; }],
      ['media', m => { m.payload.media = { kind: 'image' }; }],
      ['media list', m => { m.payload.mediaList = [{ kind: 'image' }]; }],
      ['forwarded', m => { m.payload.amadeusHabitatForwarded = true; }],
      ['not plain', m => { m.payload.amadeusPlainText = false; }],
      ['wrong account', m => { m.admission.accountId = 'other'; }, {}, 900, true],
      ['override', null, { debounceMs: 900 }, 900, true],
      ['custom', null, {}, 700, true],
    ]) {
      const msg = groupText(stats);
      change?.(msg);
      await queue(ms, { ...options, onMessage: recordMention }).enqueue(msg);
      await tick(ms - 1);
      assert.deepEqual(marked, [], name);
      await tick(1);
      assert.deepEqual(marked.splice(0), [[stats, expected]], name);
      assert.deepEqual(read.splice(0), [stats], name);
    }

    await group.enqueue(groupText(stats));
    await tick(399);
    await group.enqueue(groupText('part two', alice, []));
    await tick(899);
    assert.deepEqual(delivered, []);
    await tick(1);
    assert.deepEqual(delivered.splice(0), [stats + '\npart two']);
    assert.deepEqual(read.splice(0), [stats, 'part two']);

    await group.enqueue(groupText(stats));
    await tick(100);
    await group.enqueue(groupText(party, bob));
    assert.deepEqual(delivered.splice(0), [stats]);
    await tick(399);
    assert.deepEqual(delivered, []);
    await tick(1);
    assert.deepEqual(delivered.splice(0), [party]);
    assert.deepEqual(read.splice(0), [stats, party]);
    await tick(500);

    const groupStart = Date.now();
    const burstMessages = [stats, party, online, ping, '@1000001 近5场战绩', '@1000001 今晚有人吃鸡吗', '@1000001 昨日战报'];
    for (const [index, at] of [0, 560, 1300, 2100, 2900, 3700, 4400].entries()) {
      await tick(groupStart + at - Date.now());
      await group.enqueue(groupText(burstMessages[index]));
    }
    await tick(99);
    assert.deepEqual(delivered.splice(0), [stats]);
    await tick(1);
    assert.deepEqual(delivered.splice(0), [burstMessages.slice(1).join('\n')]);
    assert.deepEqual(read.splice(0), burstMessages);

    await group.enqueue(groupText(stats));
    await tick(400);
    await group.enqueue(groupText(party, bob));
    await tick(400);
    assert.deepEqual(delivered.splice(0), [stats, party]);
    await group.enqueue(groupText(online, bob));
    await tick(100);
    await group.enqueue(groupText(ping));
    assert.deepEqual(delivered.splice(0), [online]);
    await tick(400);
    assert.deepEqual(delivered.splice(0), [ping]);
    await group.drain();
    await tick(900);
    assert.deepEqual(delivered, []);
    assert.deepEqual(read.splice(0), [stats, party, online, ping]);
    assert.equal(decisions.size, 0, 'group mentions and split batches never carry DM isolation evidence');

    const gate = Promise.withResolvers();
    const ordered = queue(900, { onMessage: msg => {
      delivered.push([msg.platform.senderJid, msg.payload.body]);
      if (msg.platform.senderJid === alice) return gate.promise;
    } });
    await ordered.enqueue(groupText(stats));
    await tick(400);
    await ordered.enqueue(groupText(party, bob));
    await tick(500);
    assert.deepEqual(delivered.splice(0), [[alice, stats]]);
    gate.resolve();
    await ordered.drain();
    assert.deepEqual(delivered.splice(0), [[bob, party]]);
    assert.deepEqual(read.splice(0), [stats, party]);

    const retry = queue(900, { onMessage: msg => {
      if (msg.payload.body === stats) throw new Error('group rejection');
      delivered.push(msg.payload.body);
    } });
    await retry.enqueue(groupText(stats));
    await tick(400);
    assert.deepEqual(errors.splice(0), ['Error: group rejection']);
    await retry.enqueue(groupText(party));
    await tick(400);
    assert.deepEqual(delivered.splice(0), [party]);
    assert.deepEqual(read.splice(0), [party]);
    await retry.drain();
    console.log('WHATSAPP_GROUP_MENTION_DEBOUNCE=passed');

    let loads = 0;
    const dm = queue(900, { loadConfig: () => {
      loads++;
      return { messages: { inbound: { byChannel: { whatsapp: 900 } } } };
    } });
    const initialLoads = loads;
    const initialRoutes = resolveAgentRoute.mock.callCount();
    await dm.enqueue(text('one'));
    assert.equal(loads - initialLoads, 1);
    await tick(399);
    assert.deepEqual(delivered, []);
    await tick(1);
    assert.deepEqual(delivered.splice(0), ['one']);
    assert.equal(resolveAgentRoute.mock.callCount(), initialRoutes, 'DM bypasses group activation lookup');
    assert.deepEqual(read.splice(0), ['one']);
    assert.equal(dm.hasPendingWork(), false);
    await tick(499);
    const outcome = decision => Promise.race([decision, new Promise(resolve => setImmediate(resolve, 'pending'))]);
    assert.equal(await outcome(decisions.get('one')), 'pending');
    await tick(1);
    assert.equal(await outcome(decisions.get('one')), true);

    await dm.enqueue(text('a'));
    await tick(399);
    await dm.enqueue(text('b'));
    await tick(899);
    assert.deepEqual(delivered, []);
    await tick(1);
    assert.deepEqual(delivered.splice(0), ['a\nb']);
    assert.deepEqual(read.splice(0), ['a', 'b']);

    await dm.enqueue(text('first'));
    await tick(560);
    await dm.enqueue(text('next'));
    assert.deepEqual(delivered.splice(0), ['first']);
    assert.equal(await outcome(decisions.get('first')), false);
    await tick(899);
    assert.deepEqual(delivered, []);
    await tick(1);
    assert.deepEqual(delivered.splice(0), ['next']);
    assert.equal(await outcome(decisions.get('next')), false);
    assert.deepEqual(read.splice(0), ['first', 'next']);

    await dm.enqueue(text('early'));
    await tick(400);
    await dm.enqueue(text('second'));
    await tick(560);
    await dm.enqueue(text('third'));
    await tick(900);
    assert.deepEqual(delivered.splice(0), ['early', 'second\nthird']);
    assert.equal(await outcome(decisions.get('early')), false);

    for (let i = 0; i < 12; i++) {
      if (i) await tick(380);
      await dm.enqueue(text(String(i)));
    }
    await tick(319);
    assert.deepEqual(delivered, []);
    await tick(1);
    assert.deepEqual(delivered.splice(0), [Array.from({ length: 12 }, (_, i) => i).join('\n')]);

    await dm.enqueue(text('blocked'));
    await tick(855);
    mock.timers.setTime(Date.now() + 95);
    await dm.enqueue(text('during-block'));
    assert.equal(await outcome(decisions.get('blocked')), false);
    await tick(900);
    assert.deepEqual(delivered.splice(0), ['blocked', 'during-block']);
    assert.equal(await outcome(decisions.get('during-block')), false);

    await dm.enqueue(text('expired'));
    await tick(950);
    assert.deepEqual(delivered.splice(0), ['expired']);
    assert.equal(decisions.has('expired'), false);

    const start = Date.now();
    for (const at of [0, 560, 1300, 2100, 2900, 3700, 4400]) {
      await tick(start + at - Date.now());
      await dm.enqueue(text(String(at)));
    }
    await tick(99);
    assert.deepEqual(delivered.splice(0), ['0']);
    await tick(1);
    assert.deepEqual(delivered.splice(0), ['560\n1300\n2100\n2900\n3700\n4400']);
    await tick(200);
    await dm.enqueue(text('4700'));
    await tick(600);
    await dm.enqueue(text('5300'));
    await tick(900);
    assert.deepEqual(delivered.splice(0), ['4700', '5300']);
    assert.equal(await outcome(decisions.get('4700')), false);
    assert.equal(await outcome(decisions.get('5300')), false);

    const hold = Promise.withResolvers();
    const busy = queue(900, { onMessage: msg => {
      delivered.push(msg.payload.body);
      if (msg.payload.body === 'hold') return hold.promise;
    } });
    await busy.enqueue(text('hold'));
    await tick(560);
    await busy.enqueue(text('waiting'));
    await tick(4140);
    await busy.enqueue(text('new'));
    await tick(600);
    await busy.enqueue(text('batch'));
    hold.resolve();
    await tick(900);
    assert.deepEqual(delivered.splice(0), ['hold', 'waiting', 'new\nbatch']);

    const boundaryResults = {};
    for (const boundary of ['command', 'drain']) {
      const blocker = Promise.withResolvers();
      const facts = [];
      const blocked = queue(900, { onMessage: msg => {
        if (msg.payload.body === 'hold') return blocker.promise;
        if (msg.payload.body.startsWith('fact')) facts.push(msg.amadeusSingleText?.[isolation] ?? true);
      } });
      await blocked.enqueue(text('hold'));
      await tick(1000);
      await blocked.enqueue(text('fact1'));
      await tick(100);
      const stop = boundary === 'command' ? blocked.enqueue(text('/stop')) : blocked.drain();
      await tick(350);
      blocker.resolve();
      await stop;
      await tick(100);
      await blocked.enqueue(text('fact2'));
      await tick(900);
      boundaryResults[boundary] = await Promise.all(facts.map(outcome));
    }

    let interval = 900;
    const reload = queue(900, { loadConfig: () => ({ messages: { inbound: { debounceMs: interval } } }) });
    await reload.enqueue(text('head'));
    await tick(560);
    interval = 200;
    await reload.enqueue(text('tail'));
    await tick(199);
    assert.deepEqual(delivered.splice(0), ['head']);
    await tick(1);
    assert.deepEqual(delivered.splice(0), ['tail']);
    assert.equal(await outcome(decisions.get('tail')), false);

    const burst = Date.now();
    for (const at of [0, 560, 700, 850, 1000, 1150, 1300, 1450, 1600]) {
      await tick(burst + at - Date.now());
      interval = at === 0 ? 900 : 200;
      await reload.enqueue(text(String(at)));
    }
    await tick(200);
    assert.deepEqual({ ...boundaryResults, reload: delivered.splice(0) }, {
      command: [true, true],
      drain: [true, true],
      reload: ['0', '560\n700\n850\n1000\n1150\n1300\n1450\n1600'],
    });

    await dm.enqueue(text('solo'));
    await tick(400);
    await dm.enqueue(text('elsewhere', {}, { admission: { accountId: 'other', conversation: { kind: 'direct', id: 'chat' } } }));
    await dm.enqueue(text('/stop'));
    assert.equal(await outcome(decisions.get('solo')), true);
    assert.deepEqual(delivered.splice(0), ['solo', '/stop']);
    await tick(900);
    assert.deepEqual(delivered.splice(0), ['elsewhere']);
    assert.equal(decisions.has('elsewhere'), false);

    await dm.enqueue(text('before'));
    await tick(100);
    await dm.enqueue(text('/stop'));
    await dm.enqueue(text('after'));
    await tick(399);
    assert.deepEqual(delivered.splice(0), ['before', '/stop']);
    await tick(1);
    assert.deepEqual(delivered.splice(0), ['after']);

    for (const [name, payload, fields, options, ms = 900] of [
      ['group', {}, { admission: { accountId: 'primary', sender: { id: alice }, conversation: { kind: 'group', id: 'chat' } } }],
      ['other', {}, { admission: { accountId: 'other', conversation: { kind: 'direct', id: 'chat' } } }],
      ['self', {}, { platform: { fromMe: true } }],
      ['unknown sender', {}, { platform: {} }],
      ['batch', {}, { event: { isBatched: true } }],
      ['quote', {}, { quote: {} }],
      ['media', { media: { kind: 'image' } }],
      ['album', { albumId: 'id' }],
      ['forwarded', { amadeusHabitatForwarded: true }],
      ['unknown', { amadeusPlainText: undefined }],
      ['legacy', { amadeusHabitatForwarded: undefined }],
      ['unspecified', {}, {}, { shouldDebounce: () => undefined }],
      ['missing account', {}, {}, { cfg: { messages: { inbound: { debounceMs: 900 } } } }],
      ['override', {}, {}, { debounceMs: 900 }],
      ['custom', {}, {}, {}, 700],
      ['slower', {}, {}, {}, 1200],
      ['shorter', {}, {}, {}, 200],
    ]) {
      const instance = queue(ms, options);
      await instance.enqueue(text(name, payload, fields));
      await tick(ms - 1);
      assert.deepEqual(delivered, [], name);
      await tick(1);
      assert.deepEqual(delivered.splice(0), [name]);
    }
    await dm.enqueue(text('quoted', {}, { quote: { id: 'q' } }));
    await dm.enqueue(text('voice', { media: { type: 'audio/ogg' } }));
    await dm.enqueue(text('location', { location: {} }));
    assert.deepEqual(delivered.splice(0), ['quoted', 'voice', 'location']);
    await queue(0).enqueue(text('disabled'));
    assert.deepEqual(delivered.splice(0), ['disabled']);
    await dm.enqueue(text('drain'));
    await dm.drain();
    assert.deepEqual(delivered.splice(0), ['drain']);
    await tick(900);
    assert.deepEqual(delivered, []);
    assert.deepEqual(errors, []);
    await dm.enqueue(text('drain-early'));
    await tick(400);
    await dm.drain();
    await dm.enqueue(text('reused'));
    await tick(400);
    assert.deepEqual(delivered.splice(0), ['drain-early', 'reused']);
    await tick(100);
    assert.equal(await outcome(decisions.get('reused')), 'pending');
    await tick(400);
    assert.equal(await outcome(decisions.get('reused')), true);
    const failed = queue(900, { onMessage: async msg => {
      if (msg.payload.body === 'fail') throw new Error('rejected');
      delivered.push(msg.payload.body);
    } });
    await failed.enqueue(text('fail'));
    await tick(400);
    await failed.enqueue(text('retry'));
    await tick(400);
    assert.deepEqual(delivered.splice(0), ['retry']);
    await failed.drain();
    assert.deepEqual(errors, ['Error: rejected']);
    assert.equal(read.includes('fail'), false);
  } finally {
    mock.reset();
  }
  console.log('WHATSAPP_SINGLE_TEXT_DEBOUNCE=passed');
}

assert.throws(()=>installSource(original+'\n',template,host),/digest_mismatch/u);
const node=acorn.parse(transformed,{ecmaVersion:'latest',sourceType:'module'}).body.find(node=>node.type==='FunctionDeclaration'&&node.id?.name==='createWhatsAppReplyPlan');
const pairNode=functionNode('amadeusStickerDelivery',transformed);
const body=transformed.slice(node.start,node.end)+'\n'+transformed.slice(pairNode.start,pairNode.end);
assert.equal(body.includes('mediaOnlyCoalescer'),false);
assert.equal(body.includes('mediaUrls'),false);
assert.equal(body.includes('JSON.parse'),false);
const hooks={visible:true,terminal:'completed',outcomes:[]};const provider=[];let port;const counts={typing:0,lease:0};
const scope={globalThis:{__amadeusDeliveryBoundaryV2_20260930:{version:2,companionChain:new Map(),companionHumanEvents:new Set(),createWhatsAppPlan(input){port=input;return {replyOptions:{},dispatcherOptions:{},finalize:()=>hooks.visible,delivery:{observeMessageSent:true,preparePayload:async()=>null,durable:()=>false,deliver:async()=>({visibleReplySent:false})}};}}},
 readAgentRunTerminalOutcome:()=>hooks.terminal,finalizeWhatsAppStatusReaction:async({controller,outcome})=>{hooks.outcomes.push(outcome);if(outcome==='done')await controller.setDone();else await controller.setError();await controller.restoreInitial();},
 buildQuotedMessageOptions:params=>params,listWhatsAppSendResultMessageIds:result=>[result.messageId],markdownToWhatsAppChunks:text=>[text],resolveTextChunkLimit:()=>4000,resolveMarkdownTableMode$1:()=> 'code',resolveChunkMode:()=> 'length',
 resolveWhatsAppInboundReplyPolicy:()=>({suppressTyping:false,disableBlockStreaming:false}),resolveChannelStreamingBlockEnabled:()=>false,
 startAmadeusVoiceReplyLease:()=>{counts.lease++;return {};},startAmadeusWhatsAppTypingIndicator:()=>{counts.typing++;return ()=>{};},closeAmadeusVoiceReplyLeaseForTurn:()=>{},
 prepareWhatsAppOutboundMedia:async media=>({buffer:media.buffer,mimetype:'audio/ogg; codecs=opus'}),
 sendReactionWhatsApp:async(...args)=>{reactions.push(args);}};
const reactions=[];
vm.runInNewContext(body+'\nglobalThis.createPlan=createWhatsAppReplyPlan;',scope);
const params={route:{sessionKey:'s',accountId:'secondary'},cfg:{},inbound:{event:{id:'m'},conversation:{id:'chat'},media:[]},transport:{chatJid:'chat',reply:async text=>{provider.push({text});return{providerAccepted:true,messageId:'t'};},sendMedia:async payload=>{provider.push(payload);return{providerAccepted:true,messageId:'a'};}}};
{
  const group = '123456@g.us', participant = 'human@lid', calls = [];
  const handoffs = [];
  const reserved = [];
  const registerHandoff = (chat, account, id) => {
    assert.equal(chat,group);
    handoffs.push(account);
    if (id) reserved.push([account, id]);
    return id ?? 'handoff-' + handoffs.length;
  };
  const introStart = transformed.indexOf('sendArtworkIntro: options.accountId');
  const introEnd = transformed.indexOf('} : undefined', introStart) + '} : undefined'.length;
  const introSender = accountId => vm.runInNewContext('({' + transformed.slice(introStart, introEnd) + '}).sendArtworkIntro', {
    options: { accountId },
    socketSession: { sendTrackedMessage: async (...args) => { calls.push(args); return { key: { id: 'intro', fromMe:true, remoteJid:group } }; } },
    normalizeWhatsAppSendResult: result => ({providerAccepted:true,messageId:result.key.id}),
  });
  assert.equal(introSender('secondary'), undefined);
  const imageStart = transformed.indexOf('sendArtworkImage: options.accountId');
  const imageEnd = transformed.indexOf('} : undefined', imageStart) + '} : undefined'.length;
  const sendArtworkImage = vm.runInNewContext('({' + transformed.slice(imageStart, imageEnd) + '}).sendArtworkImage', {
    options: { accountId: 'mayuri' },
    socketSession: { sendTrackedMessage: async (...args) => { calls.push(args); return { key: { id: args[2].messageId } }; } },
    normalizeWhatsAppSendResult: (result, kind) => ({ providerAccepted: kind === 'image', messageId: result.key.id }),
  });
  const animationStart = transformed.indexOf('sendAnimation: options.accountId');
  const animationEnd = transformed.indexOf('} : undefined', animationStart) + '} : undefined'.length;
  const animationSender = accountId => vm.runInNewContext('({' + transformed.slice(animationStart, animationEnd) + '}).sendAnimation', {
    options: { accountId },
    socketSession: { sendTrackedMessage: async (...args) => { calls.push(args); return { key: { id: 'clip' } }; } },
    normalizeWhatsAppSendResult: (result, kind) => ({ providerAccepted: kind === 'video', messageId: result.key.id }),
  });
  assert.equal(animationSender('secondary'), undefined);
  const singleStart = transformed.indexOf('sendOwnerSingleSticker: options.accountId');
  const singleEnd = transformed.indexOf('} : undefined', singleStart) + '} : undefined'.length;
  const single = accountId => vm.runInNewContext('({' + transformed.slice(singleStart, singleEnd) + '}).sendOwnerSingleSticker', {
    options: { accountId },
    __amadeusDeliveryBoundaryV2_20260930: { wrappedReceiptEdit: session => session === 'agent:main:whatsapp:secondary:direct:+1234567' },
    socketSession: { sendTrackedMessage: async (...args) => { calls.push(args); return { key: { id: 'single' } }; } },
    normalizeWhatsAppSendResult: result => ({ providerAccepted: true, messageId: result.key.id }),
  });
  for (const actor of ['okabe', 'mayuri']) assert.equal(single(actor), undefined);
  const sendOne = single('secondary');
  const data = Buffer.from('fixture');
  for (const wrong of ['1234567@g.us', '1234568@s.whatsapp.net'])
    await assert.rejects(sendOne(wrong, data, { messageId: 'single' }), /owner_unavailable/);
  await sendOne('1234567@s.whatsapp.net', data, { messageId: 'single' });
  const [, payload, options] = calls.pop();
  assert.equal(payload.sticker, data);
  assert.equal(payload.mimetype, 'image/webp');
  assert.equal(options.messageId, 'single');
  const packStart = transformed.indexOf('sendOwnerStickerPack: options.accountId');
  const packEnd = transformed.indexOf('} : undefined', packStart) + '} : undefined'.length;
  const packSender = accountId => vm.runInNewContext('({' + transformed.slice(packStart, packEnd) + '}).sendOwnerStickerPack', {
    options: { accountId },
    __amadeusDeliveryBoundaryV2_20260930: { wrappedReceiptEdit: session => session === 'agent:main:whatsapp:secondary:direct:+owner' },
    socketSession: { sendTrackedMessage: async (...args) => { calls.push(args); return { key: { id: 'pack' }, packDelivered: true }; } },
    normalizeWhatsAppSendResult: result => ({ providerAccepted: true, messageId: result.key.id }),
  });
  for (const actor of ['okabe', 'mayuri']) assert.equal(packSender(actor), undefined);
  await assert.rejects(packSender('secondary')('other@s.whatsapp.net', {}, 'pack'), /owner_unavailable/);
  const packReceipt = await packSender('secondary')('owner@s.whatsapp.net', {}, 'pack');
  assert.equal(packReceipt.delivered, true);
  assert.equal(packReceipt.messageId, 'pack');
  const packSend = calls.pop();
  assert.equal(packSend[2].messageId, 'pack');
  assert.equal(packSend[3], 'sticker-pack');
  const publishStart = transformed.indexOf('publishMainStickerPack: options.accountId');
  const publishEnd = transformed.indexOf('} : undefined', publishStart) + '} : undefined'.length;
  const registered = [];
  const publisher = accountId => vm.runInNewContext('({' + transformed.slice(publishStart, publishEnd) + '}).publishMainStickerPack', {
    options: { accountId },
    __amadeusDeliveryBoundaryV2_20260930: { mainStickerGroup: jid => jid === group },
    amadeusTurnJournal: () => ({ registerHandoff: (...args) => registered.push(args) }),
    socketSession: { sendTrackedMessage: async (...args) => { calls.push(args); return { key: { id: args[2].messageId } }; } },
    normalizeWhatsAppSendResult: result => ({ providerAccepted: true, messageId: result.key.id }),
  });
  for (const actor of ['secondary', 'okabe']) assert.equal(publisher(actor), undefined);
  await assert.rejects(publisher('mayuri')('other@g.us', {}, 'pack', 'line'), /invalid_main_group/);
  assert.equal((await publisher('mayuri')(group, {}, 'pack', 'line')).messageId, 'pack');
  assert.deepEqual(registered, [[group, 'mayuri', 'pack'], [group, 'mayuri', 'line']]);
  assert.equal(calls.pop()[3], 'main-pack');
  const groupStart = transformed.indexOf('sendGroupStickerPack: options.accountId');
  const groupEnd = transformed.indexOf('} : undefined', groupStart) + '} : undefined'.length;
  const groupSender = accountId => vm.runInNewContext('({' + transformed.slice(groupStart, groupEnd) + '}).sendGroupStickerPack', {
    options: { accountId },
    __amadeusDeliveryBoundaryV2_20260930: { groupRoundsEnabled: jid => jid === group },
    socketSession: { sendTrackedMessage: async (...args) => { calls.push(args); return { key: { id: args[2].messageId } }; } },
    normalizeWhatsAppSendResult: result => ({ providerAccepted: true, messageId: result.key.id }),
  });
  for (const actor of ['secondary', 'okabe']) assert.equal(groupSender(actor), undefined);
  await assert.rejects(groupSender('mayuri')('other@g.us', {}, { quoted: { key: { remoteJid: 'other@g.us' } } }), /invalid_pack_reply/);
  await assert.rejects(groupSender('mayuri')(group, {}, { quoted: { key: { remoteJid: 'other@g.us' } } }), /invalid_pack_reply/);
  const stickerStart = transformed.indexOf('sendSticker: options.accountId');
  const stickerEnd = transformed.indexOf('} : undefined', stickerStart) + '} : undefined'.length;
  const stickerSender = accountId => vm.runInNewContext('({' + transformed.slice(stickerStart, stickerEnd) + '}).sendSticker', {
    options: { accountId },
    socketSession: { sendTrackedMessage: async (...args) => { calls.push(args); return { key: { id: 'sticker' } }; } },
    normalizeWhatsAppSendResult: (result, kind) => ({ providerAccepted: kind === 'sticker', messageId: result.key.id }),
  });
  assert.equal(stickerSender('secondary'), undefined);
  await stickerSender('mayuri')(group, Buffer.of(1), { messageId: 'animated' }, true);
  const animated = calls.pop();
  assert.deepEqual({ ...animated[1] }, { sticker: Buffer.of(1), mimetype: 'image/webp', isAnimated: true, width: 512, height: 512 });
  assert.equal(animated[2].messageId, 'animated');
  const listener = {
    assertSendReady: async jid => assert.equal(jid, group),
    sendArtworkImage, sendAnimation: animationSender('mayuri'),
    sendArtworkIntro: introSender('mayuri'),
    sendSticker: stickerSender('mayuri'), sendGroupStickerPack: groupSender('mayuri'),
    sendReaction: async (...args) => calls.push(args),
    sendMessage: async (...args) => { calls.push(args); return { providerAccepted: true, messageId: 'delivered' }; },
  };
  const testScope = {
    ...scope,
    amadeusTurnJournal: () => ({registerHandoff, artOrders: (chat, human, id) => [chat, human, id]}),
    resolveComparableIdentity: ({ jid }) => ({ lid: jid }),
    resolveWhatsAppAccount: ({ accountId }) => ({ authDir: accountId }),
    readWebSelfId: id => ({ lid: id + '@lid' }),
    runtime: { getActiveWebListener: id => { assert.equal(id, 'mayuri'); return listener; } },
  };
  const make = vm.runInNewContext(body.replace("import('./light-runtime-api.js')", 'runtime') + '\ncreateWhatsAppReplyPlan', testScope);
  const input = {
    ...params,
    cfg: { channels: { whatsapp: { accounts: { secondary: { enabled: true }, mayuri: { enabled: true } } } } },
    inbound: { ...params.inbound, conversation: { id: group }, message: { rawBody: '做成贴纸' } },
    transport: { ...params.transport, chatJid: group, conversationKind: 'group', senderJid: participant },
  };
  testScope.globalThis.__amadeusDeliveryBoundaryV2_20260930.groupRoundsEnabled = chat => chat === group;
  make(params);
  assert.equal(await port.openMayuri(), undefined);
  make({ ...input, inbound: { ...input.inbound, mentions: { wasMentioned: true } } });
  assert.equal(await port.openMayuri(), undefined);
  make({ ...input, transport: { ...input.transport, senderJid: 'mayuri@lid' } });
  assert.equal(await port.openMayuri(), undefined);
  const longRequest = '创作细节'.repeat(600) + '结束';
  make({ ...input, inbound: { ...input.inbound, message: { rawBody: longRequest } } });
  assert.equal(port.artRequest, longRequest);
  const spoken = '帮我画研究所的午饭';
  const audioGroup = {
    ...input,
    inbound: {
      ...input.inbound, media: [{ kind: 'audio', contentType: 'audio/ogg' }],
      context: {
        transcript: spoken,
        amadeusHabitatWhatsAppEvent: { groupJid: group, fromMe: false, forwarded: false, batched: false },
      },
    },
  };
  make(audioGroup);
  assert.equal(port.inboundVoice, true);
  assert.equal(port.artTranscript, spoken);
  assert.equal(port.artRequest, undefined);
  for (const flags of [{ forwarded: true }, { fromMe: true }, { batched: true }, { groupJid: 'other@g.us' }]) {
    const { context } = audioGroup.inbound;
    make({ ...audioGroup, inbound: { ...audioGroup.inbound, context: {
      ...context, amadeusHabitatWhatsAppEvent: { ...context.amadeusHabitatWhatsAppEvent, ...flags },
    } } });
    assert.equal(port.artTranscript, undefined);
  }
  make({ ...audioGroup, inbound: { ...audioGroup.inbound, context: { ...audioGroup.inbound.context, transcript: null } } });
  assert.equal(port.artTranscript, undefined);
  assert.equal(port.artRequest, undefined);
  make({ ...audioGroup, transport: { ...audioGroup.transport, senderJid: 'mayuri@lid' } });
  assert.equal(port.artTranscript, undefined);
  make(input);
  assert.deepEqual(port.artOrders, [group, participant, input.inbound.event.id]);
  await assert.rejects(port.sendText('给你\nMEDIA:/home/node/.openclaw/media/tool-image-generation/test.png'), /media_text_rejected/);
  make({...input,amadeusQuoteSender:{jid:'mayuri@lid'},amadeusQuoteId:'previous-output'});
  assert.equal(port.artQuoteId,'previous-output');
  assert.equal(port.preferredArtist,'mayuri');
  const prevRecent = testScope.globalThis.__amadeusDeliveryBoundaryV2_20260930.recentIntentContextMessages;
  const prevBuildCtx = testScope.globalThis.__amadeusDeliveryBoundaryV2_20260930.buildMayuriReferenceContext;
  let capturedMayuriCtxInput;
  testScope.globalThis.__amadeusDeliveryBoundaryV2_20260930.recentIntentContextMessages = (key, excludeId) => {
    assert.equal(key, 'group:' + group);
    assert.equal(excludeId, 'm');
    return [{ id: 'prev-1', speakerKind: 'human', text: '刚才聊了蓝伞' }];
  };
  testScope.globalThis.__amadeusDeliveryBoundaryV2_20260930.buildMayuriReferenceContext = (ctxInput) => {
    capturedMayuriCtxInput = ctxInput;
    return [
      { speaker: '群友', text: '刚才聊了蓝伞' },
      { speaker: '真由理', text: '上一张蓝伞图', quoted: true },
    ];
  };
  make({
    ...input,
    amadeusQuoteSender: { jid: 'mayuri@lid' },
    amadeusQuoteId: 'previous-output',
    inbound: { ...input.inbound, supplemental: { quote: { id: 'previous-output', body: '上一张蓝伞图' } } },
  });
  assert.deepEqual(JSON.parse(JSON.stringify(capturedMayuriCtxInput)), {
    currentMessageId: 'm',
    quotedMessage: { id: 'previous-output', speakerKind: 'mayuri', text: '上一张蓝伞图' },
    recentMessages: [{ id: 'prev-1', speakerKind: 'human', text: '刚才聊了蓝伞' }],
  });
  assert.deepEqual(JSON.parse(JSON.stringify(port.artRecentContext)), [
    { speaker: '群友', text: '刚才聊了蓝伞' },
    { speaker: '真由理', text: '上一张蓝伞图', quoted: true },
  ]);
  testScope.globalThis.__amadeusDeliveryBoundaryV2_20260930.recentIntentContextMessages = prevRecent;
  testScope.globalThis.__amadeusDeliveryBoundaryV2_20260930.buildMayuriReferenceContext = prevBuildCtx;
  make({...input,amadeusQuoteSender:{jid:'mayuri@lid'},inbound:{...input.inbound,identityMentions:[{platformUserId:'secondary@lid'}]}});
  assert.equal(port.preferredArtist,'main');
  const groupBoundary = testScope.globalThis.__amadeusDeliveryBoundaryV2_20260930;
  const continuation = { sourceId: 'public-pack', stickerKind: 'animated', requestedCount: 3, transparent: true };
  let currentSource = continuation;
  const preparedRoutes = [];
  const continuationReplies = [];
  const originalBoundary = { ...groupBoundary };
  Object.assign(groupBoundary, {
    intentMode: () => 'active',
    peekInboundIntent: () => ({ kind: 'classified' }),
    resolveStickerContinuation: (chat, id, request, quotedId) => {
      assert.deepEqual([chat, id, request, quotedId], [group, 'm', '再做一套无背景的', 'public-pack']);
      return currentSource;
    },
    resolveInboundRoute: facts => facts.stickerContinuation
      ? { kind: 'direct_art_group', ownerAccount: facts.mentionedAccount ?? 'secondary', continuation: facts.stickerContinuation }
      : { kind: 'clarify_sticker_continuation', ownerAccount: facts.mentionedAccount ?? 'secondary' },
    prepareDirectArt: async (_id, _session, route) => { preparedRoutes.push(route); return true; },
  });
  const continued = {
    ...input, amadeusQuoteId: 'public-pack',
    inbound: { ...input.inbound, message: { rawBody: '再做一套无背景的' } },
    transport: { ...input.transport, reply: async text => {
      continuationReplies.push(text);
      return { providerAccepted: true, messageId: 'continuation-reply' };
    } },
    dispatchReplyFromConfig: () => assert.fail('a continuation must not fall back to guessing in chat'),
  };
  testScope.process = process;
  await make(continued).dispatchReplyFromConfig({});
  assert.equal(preparedRoutes[0]?.continuation, continuation);
  currentSource = null;
  const ask = make(continued);
  const dispatched = await ask.dispatchReplyFromConfig({});
  hooks.visible = false;
  assert.equal(ask.finalize(dispatched), true);
  hooks.visible = true;
  assert.equal(preparedRoutes.length, 1);
  assert.equal(continuationReplies.length, 1);
  assert.match(continuationReplies[0], /哪一套贴纸/u);
  for (const key of Object.keys(groupBoundary)) if (!Object.hasOwn(originalBoundary, key)) delete groupBoundary[key];
  Object.assign(groupBoundary, originalBoundary);
  make(input);
  const delegate = await port.openMayuri();
  let editIntro;
  await delegate.sendIntro('小伞～',{first:'开场',play:edit=>{editIntro=edit;}});
  const started = calls.pop();
  assert.equal(started[1].text,'小伞～\n\n开场');
  assert.equal(started[2].messageId,'handoff-1');
  await editIntro('落幕');
  const update = calls.pop();
  assert.equal(update[2].messageId,'handoff-2');
  assert.deepEqual(handoffs,['mayuri','mayuri']);
  const edited = update[1];
  assert.deepEqual({...edited.edit},{fromMe:true,id:'intro',remoteJid:group});
  assert.equal(edited.text,'小伞～\n\n落幕');
  await delegate.sendArtistText('想保留哪一把呀？');
  const question = calls.pop();
  assert.equal(question[1].text,'想保留哪一把呀？');
  assert.equal(question[2].messageId,'handoff-3');
  assert.equal(handoffs.at(-1),'mayuri');
  await delegate.react('🎨');
  const bytes = Buffer.from('fixture');
  const receipt = await delegate.sendImage({ bytes, mimeType: 'image/png' }, '完成啦');
  assert.equal(receipt.messageId, 'delivered');
  assert.deepEqual(calls[0], [group, 'm', '🎨', false, participant]);
  assert.deepEqual(calls[1].slice(0, 4), [group, '完成啦', bytes, 'image/png']);
  assert.equal(calls[1][4].accountId, 'mayuri');
  assert.deepEqual({ ...calls[1][4].quotedMessageKey }, { id: 'm', remoteJid: group, fromMe: false, participant, messageText: '' });
  assert.equal(delegate.sendSticker, undefined);
  assert.equal(port.sendSticker, undefined);
  const motion = Buffer.alloc(30);
  motion.write('VP8X', 12);
  motion[20] = 2;
  const motionPayload = { sticker: motion, mimetype: 'image/webp', isAnimated: true, width: 512, height: 512 };
  for (const accountId of ['secondary', 'okabe']) {
    const sender = functionNode('amadeusReplyTransport', transformed);
    const createTransport = vm.runInNewContext(transformed.slice(sender.start,sender.end)+'\namadeusReplyTransport', {
      addWhatsAppOutboundMentionsToContent: content => content,
      normalizeWhatsAppSendResult: result => ({providerAccepted:true,keys:[result.key],messageId:result.key.id}),
    });
    const intros = [];
    const {reply} = createTransport(group, {resolveOutboundMentions:async (_,text)=>({text})},async(jid,content,options)=>{
      assert.equal(handoffs.at(-1),accountId);
      intros.push([content,options.messageId]);
      return {key:{id:options.messageId,remoteJid:jid,fromMe:true}};
    });
    make({...input,route:{...input.route,accountId},transport:{...input.transport,reply}});
    let playback;
    await port.sendText('这张给真由理。',true,undefined,'art_handoff');
    await port.sendText('请真由理来吧。',true,{first:'开始',play(edit){playback=edit('继续');}},'art_handoff');
    await playback;
    assert.equal(new Set(intros.map(row=>row[1])).size,3);
    assert.equal(intros[2][0].edit.id,intros[1][1]);
    const failure = await port.sendText('能再发一次原图吗？',false,undefined,'art_handoff');
    assert.equal(failure.messageId,'handoff-'+handoffs.length);
    assert.equal(intros.length,4);
    const states = [];
    const amadeusTurn = { active: true, sending: () => states.push('sending'), delivered: () => states.push('sent') };
    make({ ...input, amadeusTurn, route: { ...input.route, accountId }, inbound: { ...input.inbound, mentions: { wasMentioned: true } } });
    assert.equal(port.artRequest, '做成贴纸');
    const images = await port.openMayuri('image');
    const first = await images.sendImage({ bytes, mimeType: 'image/png' }, undefined, true);
    const second = await images.sendImage({ bytes, mimeType: 'image/png' }, undefined, true);
    assert.notEqual(first.messageId, second.messageId);
    assert.equal(calls.pop()[2].messageId, second.messageId);
    assert.equal(calls.pop()[2].messageId, first.messageId);
    const video = await port.openMayuri('animation');
    assert.equal(video.sendSticker, undefined);
    assert.equal((await video.sendVideo({ bytes }, 'should not appear')).messageId, 'clip');
    const clip = calls.pop();
    assert.equal(clip[0], group);
    assert.deepEqual({ ...clip[1] }, { video: bytes, mimetype: 'video/mp4', gifPlayback: true });
    await video.sendVideo({ bytes, gifPlayback: false });
    assert.equal(calls.pop()[1].gifPlayback, false);
    port.delivered();
    assert.deepEqual(states, ['sending', 'sent']);
    states.length = 0;
    make({ ...input, amadeusTurn, route: { ...input.route, accountId }, inbound: { ...input.inbound, mentions: { wasMentioned: true } } });
    const handoff = await port.openMayuri('sticker');
    await assert.rejects(handoff.sendImage({ bytes }), /sticker_delegate_image_rejected/);
    await handoff.react('✂️');
    assert.deepEqual(calls.pop(), [group, 'm', '✂️', false, participant]);
    await handoff.sendIntro('小伞～');
    const aside = calls.pop();
    assert.equal(aside[0], group);
    assert.deepEqual({ ...aside[1] }, { text: '小伞～' });
    assert.equal(handoffs.at(-1), 'mayuri');
    assert.equal(aside[2].messageId, 'handoff-' + handoffs.length);
    assert.deepEqual(states, []);
    assert.equal((await handoff.sendSticker(bytes)).messageId, 'sticker');
    port.delivered();
    assert.deepEqual(states, ['sending','sent']);
    const [to, payload, quote] = calls.pop();
    assert.equal(to, group);
    assert.deepEqual({ ...payload }, { sticker: bytes, mimetype: 'image/webp' });
    assert.deepEqual({ ...quote }, {});
    await handoff.sendSticker(motion);
    assert.deepEqual({ ...calls.pop()[1] }, motionPayload);
  }
  make({ ...input, transport: { ...input.transport, senderJid: 'mayuri@lid' } });
  assert.equal(await port.openMayuri('sticker'), undefined);
  make({ ...input, route: { ...input.route, accountId: 'mayuri' }, transport: {
    ...input.transport,
    sendMedia: async (payload, quote) => {
      assert.deepEqual({ ...payload }, { sticker: bytes, mimetype: 'image/webp' });
      assert.deepEqual({ ...quote }, {});
      return { providerAccepted: true, messageId: 'self-sticker' };
    },
  } });
  assert.equal(await port.openMayuri('sticker'), undefined);
  assert.equal((await port.sendSticker(bytes)).messageId, 'self-sticker');
  make({ ...input, route: { ...input.route, accountId: 'mayuri' }, transport: {
    ...input.transport, sendMedia: async payload => {
      assert.deepEqual({ ...payload }, motionPayload);
      return { providerAccepted: true, messageId: 'motion' };
    },
  } });
  assert.equal((await port.sendSticker(motion)).messageId, 'motion');
  assert.equal((await port.sendSavedSticker(motion)).messageId, 'motion');
  const duelBoundary = testScope.globalThis.__amadeusDeliveryBoundaryV2_20260930;
  duelBoundary.stickerDuel = {turn: () => ({ account: 'mayuri', number: 2 })};
  make({...input, route: {...input.route, accountId:'mayuri'}, transport: {...input.transport,
    sendMedia: async (payload, options) => {
      assert.match(options.messageId, /^handoff-/);
      assert.deepEqual(Object.keys(options), ['messageId']);
      return {providerAccepted:true, messageId:options.messageId};
    }}});
  await port.sendSavedSticker(motion);
  await port.sendSticker(bytes, '出招');
  assert.equal(port.sendStickerPack, undefined);
  {
    const create = duelBoundary.createWhatsAppPlan;
    const prior = hooks.visible;
    hooks.visible = false;
    duelBoundary.stickerDuel = { turn: () => ({ account: 'secondary', number: 2, sticker: true }) };
    const source = { groupJid: group, senderJid: participant, fromMe: false, batched: false, forwarded: false };
    const media = { kind: 'sticker', path: '/inbound/one.webp', contentType: 'image/webp' };
    const inbound = { ...input.inbound, media: [media], context: { amadeusHabitatWhatsAppEvent: source } };
    const events = [];
    const turn = {
      active: true, sending() { events.push('sending'); }, delivered() { events.push('delivered'); },
    };
    const request = { ...input, inbound, amadeusTurn: turn,
      dispatchReplyFromConfig: async () => { events.push('agent'); return {}; },
      transport: { ...input.transport,
        reply: async () => { events.push('text'); return { providerAccepted: true, messageId: 'text' }; },
        sendMedia: async (payload, options) => {
          assert.deepEqual(payload.sticker, bytes);
          assert.match(options.messageId, /^handoff-/);
          events.push('send');
          return { providerAccepted: true, messageId: options.messageId };
        },
      },
    };
    for (const outcome of ['sent', 'empty', 'failed', 'stale']) {
      duelBoundary.createWhatsAppPlan = p => ({
        ...create(p),
        async playDuelSticker(active) {
          assert.ok(active());
          assert.equal(p.inboundSticker, media.path);
          events.push('pick');
          if (outcome === 'sent') {
            assert.ok((await p.sendSavedSticker(bytes)).messageId);
            p.delivered();
          }
          return outcome;
        },
      });
      const plan = make(request);
      const result = await plan.dispatchReplyFromConfig({});
      if (outcome !== 'empty') assert.equal(plan.finalize(result), outcome === 'sent');
      assert.deepEqual(events.splice(0), outcome === 'sent' ? ['pick', 'sending', 'send', 'delivered']
        : outcome === 'empty' ? ['pick', 'agent'] : ['pick']);
    }
    for (const change of [{ fromMe: true }, { batched: true }, { forwarded: true }, { senderJid: 'other' }, { groupJid: 'other' }]) {
      const context = { amadeusHabitatWhatsAppEvent: { ...source, ...change } };
      assert.equal(make({ ...request, inbound: { ...inbound, context } }).dispatchReplyFromConfig, undefined);
    }
    assert.equal(make({ ...request, inbound: { ...inbound, media: [media, media] } }).dispatchReplyFromConfig, undefined);
    assert.equal(make({ ...request, amadeusTurn: undefined }).dispatchReplyFromConfig, undefined);
    duelBoundary.createWhatsAppPlan = create;
    hooks.visible = prior;
    console.log('WHATSAPP_DUEL_SINGLE_DISPATCH=passed');
  }
  delete duelBoundary.stickerDuel;
  const sticker = { kind: 'sticker', path: '/inbound/saved.webp', contentType: 'image/webp' };
  for (const accountId of ['secondary', 'mayuri', 'okabe']) {
    make({ ...input, route: { ...input.route, accountId },
      inbound: { ...input.inbound, media: [sticker] },
      transport: { ...input.transport, sendMedia: async (payload, quote) => {
        assert.deepEqual({ ...payload }, { sticker: bytes, mimetype: 'image/webp' });
        assert.deepEqual({ ...quote }, {});
        return { providerAccepted: true, messageId: 'reuse' };
      } },
    });
    assert.equal(port.inboundSticker, sticker.path);
    assert.equal((await port.sendSavedSticker(bytes)).messageId, 'reuse');
  }
  for (const media of [[{ ...sticker, kind: 'image' }], [sticker, sticker]]) {
    make({ ...input, inbound: { ...input.inbound, media } });
    assert.equal(port.inboundSticker, undefined);
  }
  make({ ...input, transport: { ...input.transport, senderJid: 'mayuri@lid' }, inbound: { ...input.inbound, media: [sticker] } });
  assert.equal(port.inboundSticker, undefined);
  assert.equal(port.sendSavedSticker, undefined);
  assert.equal(port.sendStickerPack, undefined);
  for (const accountId of ['secondary', 'mayuri', 'okabe']) {
    const agent = accountId === 'secondary' ? 'main' : accountId;
    const sessionKey = 'agent:' + agent + ':whatsapp:' + accountId + ':direct:peer';
    make({ ...input, route: { ...input.route, sessionKey, accountId },
      inbound: { ...input.inbound, conversation: { id: 'peer' }, media: [sticker] },
      transport: { ...input.transport, conversationKind: 'direct', chatJid: 'peer@s.whatsapp.net',
        sendMedia: async payload => {
          assert.equal(payload.sticker, bytes);
          return { providerAccepted: true, messageId: 'direct' };
        } },
    });
    assert.equal(await port.openMayuri('sticker'), undefined);
    assert.equal(port.inboundSticker, sticker.path);
    assert.equal((await port.sendSavedSticker(bytes)).messageId, 'direct');
    assert.equal((await port.sendSticker(bytes)).messageId, 'direct');
  }
  testScope.buildQuotedMessageOptions = ({ messageId, remoteJid, participant, fromMe, messageText }) => ({
    quoted: { key: { id: messageId, remoteJid, participant, fromMe }, message: { conversation: messageText } },
  });
  const pack = { stickerPackId: 'B'.repeat(32) };
  for (const accountId of ['secondary', 'mayuri', 'okabe']) {
    const agent = accountId === 'secondary' ? 'main' : accountId;
    const route = { ...input.route, accountId };
    for (const direct of [true, false]) {
      const chatJid = direct ? '1234567@lid' : group;
      const prior = reserved.length;
      const states = [];
      make({ ...input, route: { ...route, sessionKey: direct ? 'agent:' + agent + ':whatsapp:' + accountId + ':direct:peer' : route.sessionKey },
        amadeusTurn: { active: true, sending: () => states.push('sending') },
        inbound: { ...input.inbound, conversation: { id: direct ? 'peer' : group } },
        transport: { ...input.transport, conversationKind: direct ? 'direct' : 'group', chatJid,
          sendMedia: async (payload, options) => {
            assert.deepEqual({ ...payload }, { amadeusStickerPack: pack });
            assert.equal(options.quoted.key.id, 'm');
            assert.equal(options.quoted.key.remoteJid, chatJid);
            if (!direct) assert.deepEqual(reserved.at(-1), [accountId, pack.stickerPackId]);
            return { providerAccepted: true, messageId: options.messageId };
          } },
      });
      assert.equal((await port.sendStickerPack(pack)).messageId, pack.stickerPackId);
      assert.deepEqual(states, ['sending']);
      assert.equal(reserved.length, prior + Number(!direct));
    }
    if (accountId === 'mayuri') continue;
    const handoff = await port.openMayuri('sticker');
    assert.equal((await handoff.sendStickerPack(pack)).messageId, pack.stickerPackId);
    assert.deepEqual(reserved.at(-1), ['mayuri', pack.stickerPackId]);
    const [to, payload, options, special] = calls.pop();
    assert.equal(to, group);
    assert.equal(payload, pack);
    assert.equal(options.quoted.key.id, 'm');
    assert.equal(options.quoted.key.participant, participant);
    assert.equal(special, 'sticker-pack');
    assert.equal((await port.openMayuri('image')).sendStickerPack, undefined);
  }
  console.log('WHATSAPP_NATIVE_STICKER_SELF_AND_DELEGATE=passed');
}
{
  const transport = functionNode('amadeusReplyTransport', transformed);
  const makeTransport = vm.runInNewContext(transformed.slice(transport.start, transport.end) + '\namadeusReplyTransport', {
    addWhatsAppOutboundMentionsToContent: content => content,
    normalizeWhatsAppSendResult: result => ({ providerAccepted: true, keys: [result.key], messageId: result.key.id }),
  });
  const messages = [];
  const { reply, sendMedia } = makeTransport('chat', { resolveOutboundMentions: async (_, text) => ({ text }) },
    async (jid, content, quote, wrapped) => {
      messages.push({ jid, content, quote, wrapped });
      return { key: { id: 'receipt-' + messages.length, remoteJid: jid, fromMe: true } };
    });
  scope.globalThis.createPlan({ ...params, transport: { ...params.transport, reply } });
  let playback;
  const sent = await port.sendText('我来画。', true, {
    first: '`🎨 铅笔呢……「实验进行中 00:00」`',
    play(edit) { playback = edit('找到了。').then(() => edit('`🎨 它躲在猫爪下面……「实验进行中 00:40」`')); },
  });
  await playback;
  assert.equal(sent.messageId, 'receipt-1');
  assert.equal(messages.length, 3);
  assert.equal(messages[0].content.text, '我来画。\n\n`🎨 铅笔呢……「实验进行中 00:00」`');
  assert.equal(messages[2].content.text, '我来画。\n\n`🎨 它躲在猫爪下面……「实验进行中 00:40」`');
  for (const row of messages.slice(1)) {
    assert.deepEqual({ ...row.content.edit }, { remoteJid: 'chat', fromMe: true, id: 'receipt-1' });
    assert.equal(row.quote.messageId, 'm');
    assert.equal(row.wrapped, false);
  }
  const boundary = scope.globalThis.__amadeusDeliveryBoundaryV2_20260930;
  boundary.wrappedReceiptEdit = (session, account) => session === 'owner' && account === 'secondary';
  for (const [conversationKind, agentId, sessionKey, enabled] of [
    ['direct','main','owner',true], ['direct','main','other',false],
    ['direct','mayuri','owner',false], ['group','main','owner',false],
  ]) {
    scope.globalThis.createPlan({ ...params, route: { ...params.route, agentId, sessionKey, accountId: 'secondary' },
      transport: { ...params.transport, conversationKind, reply } });
    const first = await port.sendText('接单', true, {
      first: '00:00', play(edit) { playback = edit('00:20'); },
    });
    await playback;
    assert.equal(messages.at(-2).wrapped, undefined);
    assert.equal(messages.at(-1).content.edit.id, first.messageId);
    assert.equal(messages.at(-1).wrapped, enabled);
  }
  delete boundary.wrappedReceiptEdit;
  const lateCount = await port.sendText('马上开画。', true, {
    ack: '马上开画。', first: '构思中',
    play(edit) {
      this.receiptNote = '单次最多 9 张，本次做 9 张。';
      playback = edit('画整版').then(() => edit('完成'));
    },
  });
  await playback;
  assert.equal(messages.at(-3).content.text, '马上开画。\n\n构思中');
  assert.equal(messages.at(-2).content.text, '马上开画。 单次最多 9 张，本次做 9 张。\n\n画整版');
  assert.equal(messages.at(-1).content.text, '马上开画。 单次最多 9 张，本次做 9 张。\n\n完成');
  assert.equal(messages.at(-1).content.edit.id, lateCount.messageId);
  {
    let bound;
    const groupBoundary = {
      ...boundary,
      companionChain: new Map(),
      companionHumanEvents: new Set(),
      bindTurnIntent: (_key, value) => { bound = value; },
      intentMode: () => 'active',
      groupRoundsEnabled: () => true,
      peekInboundIntent: () => undefined,
      resolveInboundRoute: () => ({ kind: 'chat' }),
      stickerDuel: undefined,
    };
    const groupScope = {
      ...scope,
      globalThis: { __amadeusDeliveryBoundaryV2_20260930: groupBoundary },
      resolveComparableIdentity: ({ jid }) => (jid === 'human@lid' ? { lid: 'human@lid' } : jid === 'bot@lid' ? { lid: 'bot@lid' } : {}),
      resolveWhatsAppAccount: ({ accountId }) => ({ authDir: accountId }),
      readWebSelfId: (authDir) => ({ lid: authDir === 'secondary' ? 'bot@lid' : authDir + '@lid' }),
    };
    vm.runInNewContext(body + '\nglobalThis.createPlan=createWhatsAppReplyPlan;', groupScope);
    const mayuriGroup = {
      ...params,
      cfg: { channels: { whatsapp: { accounts: { secondary: { enabled: true }, mayuri: { enabled: true } } } } },
      route: { sessionKey: 'agent:mayuri:whatsapp:group:120363434530752817@g.us:thread:whatsapp-account-mayuri', accountId: 'mayuri', agentId: 'mayuri' },
      transport: { ...params.transport, conversationKind: 'group', chatJid: '120363434530752817@g.us', senderJid: 'human@lid', reply },
      inbound: { ...params.inbound, conversation: { id: '120363434530752817@g.us' } },
    };
    groupScope.globalThis.createPlan({
      ...mayuriGroup,
      inbound: { ...mayuriGroup.inbound, event: { id: 'mayuri-unclassified' }, message: { rawBody: '@Mayuri 画一套吧' } },
    });
    assert.equal(bound?.messageId, 'mayuri-unclassified');
    assert.equal(bound?.route?.kind, 'chat');
    assert.equal(bound?.intent?.kind, 'skipped');
    assert.equal(bound?.workshopHandoff, true);
    // Companion/non-human sender (no brief) must not enable workshopHandoff.
    bound = 'untouched';
    groupScope.globalThis.createPlan({
      ...mayuriGroup,
      transport: { ...mayuriGroup.transport, senderJid: 'bot@lid' },
      inbound: { ...mayuriGroup.inbound, event: { id: 'mayuri-nonhuman' }, message: { rawBody: '@Mayuri 画一套吧' } },
    });
    assert.equal(bound, undefined);
    // Empty body (no brief) must not enable workshopHandoff.
    bound = 'untouched';
    groupScope.globalThis.createPlan({
      ...mayuriGroup,
      inbound: { ...mayuriGroup.inbound, event: { id: 'mayuri-empty' }, message: { rawBody: '   ' } },
    });
    assert.equal(bound, undefined);
    // Active duel with cached chat intent must explicitly disable workshopHandoff.
    groupBoundary.peekInboundIntent = () => ({ kind: 'classified' });
    groupBoundary.stickerDuel = { turn: () => ({ account: 'mayuri', number: 1 }) };
    groupScope.globalThis.createPlan({
      ...mayuriGroup,
      inbound: { ...mayuriGroup.inbound, event: { id: 'mayuri-duel' }, message: { rawBody: '接招' } },
    });
    assert.equal(bound?.messageId, 'mayuri-duel');
    assert.equal(bound?.workshopHandoff, false);
  }
  const pack = { stickerPackId: 'C'.repeat(32) };
  await assert.rejects(sendMedia({ amadeusStickerPack: pack }, { quoted: { key: { remoteJid: 'foreign' } } }), /invalid_pack_reply/);
  await sendMedia({ amadeusStickerPack: pack }, { quoted: { key: { remoteJid: 'chat' } } });
  assert.equal(messages.at(-1).content, pack);
  assert.equal(messages.at(-1).wrapped, 'sticker-pack');
}
{
  const { mkdtemp, writeFile, rm, readdir } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const root = await mkdtemp(join(tmpdir(), 'lab-sticker-pack-'));
  try {
    const id = 'A'.repeat(32);
    const jid = '1' + '0'.repeat(10) + '@s.whatsapp.net';
    const pack = { name: 'Lab', stickerPackId: id, archive: Buffer.from('zip'), preview: Buffer.from('png'),
      stickers: [{ fileName: 'one.webp' }, { fileName: 'two.webp' }], trayIconFileName: id + '.png' };
    const ev = new EventEmitter();
    let sends = 0;
    const uploads = [];
    const mediaKey = Buffer.alloc(32);
    const baileys = {
      proto: { WebMessageInfo: { Status: { ERROR: 0, DELIVERY_ACK: 3 } } },
      async encryptedStream(data, type, options) {
        const encFilePath = join(root, type);
        assert.equal(options.packKey, type === 'sticker-pack' ? undefined : mediaKey);
        await writeFile(encFilePath, data);
        return { encFilePath, fileEncSha256: data, fileSha256: data, mediaKey, fileLength: data.length };
      },
      generateWAMessageFromContent: (remoteJid, message, options) => ({ key: { remoteJid, fromMe: true, id: options.messageId }, message }),
    };
    const socket = { ev, user: { id: 'lab' },
      async waUploadToServer(path, { mediaType }) {
        uploads.push(mediaType);
        assert.equal(path, join(root, mediaType));
        return { directPath: '/' + mediaType };
      },
      async relayMessage(to, message, options) {
        sends++;
        assert.equal(to, jid);
        assert.deepEqual(Object.keys(message), ['stickerPackMessage']);
        assert.equal(message.stickerPackMessage.stickers.length, 2);
        assert.equal(message.stickerPackMessage.directPath, '/sticker-pack');
        assert.equal(message.stickerPackMessage.thumbnailDirectPath, '/thumbnail-sticker-pack');
        ev.emit('messages.update', [{ key: { id, fromMe: true }, update: { status: 3 } }]);
        return options.messageId;
      },
    };
    const soundPayload = { sticker: Buffer.from('webp'), sound: Buffer.from('opus'), seconds: 2 };
    const soundLib = { ...baileys, async prepareWAMessageMedia(media) {
      if (media.audio) return { audioMessage: { directPath: '/audio', seconds: media.seconds } };
      return { stickerMessage: { directPath: '/sticker', isAnimated: media.isAnimated } };
    } };
    let soundSends = 0;
    const soundSocket = { ...socket, async relayMessage(to, message, options) {
      assert.equal(to, jid);
      assert.deepEqual(Object.keys(message), ['audioStickerMessage']);
      const item = message.audioStickerMessage.message.stickerMessage;
      assert.equal(item.isAnimated, true);
      assert.equal(item.audioMessage.seconds, 2);
      soundSends++;
      ev.emit('messages.update', [{ key: { id, fromMe: true }, update: { status: 3 } }]);
      return options.messageId;
    } };
    await assert.rejects(amadeusRelaySoundSticker(soundSocket, '123@g.us', soundPayload, id, soundLib), /invalid_sound/);
    await assert.rejects(amadeusRelaySoundSticker(soundSocket, jid, soundPayload, id, {
      ...soundLib, async prepareWAMessageMedia(media) {
        if (media.audio) throw Error('audio_failed');
        return soundLib.prepareWAMessageMedia(media);
      },
    }), /audio_failed/);
    assert.equal((await amadeusRelaySoundSticker(soundSocket, jid, soundPayload, id, soundLib)).packDelivered, true);
    assert.equal(soundSends, 1);
    assert.equal(ev.listenerCount('messages.update'), 0);
    const relay = (sock, to = jid) => amadeusRelayStickerPack(sock, to, pack, id, baileys);
    await assert.rejects(relay(socket, 'test@g.us'), /invalid_sticker_pack/);
    assert.deepEqual(uploads, []);
    assert.equal((await relay(socket)).packDelivered, true);
    assert.deepEqual(uploads, ['sticker-pack', 'thumbnail-sticker-pack']);
    assert.equal(sends, 1);
    const sharedPackId = 'B'.repeat(32);
    const sharedPack = { ...pack, stickerPackId: sharedPackId, trayIconFileName: sharedPackId + '.png' };
    await assert.rejects(amadeusRelayStickerPack(socket, jid, { ...pack, stickerPackId: 'invalid' }, id, baileys), /invalid_sticker_pack/);
    assert.equal((await amadeusRelayStickerPack({ ...socket, async relayMessage(to, message, options) {
      assert.equal(to, jid);
      assert.equal(options.messageId, id);
      assert.equal(message.stickerPackMessage.stickerPackId, sharedPackId);
      ev.emit('messages.update', [{ key: { id, fromMe: true }, update: { status: 3 } }]);
      return options.messageId;
    } }, jid, sharedPack, id, baileys)).packDelivered, true);
    await assert.rejects(relay({ ...socket, waUploadToServer: async () => ({}) }), /upload_failed/);
    await assert.rejects(relay({ ...socket, relayMessage: async () => 'different' }), /missing_pack_receipt/);
    const reply = remoteJid => ({ key: { remoteJid, id: 'request', fromMe: false, participant: '123@lid' }, message: { conversation: '做两张' } });
    const group = '123456@g.us';
    const before = uploads.length;
    for (const invalid of [undefined, reply('foreign@g.us'), { key: { ...reply(group).key, participant: undefined } }])
      await assert.rejects(amadeusRelayStickerPack(socket, group, pack, id, baileys, invalid), /invalid_sticker_pack/);
    assert.equal(uploads.length, before);
    const boundary = globalThis.__amadeusDeliveryBoundaryV2_20260930;
    globalThis.__amadeusDeliveryBoundaryV2_20260930 = { mainStickerGroup: jid => jid === group };
    try {
      await assert.rejects(amadeusRelayStickerPack(socket, '123457@g.us', pack, id, baileys, undefined, true), /invalid_sticker_pack/);
      const sent = await amadeusRelayStickerPack({ ...socket, async relayMessage(to, message, options) {
        assert.equal(to, group);
        ev.emit('messages.update', [{ key: { id, fromMe: true }, update: { status: 3 } }]);
        return options.messageId;
      } }, group, pack, id, baileys, undefined, true);
      assert.equal(sent.packDelivered, true);
    } finally { globalThis.__amadeusDeliveryBoundaryV2_20260930 = boundary; }
    for (const target of [group, jid, '1234567@lid']) {
      const quoted = reply(target);
      const result = await amadeusRelayStickerPack({ ...socket, async relayMessage(to, content, options) {
        assert.equal(to, target);
        assert.equal(options.messageId, id);
        assert.equal(content.stickerPackMessage.stickers.length, 2);
        assert.equal(ev.listenerCount('messages.update'), 0);
        return id;
      } }, target, pack, id, { ...baileys, generateWAMessageFromContent(to, message, options) {
        assert.equal(options.quoted, quoted);
        return baileys.generateWAMessageFromContent(to, message, options);
      } }, quoted);
      assert.equal(result.key.id, id);
      assert.equal(result.key.remoteJid, target);
    }
    assert.equal(ev.listenerCount('messages.update'), 0);
    assert.deepEqual(await readdir(root), []);
    console.log('WHATSAPP_OWNER_STICKER_PACK=passed');
  } finally { await rm(root, { recursive: true, force: true }); }
}
{
  const node = functionNode('amadeusWrappedEdit', transformed);
  const source = transformed.slice(node.start, node.end).replace("await import('baileys')", 'lib');
  const wrap = vm.runInNewContext(source + '\namadeusWrappedEdit', { lib: {
    generateMessageIDV2: () => 'edit-id',
    generateWAMessage: async (jid, body, opts) => ({ key: { id: opts.messageId },
      message: { protocolMessage: { key: body.edit, editedMessage: { conversation: body.text } }, messageContextInfo: { sample: true } } }),
  }});
  const jid = 'peer@s.whatsapp.net';
  const content = { text: '00:20', edit: { remoteJid: jid, id: 'first', fromMe: true } };
  let calls = 0;
  const sock = { user: { id: 'bot' }, async relayMessage(to, message, opts) {
    calls++;
    assert.equal(to, jid);
    assert.equal(opts.additionalAttributes.edit, '1');
    assert.equal(message.protocolMessage, undefined);
    assert.equal(message.messageContextInfo.sample, true);
    assert.equal(message.editedMessage.message.protocolMessage.key.id, 'first');
    assert.equal(message.editedMessage.message.protocolMessage.editedMessage.conversation, '00:20');
    return opts.messageId;
  }};
  assert.equal((await wrap(sock, jid, content)).key.id, 'edit-id');
  await assert.rejects(wrap(sock, 'group@g.us', content), /invalid_wrapped_edit/);
  await assert.rejects(wrap(sock, jid, { ...content, edit: { ...content.edit, fromMe: false } }), /invalid_wrapped_edit/);
  await assert.rejects(wrap({ ...sock, relayMessage: async () => undefined }, jid, content), /missing_receipt/);
  assert.equal(calls, 1);
  console.log('WHATSAPP_WRAPPED_OWNER_EDIT=passed');
}
const plan=scope.globalThis.createPlan(params);
// Without a status-reaction controller the text turn keeps the native composing dots.
assert.equal(plan.replyOptions.suppressTyping,false);port.start();assert.equal(counts.typing,1);assert.equal(counts.lease,0);
assert.equal(plan.delivery.observeMessageSent,true);assert.equal(typeof plan.delivery.preparePayload,'function');assert.equal(typeof plan.delivery.deliver,'function');
for(const mimeType of ['image/png','image/jpeg']){
 const bytes=Buffer.from('original lossless file '+mimeType);await port.sendDocument({bytes,mimeType,fileName:'upscale.png'});const actual=provider.at(-1);
 assert.equal(actual.document,bytes);assert.equal('image' in actual,false);assert.equal(actual.mimetype,mimeType);
}
await port.sendImage({bytes:Buffer.from('image'),mimeType:'image/png'},'same-bubble caption');assert.ok(provider.at(-1).image);assert.equal(provider.at(-1).caption,'same-bubble caption');assert.equal(provider.filter(item=>item.text).length,0,'no independent caption text send occurs');
const video = Buffer.from('local animation');
const videoReceipt = await port.sendVideo({ bytes: video, mimeType: 'video/mp4' });
assert.equal(videoReceipt.messageId, 'a');
assert.deepEqual({ ...provider.at(-1) }, { video, mimetype: 'video/mp4', gifPlayback: true });
await port.sendVideo({ bytes:video, gifPlayback:false });
assert.equal(provider.at(-1).gifPlayback, false);
await port.sendVideo({ bytes: video, mimeType: 'video/mp4' }, '这只猫在挥手！');
assert.deepEqual({ ...provider.at(-1) }, { video, mimetype: 'video/mp4', gifPlayback: true, caption: '这只猫在挥手！' });
assert.equal(provider.filter(item => item.text).length, 0);
await port.sendText('typed text');assert.deepEqual(provider.at(-1),{text:'typed text'});
await assert.rejects(port.sendText('[[control]]\nNO_REPLY'),/protocol_text_rejected/u);
await port.sendVoice({audio:Buffer.from('audio'),mimeType:'audio/mpeg'});assert.equal(provider.at(-1).ptt,true);
const waveform = Uint8Array.from({ length: 64 }, (_, i) => i);
await port.sendVoice({audio:Buffer.from('audio'),mimeType:'audio/ogg; codecs=opus',waveform});assert.equal(provider.at(-1).waveform,waveform);assert.equal(provider.at(-1).ptt,true);
await port.sendReaction('😂');assert.deepEqual(reactions.at(-1).slice(0,3),['chat','m','😂']);assert.equal(reactions.at(-1)[3].fromMe,false);assert.equal('participant' in reactions.at(-1)[3],false);
// Staged status reactions end on the contextual emoji: never ✅ and never a
// 👀 restore, in either order of reply-reaction vs dispatch finalize.
{
 const { createStatusReactionController } = await import(createRequire(host+'/package.json').resolve('openclaw/plugin-sdk/channel-feedback'));
 const statusNode=acornParse(transformed).body.find(item=>item.type==='FunctionDeclaration'&&item.id?.name==='createWhatsAppStatusReactionController');
 const wire=[];
 const statusScope={createStatusReactionController,logVerbose:()=>{},
  sendReactionWhatsApp:async(chat,id,emoji,options)=>{wire.push({chat,id,emoji,options});},
  resolveWhatsAppReactionEligibility:async()=>({status:'enabled',chatId:'g@g.us',messageId:'gm',emoji:'👀',reactionOptions:{fromMe:false,participant:'p@s.whatsapp.net'}})};
 const planReaction=scope.sendReactionWhatsApp;scope.sendReactionWhatsApp=statusScope.sendReactionWhatsApp;
 const createStatus=vm.runInNewContext(`${transformed.slice(statusNode.start,statusNode.end)}; createWhatsAppStatusReactionController`,statusScope);
 const statusArgs={msg:{event:{id:'gm'}},cfg:{messages:{statusReactions:{enabled:true}}}};
 assert.equal(await createStatus({...statusArgs,cfg:{}}),null,'disabled config keeps the native path');
 mock.timers.enable({apis:['setTimeout']});
 try {
  const ctl=await createStatus(statusArgs);
  const advance=async ms=>{mock.timers.tick(ms);await new Promise(resolve=>setImmediate(resolve));};
  ctl.setQueued();await advance(0);
  ctl.setThinking();await advance(700);
  await advance(9300);await advance(20000);
  assert.deepEqual(wire.map(item=>item.emoji),['👀','🧠'],'idle thinking keeps its reaction at 10s and 30s');
  ctl.setTool('web_search');await advance(700);await advance(31000);
  assert.deepEqual(wire.map(item=>item.emoji),['👀','🧠','🔎'],'tool progress survives both stall timers');
  const config=JSON.parse(await readFile(new URL('../integrations/openclaw/openclaw.json.example',import.meta.url),'utf8'));
  assert.equal(config.agents.defaults.compaction.model,'nine_router/cx/gpt-6-luna');
  assert.ok(config.models.providers.nine_router.models.some(m=>m.id==='cx/gpt-6-luna' && m.reasoning===false));
  const loadCore=file=>readFile(host+'/dist/'+file,'utf8');
  const runner=patchCompactionStatus('runner',patchCoreSource(await loadCore(compactionPins.runner[0])));
  const command=patchCompactionStatus('command',await loadCore(compactionPins.command[0]));
  acornParse(runner); acornParse(command);
  assert.throws(()=>patchCompactionStatus('runner',runner),/unexpected compaction module/);
  const opts=scope.globalThis.createPlan({...params,statusReactionController:ctl}).replyOptions;
  const preflight=vm.runInNewContext(runner.slice(runner.lastIndexOf('function amadeusPreflight('))+';amadeusPreflight',{
    async runSessionCompactionIfNeeded(input){
      if(input.skip)return 'skip';
      input.onCompactionStart();
      await advance(0);await advance(700);await advance(31000);
      if(input.fail)throw Error('aborted');
      return 'summary';
    }
  });
  let phases=0;
  const input={followupRun:{originatingChannel:'whatsapp'},onCompactionStart(){phases++;}};
  assert.equal(await preflight(opts,{...input,skip:true}),'skip');
  await preflight(opts,{...input,isHeartbeat:true});
  await preflight(opts,{...input,followupRun:{originatingChannel:'other'}});
  assert.equal(wire.length,3);
  assert.equal(await preflight(opts,input),'summary');await advance(700);
  assert.deepEqual(wire.slice(3).map(row=>row.emoji),['🗜️','🧠']);
  await assert.rejects(preflight(opts,{...input,fail:true}),/aborted/);await advance(700);
  assert.equal(phases,4);
  assert.deepEqual(wire.slice(5).map(row=>row.emoji),['🗜️','🧠']);
  const manual=vm.runInNewContext(command.slice(command.lastIndexOf('async function withWhatsAppCompaction('))+';withWhatsAppCompaction');
  await manual(opts,async start=>{start();await advance(0);await advance(700);});await advance(700);
  assert.deepEqual(wire.slice(7).map(row=>row.emoji),['🗜️','🧠']);
  console.log('WHATSAPP_COMPACTION_REACTIONS=passed');
  await ctl.clear();
  assert.equal(wire.at(-1).emoji,'','explicit clearing still works');
 } finally { mock.timers.reset(); }
 const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));
 const run=async(order)=>{
  wire.length=0;const ctl=await createStatus(statusArgs);assert.equal(typeof ctl.finishWithContextual,'function');
  ctl.setQueued();const plan=scope.globalThis.createPlan({...params,statusReactionController:ctl});const statusPort=port;
  assert.equal(plan.replyOptions.allowToolLifecycleWhenProgressHidden, true, 'tool lifecycle must fire while WhatsApp text progress stays hidden');
  // Option A: reactions are the only progress indicator on text turns.
  assert.equal(plan.replyOptions.suppressTyping,true);const typingBefore=counts.typing;statusPort.start();assert.equal(counts.typing,typingBefore,'status reactions suppress the composing dots');
  const leaseBefore=counts.lease;scope.globalThis.createPlan({...params,inbound:{...params.inbound,media:[{kind:'audio'}]},statusReactionController:ctl});port.start();assert.equal(counts.lease,leaseBefore+1,'voice turns keep the composing lease');port=statusPort;
  plan.afterRecord();await sleep(800);await plan.replyOptions.onToolStart({name:'web_search'});await sleep(800);
  let react;
  if(order==='react-first'){react=statusPort.sendReaction('😂');plan.finalize({});}
  else if(order==='finalize-first'){plan.finalize({});react=statusPort.sendReaction('😂');}
  else plan.finalize({});
  await react;await sleep(order==='none'?1800:0);
  return wire.map(item=>item.emoji);
 };
 for(const order of ['react-first','finalize-first']){
  const seen=await run(order);
  assert.equal(seen[0],'👀');assert.ok(seen.includes('🧠'),`thinking stage shown (${order}): ${seen}`);
  assert.ok(seen.includes('🔎')||seen.includes('🌐'),`web_search tool stage shown (${order}): ${seen}`);
  assert.equal(seen.at(-1),'😂',`final reaction is contextual (${order}): ${seen}`);
  if(order==='react-first') assert.equal(seen.includes('✅'),false,`no done flash: ${seen}`);
  if(order==='react-first') assert.ok(wire.every(item=>item.chat==='g@g.us'&&item.id==='gm'&&item.options.participant==='p@s.whatsapp.net'),'group key carries participant');
  else assert.deepEqual(seen.slice(-3),['✅','👀','😂'],'late reaction lands strictly after the native restore');
 }
 const plain=await run('none');assert.deepEqual(plain.slice(-2),['✅','👀'],'no contextual emoji keeps native done/restore');
 for(const [icon,terminalEmoji] of [['🎨','✅'],['🎨','❌'],['✂️','✅']]){
  wire.length=0;const ctl=await createStatus(statusArgs);const plan=scope.globalThis.createPlan({...params,statusReactionController:ctl});const imagePort=port;
  plan.afterRecord();await sleep(800);await imagePort.beginImageStatus(icon==='🎨'?undefined:icon);
  plan.finalize({});await imagePort.sendReaction('😡');await imagePort.endImageStatus(terminalEmoji);
  const seen=wire.map(item=>item.emoji),start=seen.lastIndexOf(icon);
  assert.ok(start>=0,`image generation reaction appears (${terminalEmoji}): ${seen}`);
  assert.deepEqual(seen.slice(-2),[icon,terminalEmoji],`image reaction settles only after its terminal outcome: ${seen}`);
  assert.equal(seen.includes('😡'),false,'contextual model reactions cannot override image status');
  if(terminalEmoji==='❌') assert.equal(seen.slice(start+1).includes('✅'),false,'failed image generation never shows success');
 }
 {
  wire.length=0;
  const ctl=await createStatus(statusArgs);
  const plan=scope.globalThis.createPlan({...params,statusReactionController:ctl});
  const creator=port;
  await ctl.setQueued();
  await creator.beginImageStatus('');
  plan.finalize({});
  await creator.sendReaction('😼');
  assert.equal(wire.at(-1)?.emoji,'','delegator clears its own status without another reaction');
 }
 scope.sendReactionWhatsApp=planReaction;
 console.log('WHATSAPP_STATUS_REACTION_CONTEXTUAL_TERMINAL=passed');
}
// A user turn never ends in silence: a completed run with no queued reply (NO_REPLY / empty) sends a
// short text fallback and ends ✅; ❌ is only for failed runs or when not even the fallback reached the user.
{
 const { createStatusReactionController } = await import(createRequire(host+'/package.json').resolve('openclaw/plugin-sdk/channel-feedback'));
 const ctl=createStatusReactionController({enabled:true,adapter:{setReaction:async()=>{}},initialEmoji:'👀'});
 const settle=async(visible,terminal,p=params)=>{hooks.visible=visible;hooks.terminal=terminal;hooks.outcomes.length=0;const before=provider.length;
  const returned=scope.globalThis.createPlan({...p,statusReactionController:ctl}).finalize({});
  for(let i=0;i<20&&!hooks.outcomes.length;i++) await new Promise(resolve=>setTimeout(resolve,0));
  return {outcome:hooks.outcomes[0],returned,sent:provider.slice(before).map(item=>item.text)};};
 const silent=await settle(false,'completed');
 assert.equal(silent.outcome,'done','completed-with-fallback ends as done');
 assert.equal(silent.returned,true,'a fallback reply counts as a reply');
 assert.equal(silent.sent.length,1,'NO_REPLY / empty completion must send a visible text');assert.match(silent.sent[0],/\S/u);
 const delivered=await settle(true,'completed');assert.equal(delivered.outcome,'done');assert.deepEqual(delivered.sent,[],'a delivered reply gets no fallback');
 const failedAfterDelivery=await settle(true,'failed');assert.equal(failedAfterDelivery.outcome,'error');assert.deepEqual(failedAfterDelivery.sent,[]);
 const failed=await settle(false,'failed');assert.equal(failed.outcome,'error');assert.equal(failed.sent.length,1,'a failed run also tells the user in text');
 const unknown=await settle(false,undefined);assert.equal(unknown.outcome,'error','unknown outcome with nothing delivered stays an error');assert.equal(unknown.sent.length,1);
 const rejected=await settle(false,'completed',{...params,transport:{...params.transport,reply:async()=>{throw new Error('send failed');}}});
 assert.equal(rejected.outcome,'error','nothing reached the user (fallback send failed) is the only silent-completion error');
 hooks.visible=true;hooks.terminal='completed';scope.globalThis.createPlan(params);// restore the shared port for the transport checks below
 console.log('WHATSAPP_NO_DELIBERATE_SILENCE_FALLBACK=passed');
}
params.transport.sendMedia=async()=>{throw new Error('document rejected');};await assert.rejects(port.sendDocument({bytes:Buffer.from('document'),mimeType:'image/png',fileName:'file.png'}));
{
  const events = [];
  const turn = { active: true, sending() { events.push('sending'); }, checkpoint() { events.push('checkpoint'); }, delivered() { events.push('delivered'); } };
  const media = [{ path: '/media/inbound/ref.png', contentType: 'image/png' }, { path: '/ignore.pdf', kind: 'document' }];
  scope.globalThis.createPlan({ ...params, amadeusTurn: turn, inbound: { ...params.inbound, media },
    transport: { ...params.transport, sendMedia: async () => ({ providerAccepted: true, messageId: 'v' }) } });
  assert.deepEqual([...port.referenceImages], ['/media/inbound/ref.png']);
  await port.sendText('马上开画。', true);
  assert.deepEqual(events, [], 'progress cannot consume the final delivery lease');
  port.checkpoint({runId:'animation'});
  await port.sendVideo({bytes:video}, '挥爪');
  port.delivered();
  assert.deepEqual(events, ['checkpoint','sending','delivered']);
}
scope.globalThis.__amadeusDeliveryBoundaryV2_20260930=undefined;assert.throws(()=>scope.globalThis.createPlan(params),/unavailable/u);
console.log('DELIVERY_BOUNDARY_PINNED_AST_AND_PROVIDER_CONTRACT=passed');
