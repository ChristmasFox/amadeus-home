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
