#!/usr/bin/env node
import assert from 'node:assert/strict';import vm from 'node:vm';
import { patchWhatsAppSource,patchWhatsAppIngressQueueSource,createGroupRounds,whatsappHelpers,whatsappIngressQueueHelpers,WHATSAPP_MARKER,WHATSAPP_INGRESS_QUEUE_MARKER } from './patch-openclaw-whatsapp-voice-lifecycle.mjs';
const fixture=`function createWhatsAppReplyPlan(params) { return {}; }
		const sendComposing = async () => {
\t\t\tconst currentSock = getCurrentSock();
\t\t\tif (!currentSock) return;
\t\t\ttry {
\t\t\t\tawait assertCanSendToJid(chatJid, currentSock);
\t\t\t\tawait socketOperations.sendPresenceUpdate("composing", chatJid);
\t\t\t} catch (err) {
\t\t\t\tlogWhatsAppVerbose$1(options.verbose, \`Presence update failed: \${String(err)}\`);
\t\t\t}
\t\t};
function createWebOnMessageHandler(params) {
\t\treturn processMessage(processParams);
}
\t\t\tif (update.connection === "close") {}
\t});
\tconst didSendReply = turnResult.dispatched ? finalizeReply?.(turnResult.dispatchResult) ?? false : false;`;
const patched=patchWhatsAppIngressQueueSource(patchWhatsAppSource(fixture));assert.ok(patched.includes(WHATSAPP_MARKER));assert.ok(patched.includes(WHATSAPP_INGRESS_QUEUE_MARKER));assert.equal(patchWhatsAppIngressQueueSource(patched),patched);
assert.equal(patched.includes('JSON.parse'),false);assert.equal(patched.includes('speechText'),false);
const scope={globalThis:{},Map,Promise,setInterval,clearInterval,setTimeout,clearTimeout,Date};
vm.runInNewContext(whatsappHelpers+'\n'+whatsappIngressQueueHelpers+'\n'+createGroupRounds+'\nglobalThis.run=runAmadeusWhatsAppVoiceScopedIngress;\nglobalThis.createGroupRounds=createGroupRounds;',scope);
const calls=[];let active=0;
await Promise.all([1,2,3].map(id=>scope.globalThis.run({sessionKey:'s',messageId:String(id),isVoice:false,run:async()=>{assert.equal(++active,1);calls.push(id);await new Promise(resolve=>setTimeout(resolve,2));active--;}})));
assert.deepEqual(calls,[1,2,3]);

// Group rounds wait for an active non-round ingress turn before splicing pending backlog into one batch.
const batches=[];
const blocker=Promise.withResolvers();
const activeTurn=scope.globalThis.run({sessionKey:'s-group',messageId:'voice-0',isVoice:true,chatJid:'g@g.us',sendComposing:()=>{},run:()=>blocker.promise});
const enqueue=scope.globalThis.createGroupRounds(items=>{batches.push(Array.from(items,i=>i.msg.event.id));return 'ok';});
const p1=enqueue('g',{route:{sessionKey:'s-group',accountId:'secondary'},msg:{event:{id:'m1'},receiveOrder:1,admission:{accountId:'secondary',conversation:{id:'g@g.us'}}}},1);
await new Promise(r=>setTimeout(r,10));
const p2=enqueue('g',{route:{sessionKey:'s-group',accountId:'secondary'},msg:{event:{id:'m2'},receiveOrder:2,admission:{accountId:'secondary',conversation:{id:'g@g.us'}}}},1);
const p3=enqueue('g',{route:{sessionKey:'s-group',accountId:'secondary'},msg:{event:{id:'m3'},receiveOrder:3,admission:{accountId:'secondary',conversation:{id:'g@g.us'}}}},1);
assert.deepEqual(batches,[]);
blocker.resolve();
await activeTurn;
await Promise.all([p1,p2,p3]);
assert.deepEqual(batches,[['m1','m2','m3']]);
console.log('WHATSAPP_TRANSPORT_LIFECYCLE_ONLY=passed');

// Only a new, already seated sticker can bypass the group media window.
{
  const delays = [];
  let seat = { account: 'okabe', number: 2, sticker: true, match: { stopped: false } };
  const enqueue = vm.runInNewContext('(' + createGroupRounds + ')', {
    setTimeout: (_, ms) => delays.push(ms), clearTimeout() {}, Date: { now: () => 100 },
    __amadeusDeliveryBoundaryV2_20260930: { stickerDuel: { turn: (group, id) => group === 'room' && id === 'move' && seat } },
  })(() => {});
  const route = { accountId: 'okabe' };
  const payload = { media: { kind: 'sticker', path: '/inbound/play.webp' }, amadeusHabitatForwarded: false };
  const platform = { chatJid: 'room', senderJid: 'member', fromMe: false };
  const msg = { event: { id: 'move' }, payload, platform, admission: { accountId: 'okabe', conversation: { kind: 'group', id: 'room' } } };
  function delay(change, key = String(delays.length)) {
    enqueue(key, { route, msg: { ...msg, ...change } }, 3000);
    return delays.at(-1);
  }
  assert.equal(delay({}), 0);
  for (const other of [
    { event: { id: 'before' } }, { event: { id: 'move', isBatched: true } },
    { payload: { ...payload, amadeusHabitatForwarded: true } }, { payload: { ...payload, albumId: 'album' } },
    { payload: { ...payload, mediaList: [payload.media, payload.media] } }, { payload: { ...payload, media: { ...payload.media, kind: 'image' } } },
    { platform: { ...platform, fromMe: true } }, { platform: { ...platform, chatJid: 'other' } },
  ]) assert.equal(delay(other), 3000);
  assert.equal(delay({ payload: {} }, 'mixed'), 3000);
  assert.equal(delay({}, 'mixed'), 3000);
  for (const change of [{ account: 'mayuri' }, { sticker: false }, { number: 0 }, { match: { stopped: true } }]) {
    const original = seat;
    seat = { ...original, ...change };
    assert.equal(delay({}), 3000);
    seat = original;
  }
}
console.log('WHATSAPP_SEATED_STICKER_WINDOW=passed');
