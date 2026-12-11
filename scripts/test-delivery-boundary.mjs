#!/usr/bin/env node
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname } from 'node:path';
import vm from 'node:vm';
import { patchWhatsAppSource, patchWhatsAppIngressQueueSource } from './patch-openclaw-whatsapp-voice-lifecycle.mjs';
import { installSource, upstream, boundaryHookKeys, verifyLiveSource } from '../integrations/openclaw/delivery-boundary/install.mjs';
import { CORE_PIN as IMAGE_COMPLETION_PIN, assertPinnedCoreVersion, installCoreCompletionSource } from '../integrations/openclaw/delivery-boundary/core-completion.mjs';
const require = createRequire(new URL('../plugins/amadeus/package.json', import.meta.url));
const host = dirname(dirname(dirname(require.resolve('openclaw/plugin-sdk/core'))));
const original = process.env.AMADEUS_WHATSAPP_UPSTREAM_MODULE ? await readFile(process.env.AMADEUS_WHATSAPP_UPSTREAM_MODULE,'utf8') : await upstream(process.env.AMADEUS_WHATSAPP_ARCHIVE);
const template = await readFile(new URL('../integrations/openclaw/delivery-boundary/whatsapp-plan.js', import.meta.url),'utf8');
const statusTemplate = await readFile(new URL('../integrations/openclaw/delivery-boundary/whatsapp-status-reaction.js', import.meta.url),'utf8');
const acorn=createRequire(host+'/package.json')('acorn');
function acornParse(source){return acorn.parse(source,{ecmaVersion:'latest',sourceType:'module'});}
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
await startedHandler({toolName:'image_generate',handle,message:'OpenClaw internal started receipt',callback:async message=>{callbackText=message;},onFailure(){}});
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
const withLifecycle = patchWhatsAppIngressQueueSource(patchWhatsAppSource(transformed));
assert.equal(acornParse(withLifecycle).type, 'Program');

assert.throws(()=>installSource(original+'\n',template,host),/digest_mismatch/u);
const node=acorn.parse(transformed,{ecmaVersion:'latest',sourceType:'module'}).body.find(node=>node.type==='FunctionDeclaration'&&node.id?.name==='createWhatsAppReplyPlan');
const body=transformed.slice(node.start,node.end);
assert.equal(body.includes('mediaOnlyCoalescer'),false);
assert.equal(body.includes('mediaUrls'),false);
assert.equal(body.includes('JSON.parse'),false);
const hooks={visible:true,terminal:'completed',outcomes:[]};const provider=[];let port;const counts={typing:0,lease:0};
const scope={globalThis:{__amadeusDeliveryBoundaryV2_20260930:{version:2,encodeWhatsAppGif:async bytes=>Buffer.concat([Buffer.from('mp4:'),bytes]),createWhatsAppPlan(input){port=input;return {replyOptions:{},dispatcherOptions:{},finalize:()=>hooks.visible,delivery:{observeMessageSent:true,preparePayload:async()=>null,durable:()=>false,deliver:async()=>({visibleReplySent:false})}};}}},
 readAgentRunTerminalOutcome:()=>hooks.terminal,finalizeWhatsAppStatusReaction:async({controller,outcome})=>{hooks.outcomes.push(outcome);if(outcome==='done')await controller.setDone();else await controller.setError();await controller.restoreInitial();},
 buildQuotedMessageOptions:params=>params,listWhatsAppSendResultMessageIds:result=>[result.messageId],markdownToWhatsAppChunks:text=>[text],resolveTextChunkLimit:()=>4000,resolveMarkdownTableMode$1:()=> 'code',resolveChunkMode:()=> 'length',
 resolveWhatsAppInboundReplyPolicy:()=>({suppressTyping:false,disableBlockStreaming:false}),resolveChannelStreamingBlockEnabled:()=>false,
 startAmadeusVoiceReplyLease:()=>{counts.lease++;return {};},startAmadeusWhatsAppTypingIndicator:()=>{counts.typing++;return ()=>{};},closeAmadeusVoiceReplyLeaseForTurn:()=>{},
 prepareWhatsAppOutboundMedia:async media=>({buffer:media.buffer,mimetype:'audio/ogg; codecs=opus'}),
 sendReactionWhatsApp:async(...args)=>{reactions.push(args);}};
const reactions=[];
vm.runInNewContext(body+'\nglobalThis.createPlan=createWhatsAppReplyPlan;',scope);
const params={route:{sessionKey:'s',accountId:'secondary'},cfg:{},inbound:{event:{id:'m'},conversation:{id:'chat'},media:[]},transport:{chatJid:'chat',reply:async text=>{provider.push({text});return{providerAccepted:true,messageId:'t'};},sendMedia:async payload=>{provider.push(payload);return{providerAccepted:true,messageId:'a'};}}};
const plan=scope.globalThis.createPlan(params);
// Without a status-reaction controller the text turn keeps the native composing dots.
assert.equal(plan.replyOptions.suppressTyping,false);port.start();assert.equal(counts.typing,1);assert.equal(counts.lease,0);
assert.equal(plan.delivery.observeMessageSent,true);assert.equal(typeof plan.delivery.preparePayload,'function');assert.equal(typeof plan.delivery.deliver,'function');
for(const mimeType of ['image/png','image/jpeg']){
 const bytes=Buffer.from('original lossless file '+mimeType);await port.sendDocument({bytes,mimeType,fileName:'upscale.png'});const actual=provider.at(-1);
 assert.equal(actual.document,bytes);assert.equal('image' in actual,false);assert.equal(actual.mimetype,mimeType);
}
await port.sendImage({bytes:Buffer.from('image'),mimeType:'image/png'},'same-bubble caption');assert.ok(provider.at(-1).image);assert.equal(provider.at(-1).caption,'same-bubble caption');assert.equal(provider.filter(item=>item.text).length,0,'no independent caption text send occurs');
await port.sendImage({bytes:Buffer.from('gif'),mimeType:'image/gif'},'loop caption');
assert.equal(provider.at(-1).video.toString(),'mp4:gif');
assert.equal(provider.at(-1).mimetype,'video/mp4');
assert.equal(provider.at(-1).gifPlayback,true);
assert.equal(provider.at(-1).caption,'loop caption');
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
 for(const terminalEmoji of ['✅','❌']){
  wire.length=0;const ctl=await createStatus(statusArgs);const plan=scope.globalThis.createPlan({...params,statusReactionController:ctl});const imagePort=port;
  plan.afterRecord();await sleep(800);await imagePort.beginImageStatus();
  plan.finalize({});await imagePort.sendReaction('😡');await imagePort.endImageStatus(terminalEmoji);
  const seen=wire.map(item=>item.emoji),start=seen.lastIndexOf('🎨');
  assert.ok(start>=0,`image generation reaction appears (${terminalEmoji}): ${seen}`);
  assert.deepEqual(seen.slice(-2),['🎨',terminalEmoji],`image reaction settles only after its terminal outcome: ${seen}`);
  assert.equal(seen.includes('😡'),false,'contextual model reactions cannot override image status');
  if(terminalEmoji==='❌') assert.equal(seen.slice(start+1).includes('✅'),false,'failed image generation never shows success');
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
scope.globalThis.__amadeusDeliveryBoundaryV2_20260930=undefined;assert.throws(()=>scope.globalThis.createPlan(params),/unavailable/u);
console.log('DELIVERY_BOUNDARY_PINNED_AST_AND_PROVIDER_CONTRACT=passed');
