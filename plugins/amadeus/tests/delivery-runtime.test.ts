import { library } from '../src/theater-library.js';
import { TEST_GROUP_IDS } from '../src/thinking-level.js';
import test from 'node:test';import assert from 'node:assert/strict';
import {createServer} from 'node:http';import {mkdtemp,mkdir,writeFile,rm,realpath} from 'node:fs/promises';import {tmpdir} from 'node:os';import {join} from 'node:path';import {createHash} from 'node:crypto';
import type {OpenClawPluginApi,OpenClawPluginToolContext} from 'openclaw/plugin-sdk/core';
import {registerImageAssets,explicitUpscaleScale,explicitUpscaleResolution} from '../src/image-assets.js';import {registerVoiceReplyPrompt} from '../src/voice-reply-prompt.js';import {DELIVERY_BOUNDARY_GLOBAL,registerDeliveryBoundary,type WhatsAppDeliveryPort} from '../src/delivery-boundary.js';import {settleTelegramDelivery} from '../src/telegram-runtime.js';import {createAttachmentPart,createDeliveryEnvelope} from '../src/delivery-envelope.js';import {INVALID_STRUCTURED_OUTPUT_MESSAGE} from '../src/delivery-decoder.js';

test('explicit multiplier is a bounded parameter constraint, not a 4K resolution guess',()=>{
 assert.equal(explicitUpscaleScale('把刚才私聊的图超分 4x'),4);
 assert.equal(explicitUpscaleScale('不写倍率，默认超分'),undefined);
 assert.equal(explicitUpscaleScale('请做4倍超分'),4);
 assert.equal(explicitUpscaleScale('超分两倍'),2);
 assert.equal(explicitUpscaleScale('做4K长边'),undefined);
 assert.equal(explicitUpscaleScale('比较2x和4x'),undefined);
 assert.equal(explicitUpscaleResolution('做4K长边'),'4k');
 assert.equal(explicitUpscaleResolution('超分 2x'),undefined);
});

let taskCounter=1;
for(const [mimeType,source] of [['image/png','upscale'],['image/jpeg','upscale'],['image/png','upscale2'],['image/png','generate'],['image/png','upscale4'],['image/png','upscale-invalid-target'],['image/png','completion'],['image/png','completion-second-registry'],['image/png','completion-fallback'],['image/jpeg','provider-fallback'],['image/png','caption-omitted'],['image/png','caption-malformed'],['image/png','caption-error'],['image/png','attachment-failure'],['image/png','failure']] as const) test(`real hook chain ${source} ${mimeType} -> one typed provider primitive`,async()=>{
 const root=await mkdtemp(join(tmpdir(),'delivery-runtime-'));await mkdir(join(root,'derived'));
 const bytes=mimeType==='image/png'?Buffer.from([137,80,78,71,13,10,26,10,0,0,0,13,73,72,68,82,0,0,0,1,0,0,0,1]):Buffer.from([255,216,255,224,0,16,1,2,3,4]);
 const id=`img_${(mimeType==='image/png'?'a':'b').repeat(32)}`;const asset={imageId:id,storageKey:'derived/asset.bin',mimeType,width:1,height:1,byteSize:bytes.length,sha256:createHash('sha256').update(bytes).digest('hex'),status:'ready'};
 const requests:Array<{path:string;body:unknown}>=[];
 const server=createServer(async(req,res)=>{let body='';for await(const chunk of req)body+=chunk;requests.push({path:req.url!,body:req.url==='/v1/assets/import'?'binary':body?JSON.parse(body):undefined});res.setHeader('Content-Type','application/json');res.end(JSON.stringify({status:'ok',asset}));});
 await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));const port=(server.address() as {port:number}).port;
 try{
  await writeFile(join(root,'derived/asset.bin'),bytes);await writeFile(join(root,'token'),'test-only');await writeFile(join(root,'native-generated.bin'),bytes);
  const hooks=new Map<string,Array<(...args:any[])=>any>>();const tools=new Map<string,(ctx:OpenClawPluginToolContext)=>any>();
  const api={rootDir:new URL('../',import.meta.url).pathname,config:{},pluginConfig:{imageAssetServiceBaseUrl:`http://127.0.0.1:${port}`,imageAssetServiceTokenFile:join(root,'token'),imageAssetContainerRoot:root},logger:{info(){},warn(){}},on(name:string,fn:(...args:any[])=>any){hooks.set(name,[...(hooks.get(name)??[]),fn]);},registerTool(factory:any,options:{name:string}){tools.set(options.name,factory);}} as unknown as OpenClawPluginApi;
  const captionInputs:any[]=[];const lifecycleInputs:any[]=[];
  registerVoiceReplyPrompt(api,{captionEnricher:async input=>{captionInputs.push(input);if(source==='caption-error')throw new Error('raw model provider error');if(source==='caption-omitted')return {};return source==='caption-malformed'?{caption:'{"caption":"raw caption protocol"}'}:{caption:`Kurisu caption for ${input.mimeType}`};},lifecycleMessageEnricher:async input=>{lifecycleInputs.push(input);return input.kind==='accepted'?'生成を始めたわ。':'生成に失敗したわ。';}});registerImageAssets(api);
  // OpenClaw registers the plugin once per registry; the WhatsApp plan uses the latest global boundary while completion hooks may belong to an earlier registration.
  const laterHooks=new Map<string,Array<(...args:any[])=>any>>();
  if(source==='completion-second-registry')registerVoiceReplyPrompt({...api,on(name:string,fn:(...args:any[])=>any){laterHooks.set(name,[...(laterHooks.get(name)??[]),fn]);}} as unknown as OpenClawPluginApi,{captionEnricher:async()=>({}),lifecycleMessageEnricher:async input=>{lifecycleInputs.push(input);return input.kind==='accepted'?'生成を始めたわ。':'生成に失敗したわ。';}});
  const boundary=(globalThis as Record<string,unknown>)[DELIVERY_BOUNDARY_GLOBAL] as {afterWhatsAppCaption<T>(key:string, dispatch:()=>Promise<T>):Promise<T>;acceptImageGeneration(input:any):Promise<void>;failImageGeneration(input:any):Promise<void>;completeImageGeneration(input:any):Promise<any>;finishImageGeneration(input:any):Promise<void>;createWhatsAppPlan(port:WhatsAppDeliveryPort):any};const sends:Array<{kind:string;bytes?:Buffer;text?:string;caption?:string}>=[];
  const sessionKey=`runtime-${source}-${mimeType}`;const taskId=`00000000-0000-4000-8000-${String(taskCounter++).padStart(12,'0')}`;const runId=`run-${sessionKey}`;
  const inboundBody=source==='upscale2'?'请把刚才的图超分 2x':source==='upscale4'?'请把刚才的图超分 4x':source.startsWith('upscale')?'请把刚才的图超分':'请用中文生成一只戴宇航员头盔的橘猫。';
  const lifecycleInput={taskId,sessionKey,requesterAgentId:'main',channel:'whatsapp',accountId:'secondary',conversationId:'chat',requestContext:'a bounded original image request'};
  const expectedRequestContext=`Original user request: ${inboundBody} | Image prompt: ${lifecycleInput.requestContext}`;
  const imageStatuses:string[]=[];
  const plan=boundary.createWhatsAppPlan({sessionKey,accountId:'secondary',conversationId:'chat',messageId:'inbound',inboundVoice:false,start(){},stop(){},beginImageStatus:async()=>{imageStatuses.push('🎨');},endImageStatus:async emoji=>{imageStatuses.push(emoji);},sendText:async text=>{sends.push({kind:'text',text});return{messageId:'text-id'};},sendVoice:async()=>{throw new Error('unexpected voice');},sendImage:async(asset,caption)=>{sends.push({kind:'image',bytes:asset.bytes,...(caption?{caption}:{})});return{messageId:'image-id'};},sendDocument:async asset=>{sends.push({kind:'document',bytes:asset.bytes});return{messageId:'document-id'};}});
  assert.equal(plan.delivery.observeMessageSent,true);
  plan.replyOptions.onAgentRunStart(runId);
  for(const hook of hooks.get('before_prompt_build')??[])hook({}, {runId,sessionKey,channel:'whatsapp'});
  for(const hook of hooks.get('before_dispatch')??[])hook({channel:'whatsapp',sessionKey,body:inboundBody}, {channelId:'whatsapp',sessionKey,conversationId:'chat',messageId:'inbound',replyToId:'old-image'});
  for(const hook of laterHooks.get('before_dispatch')??[])hook({channel:'whatsapp',sessionKey,body:inboundBody}, {channelId:'whatsapp',sessionKey,conversationId:'chat',messageId:'inbound',replyToId:'old-image'});
  let result:unknown;
  if(source==='upscale'||source==='upscale2'||source==='upscale4'){
    const tool=tools.get('amadeus_image_upscale')!({sessionKey,messageChannel:'whatsapp'} as OpenClawPluginToolContext);
    result=await tool.execute('tool-id',{target:{imageId:`img_${'c'.repeat(32)}`},scale:4,mode:'anime',resolution:'4k'},undefined);
    const details=(result as any).details;assert.equal(details.deliveryAttachment.disposition,'document');assert.equal(details.mediaUrls,undefined);assert.equal(details.storageKey,undefined);
    const request=requests.find(request=>request.path==='/v1/upscale')!.body as any;assert.equal(request.replyMessageId,'old-image');assert.equal(request.scale,source==='upscale4'?4:2, 'explicit 4x remains available while model-supplied 4x cannot override the 2x default');assert.equal(request.resolution,undefined, 'model-supplied resolution must not cap a plain multiplier request');assert.equal(request.imageId,`img_${'c'.repeat(32)}`);
  }else if(source==='upscale-invalid-target'){
    const tool=tools.get('amadeus_image_upscale')!({sessionKey,messageChannel:'whatsapp'} as OpenClawPluginToolContext);
    result=await tool.execute('tool-id',{target:{imageId:'/home/node/.openclaw/workspace/media/inbound/input.png'},resolution:'4k'},undefined);
    const request=requests.find(request=>request.path==='/v1/upscale')!.body as any;assert.equal(request.imageId,undefined);assert.equal(request.conversationId,'chat');assert.equal(request.replyMessageId,'old-image');assert.equal(request.scale,2);
  }else if(source==='completion'||source==='completion-second-registry'||source==='completion-fallback'||source==='provider-fallback'||source==='caption-omitted'||source==='caption-malformed'||source==='caption-error'||source==='attachment-failure'||source==='failure') result={content:[{type:'text',text:'Background task started (async=true)'}],details:{async:true}};
  else result={details:{paths:[join(root,'native-generated.bin')],attachments:[{path:join(root,'native-generated.bin'),mimeType}]},content:[{type:'text',text:'tool result text is not an image authority'}]};
  const detached=source==='completion'||source==='completion-second-registry'||source==='completion-fallback'||source==='provider-fallback'||source==='caption-omitted'||source==='caption-malformed'||source==='caption-error'||source==='attachment-failure'||source==='failure';
  const jobs=detached?[]:(hooks.get('after_tool_call')??[]).map(hook=>hook({toolName:source==='generate'?'image_generate':'amadeus_image_upscale',runId,result},{runId,sessionKey,toolName:source,channelId:'whatsapp'}));
  if(detached){
    assert.equal((result as any).details.async,true);assert.equal(requests.filter(x=>x.path==='/v1/assets/import').length,0);assert.equal(sends.length,0);
    if(source==='attachment-failure'){
      await boundary.acceptImageGeneration(lifecycleInput);
      assert.deepEqual(imageStatuses,['🎨'],'accepted tasks show the generation reaction');
      await assert.rejects(boundary.completeImageGeneration({...lifecycleInput,attachments:[{type:'image',path:join(root,'missing-generated.bin'),mimeType}] }));
      assert.deepEqual(imageStatuses,['🎨','❌'],'asset preparation failure ends the generation reaction');
      assert.deepEqual(sends.map(x=>x.kind),['text']);assert.equal(captionInputs.length,0);assert.equal(requests.filter(x=>x.path==='/v1/assets/bind-delivery').length,0);
    }else if(source!=='failure'){
      await boundary.acceptImageGeneration(lifecycleInput);await boundary.acceptImageGeneration(lifecycleInput);
      assert.deepEqual(imageStatuses,['🎨'],'accepted notifications are idempotent');
      assert.deepEqual(sends.map(x=>x.kind),['text'],'the started receipt itself is not an accepted acknowledgement');
      assert.equal(lifecycleInputs[0]?.requestContext,expectedRequestContext);assert.equal(lifecycleInputs[0]?.requestLanguage,'chinese');
      const completionClaim=await boundary.completeImageGeneration({...lifecycleInput,...source==='completion'?{modelId:'cx/gpt-image-2.5-flare'}:{},attachments:[{type:'image',path:join(root,'native-generated.bin'),mimeType}]});
      assert.equal(completionClaim.completionImages?.[0]?.type,'image');assert.equal(completionClaim.completionImages?.[0]?.mimeType,mimeType);assert.deepEqual(Buffer.from(completionClaim.completionImages?.[0]?.data??'','base64'),bytes);
      await boundary.completeImageGeneration({...lifecycleInput,attachments:[{type:'image',path:join(root,'native-generated.bin'),mimeType}]});
      if(source==='completion-fallback') await boundary.finishImageGeneration(lifecycleInput);
      else {
      const completionRunId=`image_generate:${taskId}:ok:agent-loop`;
      plan.replyOptions.onAgentRunStart(completionRunId);
      for(const hook of hooks.get('before_prompt_build')??[])hook({}, {runId:completionRunId,sessionKey,channel:'whatsapp',inputProvenance:{kind:'inter_session',sourceTool:'image_generate',sourceSessionKey:`image_generate:${taskId}`}});
      const inbound: string[] = [];
      const waiting = boundary.afterWhatsAppCaption(sessionKey, async () => inbound.push('same'));
      await boundary.afterWhatsAppCaption(sessionKey + '-other', async () => inbound.push('other'));
      assert.deepEqual(inbound, ['other']);
      const completionWire=source==='caption-omitted'?JSON.stringify({version:2,silent:true,parts:[]}):source==='caption-malformed'||source==='caption-error'?'{"version":2,"parts":}':JSON.stringify({version:2,silent:false,parts:[{kind:'text',text:'Completion Agent caption。'}]});
      for(const hook of hooks.get('before_agent_finalize')??[])hook({runId:completionRunId,lastAssistantMessage:completionWire},{});
      const preparedCompletion=await plan.delivery.preparePayload({text:completionWire},{kind:'final'});
      assert.deepEqual(Object.keys(preparedCompletion),['channelData']);
      for(const hook of hooks.get('reply_payload_sending')??[]) {
        const hookResult=await hook({runId:completionRunId,sessionKey,channel:'whatsapp',kind:'final',payload:preparedCompletion},{});
        assert.deepEqual(hookResult,{cancel:true,reason:'delivery_settled'});
      }
      await waiting;
      assert.deepEqual(inbound, ['other', 'same']);
      }
      await boundary.failImageGeneration(lifecycleInput);
      assert.deepEqual(imageStatuses,['🎨',source==='completion-fallback'||source==='caption-omitted'||source==='caption-malformed'||source==='caption-error'?'❌':'✅'],'the terminal reaction follows the image and its available review');
      assert.deepEqual(sends.map(x=>x.kind),['text','image']);assert.equal(sends[0]?.text,'生成を始めたわ。');assert.deepEqual(sends[1]?.bytes,bytes);
      assert.equal(sends[1]?.caption,source==='completion-fallback'||source==='caption-omitted'||source==='caption-malformed'||source==='caption-error'?undefined:source==='completion'?'Completion Agent caption。（模型：cx/gpt-image-2.5-flare）':'Completion Agent caption。');assert.equal(captionInputs.length,0);
      assert.equal(requests.filter(x=>x.path==='/v1/assets/import').length,1);assert.equal(requests.filter(x=>x.path==='/v1/assets/bind-delivery').length,1);
    }else{
      await boundary.acceptImageGeneration(lifecycleInput);assert.deepEqual(imageStatuses,['🎨']);await boundary.failImageGeneration(lifecycleInput);await boundary.failImageGeneration(lifecycleInput);
      assert.deepEqual(imageStatuses,['🎨','❌'],'generation failure is terminal and idempotent');
      assert.deepEqual(sends.map(x=>x.kind),['text','text']);assert.equal(sends[0]?.text,'生成を始めたわ。');assert.equal(sends[1]?.text,'生成に失敗したわ。');assert.deepEqual(lifecycleInputs.map(({kind,taskId,agentId,sessionKey,channel,requestContext,requestLanguage})=>({kind,taskId,agentId,sessionKey,channel,requestContext,requestLanguage})),[{kind:'accepted',taskId,agentId:'main',sessionKey,channel:'whatsapp',requestContext:expectedRequestContext,requestLanguage:'chinese'},{kind:'failed',taskId,agentId:'main',sessionKey,channel:'whatsapp',requestContext:expectedRequestContext,requestLanguage:'chinese'}]);
      assert.equal(captionInputs.length,0,'generation failure never runs caption enrichment');assert.equal(requests.filter(x=>x.path==='/v1/assets/import').length,0);
    }
    return;
  }
  const wire=JSON.stringify({version:2,silent:false,parts:[{kind:'text',text:'完成。'}]});
  for(const hook of hooks.get('before_agent_finalize')??[])hook({runId,lastAssistantMessage:wire},{});
  const prepared=await plan.delivery.preparePayload({text:wire,mediaUrls:['/native/tool/result']},{kind:'final'});await Promise.all(jobs);
  assert.deepEqual(Object.keys(prepared),['channelData']);assert.equal(prepared.channelData.amadeusDelivery.parts.at(-1).disposition,source==='upscale'||source==='upscale2'||source==='upscale4'||source==='upscale-invalid-target'?'document':'inline');
  assert.equal(await plan.delivery.preparePayload({mediaUrls:['/native/tool/result']},{kind:'tool'}),null);
  await plan.delivery.deliver(prepared,{kind:'tool'});assert.equal(sends.length,0);
  await plan.delivery.deliver(prepared,{kind:'final'});await plan.delivery.deliver(prepared,{kind:'final'});
  assert.deepEqual(sends.map(send=>send.kind),['text',source==='upscale'||source==='upscale2'||source==='upscale4'||source==='upscale-invalid-target'?'document':'image']);assert.equal(sends[0]?.text,'完成。');assert.deepEqual(sends[1]?.bytes,bytes);
  const binding=requests.find(request=>request.path==='/v1/assets/bind-delivery')!.body as any;assert.equal(binding.messageId,source==='upscale'||source==='upscale2'||source==='upscale4'||source==='upscale-invalid-target'?'document-id':'image-id');assert.deepEqual(binding.assetIds,[id]);
 }finally{await new Promise<void>((resolve,reject)=>server.close(error=>error?reject(error):resolve()));await rm(root,{recursive:true,force:true});}
});
test('Telegram native text and actual Bot API document/photo primitives preserve disposition',async()=>{
 const root=await mkdtemp(join(tmpdir(),'delivery-telegram-'));await mkdir(join(root,'derived'));
 const bytes=Buffer.from([137,80,78,71,13,10,26,10,0,0,0,13,73,72,68,82,0,0,0,1,0,0,0,1]);
 const id=`img_${'f'.repeat(32)}`;const sha=createHash('sha256').update(bytes).digest('hex');
 const asset={imageId:id,storageKey:'derived/file.png',mimeType:'image/png',width:1,height:1,byteSize:bytes.length,sha256:sha,status:'ready'};
 const gatewayCalls:any[]=[];const uploads:Array<{url:string;form:FormData}>=[];const original=globalThis.fetch;
 try{
  await writeFile(join(root,'derived/file.png'),bytes);await writeFile(join(root,'token'),'test-only');
  globalThis.fetch=async(url,init)=>{
    const address=String(url);
    if(address.includes('/v1/assets/'))return new Response(JSON.stringify({asset}),{headers:{'Content-Type':'application/json'}});
    if(address.endsWith('/v1/assets/bind-delivery'))return new Response(JSON.stringify({status:'ok'}),{headers:{'Content-Type':'application/json'}});
    if(address.includes('/bot')){uploads.push({url:address,form:init?.body as FormData});return new Response(JSON.stringify({ok:true,result:{message_id:uploads.length+100}}),{headers:{'Content-Type':'application/json'}});}
    throw new Error('unexpected outbound endpoint');
  };
  const api={config:{channels:{telegram:{enabled:true,botToken:'123:test-only'}}},pluginConfig:{imageAssetServiceBaseUrl:'http://127.0.0.1:18792',imageAssetServiceTokenFile:join(root,'token'),imageAssetContainerRoot:root},runtime:{gateway:{request:async(_method:string,params:any)=>{gatewayCalls.push(params);}}},logger:{info(){},warn(){}}} as unknown as OpenClawPluginApi;
  const route={conversationId:'12345',threadId:42};
  const textEnv=createDeliveryEnvelope({runId:'telegram-text-run',deliveryId:'telegram-text-id',sessionKey:'telegram-s',channel:'telegram',origin:'external_user',silent:false,source:'agent_structured_output',parts:[{kind:'text',text:'Telegram 文本'}]});
  await settleTelegramDelivery(api,textEnv,route);assert.equal(gatewayCalls[0].message,'Telegram 文本');assert.equal(gatewayCalls[0].agentId,'main');assert.equal(gatewayCalls[0].threadId,42);assert.equal(uploads.length,0);
  for(const disposition of ['document','inline'] as const){
    const part=createAttachmentPart({assetId:id,mimeType:'image/png',fileName:'file.png',disposition,byteSize:bytes.length,sha256:sha,...(disposition==='inline'?{caption:'Telegram caption'}:{})});
    const env=createDeliveryEnvelope({runId:`telegram-${disposition}-run`,deliveryId:`telegram-${disposition}-id`,sessionKey:'telegram-s',channel:'telegram',origin:'external_user',silent:false,source:'tool_result',parts:[part]});
    await settleTelegramDelivery(api,env,route,globalThis.fetch);
  }
  assert.deepEqual(uploads.map(u=>u.url.split('/').at(-1)),['sendDocument','sendPhoto']);
  assert.equal(uploads[0]?.form.get('message_thread_id'),'42');assert.equal(uploads[1]?.form.get('caption'),'Telegram caption');
  const doc=uploads[0]?.form.get('document') as File;assert.equal(doc.name,'file.png');assert.deepEqual(Buffer.from(await doc.arrayBuffer()),bytes);
 }finally{globalThis.fetch=original;await rm(root,{recursive:true,force:true});}
});

test('Telegram accepted/failure lifecycle notices use the original native text route exactly once',async()=>{
 const gatewayCalls:any[]=[];const lifecycleInputs:any[]=[];const hooks=new Map<string,Array<(...args:any[])=>any>>();
 const api={rootDir:new URL('../',import.meta.url).pathname,config:{channels:{telegram:{enabled:true,botToken:'123:test-only'}}},pluginConfig:{},runtime:{gateway:{request:async(method:string,params:any)=>{gatewayCalls.push({method,params});}}},logger:{info(){},warn(){}},on(name:string,fn:(...args:any[])=>any){hooks.set(name,[...(hooks.get(name)??[]),fn]);}} as unknown as OpenClawPluginApi;
 registerVoiceReplyPrompt(api,{captionEnricher:async()=>{throw new Error('caption must not run for lifecycle text');},lifecycleMessageEnricher:async input=>{lifecycleInputs.push(input);return input.kind==='accepted'?'生成を始めたわ。':'画像生成に失敗したわ。';}});
 const boundary=(globalThis as Record<string,unknown>)[DELIVERY_BOUNDARY_GLOBAL] as {acceptImageGeneration(input:any):Promise<void>;failImageGeneration(input:any):Promise<void>};
 const input={taskId:'00000000-0000-4000-8000-000000000021',sessionKey:'telegram-owner-session',requesterAgentId:'main',channel:'telegram',accountId:'default',conversationId:'12345',threadId:42};
 const userRequest='请用中文生成一幅樱花季京都街景。';
 for(const hook of hooks.get('before_dispatch')??[])hook({channel:'telegram',sessionKey:input.sessionKey,body:userRequest},{channelId:'telegram',sessionKey:input.sessionKey,conversationId:input.conversationId});
 await boundary.acceptImageGeneration(input);await boundary.acceptImageGeneration(input);
 await boundary.failImageGeneration(input);await boundary.failImageGeneration(input);
 assert.deepEqual(gatewayCalls.map(call=>call.params.message),['生成を始めたわ。','画像生成に失敗したわ。']);
 assert.ok(gatewayCalls.every(call=>call.method==='send'&&call.params.threadId===42&&call.params.to==='12345'));
 assert.deepEqual(lifecycleInputs.map(({kind,taskId,agentId,sessionKey,channel,requestContext,requestLanguage})=>({kind,taskId,agentId,sessionKey,channel,requestContext,requestLanguage})),[{kind:'accepted',taskId:input.taskId,agentId:'main',sessionKey:input.sessionKey,channel:'telegram',requestContext:userRequest,requestLanguage:'chinese'},{kind:'failed',taskId:input.taskId,agentId:'main',sessionKey:input.sessionKey,channel:'telegram',requestContext:userRequest,requestLanguage:'chinese'}]);
});

test('draft inspection exposes only visible text from a text-only response', () => {
  registerVoiceReplyPrompt({ config: {}, pluginConfig: {}, on() {} } as unknown as OpenClawPluginApi);
  const boundary = (globalThis as Record<string, unknown>)[DELIVERY_BOUNDARY_GLOBAL] as { projectTextDraft(raw: string): string | undefined };
  const wire = (...parts: unknown[]) => JSON.stringify({ version: 2, silent: !parts.length, parts });
  const markup = { kind: 'text', text: '**' };
  assert.equal(boundary.projectTextDraft(wire(markup)), '**');
  assert.equal(boundary.projectTextDraft(wire({ ...markup, text: '**[react:👍]' })), '**');
  assert.equal(boundary.projectTextDraft(wire({ ...markup, text: '[react:👍]' })), undefined);
  assert.equal(boundary.projectTextDraft(wire(markup, { kind: 'text', text: '🏆' })), '**\n\n🏆');
  for (const raw of [wire(), '{"version":2', wire({ kind: 'attachment' }), wire({ ...markup, unknown: 1 }),
    wire({ kind: 'voice', speechText: '結論です。', emotion: 'soft' }, { kind: 'text', text: '中文：结论。' })]) {
    assert.equal(boundary.projectTextDraft(raw), undefined);
  }
});

test('WhatsApp final deliver bypass re-runs typed preparation and preserves internal origin', async () => {
 const hooks = new Map<string, Array<(...args: any[]) => any>>();
 const api = {
  rootDir: new URL('../', import.meta.url).pathname,
  config: {},
  pluginConfig: {},
  logger: { info() {}, warn() {} },
  on(name: string, handler: (...args: any[]) => any) { hooks.set(name, [...(hooks.get(name) ?? []), handler]); },
 } as unknown as OpenClawPluginApi;
 registerVoiceReplyPrompt(api);
 const boundary = (globalThis as Record<string, unknown>)[DELIVERY_BOUNDARY_GLOBAL] as { createWhatsAppPlan(port: WhatsAppDeliveryPort): any };
 const sent: string[] = [];
 const makePlan = (sessionKey: string) => {
  const plan = boundary.createWhatsAppPlan({
   sessionKey, accountId: 'secondary', conversationId: 'chat', messageId: `message-${sessionKey}`, inboundVoice: false,
   sendText: async (text) => { sent.push(text); return { messageId: `sent-${sessionKey}` }; },
   sendVoice: async () => ({ messageId: `voice-${sessionKey}` }),
   sendImage: async () => ({ messageId: `image-${sessionKey}` }),
   sendDocument: async () => ({ messageId: `document-${sessionKey}` }),
   start() {}, stop() {},
  });
  return plan;
 };
 const rawWire = (text: string) => JSON.stringify({ version: 2, silent: false, parts: [{ kind: 'text', text }] });

 const internalPlan = makePlan('delivery-bypass-heartbeat');
 internalPlan.replyOptions.onAgentRunStart('delivery-bypass-heartbeat-run');
 for (const hook of hooks.get('before_prompt_build') ?? []) hook({}, {
  runId: 'delivery-bypass-heartbeat-run', sessionKey: 'delivery-bypass-heartbeat', channel: 'whatsapp', trigger: 'heartbeat',
  inputProvenance: { kind: 'internal_system' },
 });
 const internal = await internalPlan.delivery.deliver({ text: '[[amadeus:reply-modality=default]]\nNO_REPLY' }, { kind: 'final' });
 assert.deepEqual(internal, { visibleReplySent: false });
 assert.deepEqual(sent, [], 'raw internal marker/sentinel text is never sent');

 const malformedMarkerPlan = makePlan('delivery-bypass-marker');
 malformedMarkerPlan.replyOptions.onAgentRunStart('delivery-bypass-marker-run');
 for (const hook of hooks.get('before_prompt_build') ?? []) hook({}, {
  runId: 'delivery-bypass-marker-run', sessionKey: 'delivery-bypass-marker', channel: 'whatsapp', inputProvenance: { kind: 'external_user' },
 });
 const marked = await malformedMarkerPlan.delivery.deliver({
  text: rawWire('[[amadeus:reply-modality=default]]\nNO_REPLY'),
 }, { kind: 'final' });
 assert.deepEqual(marked, { visibleReplySent: false });
 assert.deepEqual(sent, [], 'control-prefixed silent sentinels never reach WhatsApp');

 const normalPlan = makePlan('delivery-bypass-normal');
 normalPlan.replyOptions.onAgentRunStart('delivery-bypass-normal-run');
 for (const hook of hooks.get('before_prompt_build') ?? []) hook({}, {
  runId: 'delivery-bypass-normal-run', sessionKey: 'delivery-bypass-normal', channel: 'whatsapp', inputProvenance: { kind: 'external_user' },
 });
 const delivered = await normalPlan.delivery.deliver({ text: rawWire('正常回复。') }, { kind: 'final' });
 assert.deepEqual(delivered, { visibleReplySent: true });
 assert.deepEqual(sent, ['正常回复。'], 'direct final delivery still settles valid typed content');
});

test('new WhatsApp direct session suppresses fallback notices before delivering reply and reaction', async () => {
 const hooks = new Map<string, (...args: any[]) => any>();
 const api = { rootDir: new URL('../', import.meta.url).pathname, config: {}, pluginConfig: {}, logger: { info() {}, warn() {} }, on(name: string, fn: (...args: any[]) => any) { hooks.set(name, fn); } } as unknown as OpenClawPluginApi;
 registerVoiceReplyPrompt(api);
 const boundary = (globalThis as Record<string, unknown>)[DELIVERY_BOUNDARY_GLOBAL] as { createWhatsAppPlan(port: WhatsAppDeliveryPort): any };
 for (const [index, sessionKey] of ['agent:main:whatsapp:secondary:direct:owner', 'agent:main:whatsapp:secondary:direct:other'].entries()) {
  const sent: string[] = []; const reactions: string[] = []; const runId = `fallback-run-${index}`;
  const plan = boundary.createWhatsAppPlan({ sessionKey, accountId: 'secondary', conversationId: 'chat', messageId: `inbound-${index}`, inboundVoice: false, start() {}, stop() {}, sendText: async text => { sent.push(text); return { messageId: 'sent' }; }, sendReaction: async emoji => { reactions.push(emoji); }, sendVoice: async () => ({ messageId: 'voice' }), sendImage: async () => ({ messageId: 'image' }), sendDocument: async () => ({ messageId: 'document' }) });
  plan.replyOptions.onAgentRunStart(runId);
  hooks.get('before_prompt_build')!({}, { runId, sessionKey, channel: 'whatsapp' });
  const notice = { text: '↪️ Model Fallback: private (selected default; unavailable)', isFallbackNotice: true };
  const hookResult = await hooks.get('reply_payload_sending')!({ runId, sessionKey, channel: 'whatsapp', kind: 'final', payload: notice }, {});
  assert.equal(hookResult.cancel, true);
  assert.equal(await plan.delivery.preparePayload(notice, { kind: 'final' }), null);
  assert.deepEqual(await plan.delivery.deliver({ text: '↪️ Model Fallback cleared: default' }, { kind: 'final' }), { visibleReplySent: false });
  const wire = JSON.stringify({ version: 2, silent: false, parts: [{ kind: 'text', text: '真实回复 [react:🙄]' }] });
  const reply = await hooks.get('reply_payload_sending')!({ runId, sessionKey, channel: 'whatsapp', kind: 'final', payload: { text: wire } }, {});
  await plan.delivery.deliver(reply.payload, { kind: 'final' });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(sent, ['真实回复']); assert.deepEqual(reactions, ['🙄']);
 }
 const group = 'agent:main:whatsapp:secondary:group:group-id';
 hooks.get('before_prompt_build')!({}, { runId: 'fallback-group-run', sessionKey: group, channel: 'whatsapp' });
 const result = await hooks.get('reply_payload_sending')!({ runId: 'fallback-group-run', sessionKey: group, channel: 'whatsapp', kind: 'final', payload: { text: '↪️ Model Fallback: private (selected default; unavailable)', isFallbackNotice: true } }, {});
 assert.notEqual(result.cancel, true, 'group behavior remains unchanged');
});

test('image lifecycle recovers original request language from account-scoped conversation when task session differs', async () => {
 const hooks = new Map<string, Array<(...args: any[]) => any>>();
 const captured: any[] = [];
 const api = {
  rootDir: new URL('../', import.meta.url).pathname,
  config: {},
  pluginConfig: {},
  logger: { info() {}, warn() {} },
  on(name: string, handler: (...args: any[]) => any) { hooks.set(name, [...(hooks.get(name) ?? []), handler]); },
 } as unknown as OpenClawPluginApi;
 registerVoiceReplyPrompt(api, { lifecycleMessageEnricher: async input => { captured.push(input); return '已开始。'; } });
 const inbound = { channel: 'whatsapp', sessionKey: 'inbound-session', body: '', content: '请生成一张竖屏插画。' };
 for (const hook of hooks.get('before_dispatch') ?? []) hook(inbound, {
  channelId: 'whatsapp', sessionKey: 'inbound-session', accountId: 'secondary', conversationId: 'chat-42',
 });
 const boundary = (globalThis as Record<string, unknown>)[DELIVERY_BOUNDARY_GLOBAL] as { acceptImageGeneration(input: any): Promise<void> };
 await boundary.acceptImageGeneration({
  taskId: '00000000-0000-4000-8000-000000000777', sessionKey: 'detached-task-session', requesterAgentId: 'main',
  channel: 'whatsapp', accountId: 'secondary', conversationId: 'chat-42', requestContext: 'an English model-generated image prompt',
 });
 assert.equal(captured[0]?.requestLanguage, 'chinese');
 assert.match(captured[0]?.requestContext, /请生成一张竖屏插画/u);
 assert.match(captured[0]?.requestContext, /English model-generated image prompt/u);

 const sameSessionInbound = { channel: 'whatsapp', sessionKey: 'same-session', body: '', content: '日本語で画像を作って。' };
 for (const hook of hooks.get('before_dispatch') ?? []) hook(sameSessionInbound, {
  channelId: 'whatsapp', sessionKey: 'same-session', accountId: 'secondary', conversationId: 'chat-43',
 });
 await boundary.acceptImageGeneration({
  taskId: '00000000-0000-4000-8000-000000000778', sessionKey: 'same-session', requesterAgentId: 'main',
  channel: 'whatsapp', accountId: 'secondary', conversationId: 'chat-43', requestContext: 'English translated prompt',
 });
 assert.equal(captured[1]?.requestLanguage, 'japanese');
});

for (const [index, scenario] of ['original', 'handoff', 'offline', 'disconnected', 'explicit', 'other-group', 'failure', 'direct'].entries()) {
test('detached image receipt, caption and duplicate guard: ' + scenario, async () => {
  const root = await mkdtemp(join(tmpdir(), 'delivery-runtime-dup-'));
  await mkdir(join(root, 'derived'));
  const bytes = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82, 0, 0, 0, 1, 0, 0, 0, 1]);
  const asset = {
    imageId: `img_${'c'.repeat(32)}`, storageKey: 'derived/asset.bin', mimeType: 'image/png',
    width: 1, height: 1, byteSize: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex'), status: 'ready',
  };
  const server = createServer(async (_req, res) => {
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ status: 'ok', asset }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  try {
    await writeFile(join(root, 'derived/asset.bin'), bytes);
    await writeFile(join(root, 'token'), 'test-only');
    const generatedPath = join(root, 'generated-dup.png');
    await writeFile(generatedPath, bytes);
    const hooks = new Map<string, Array<(...args: any[]) => any>>();
    const sends: Array<{ kind: string; text?: string; caption?: string }> = [];
    const api = {
      rootDir: new URL('../', import.meta.url).pathname,
      config: {},
      pluginConfig: { imageAssetServiceBaseUrl: `http://127.0.0.1:${port}`, imageAssetServiceTokenFile: join(root, 'token'), imageAssetContainerRoot: root },
      logger: { info() {}, warn() {} },
      registerTool() {},
      on(name: string, handler: (...args: any[]) => any) { hooks.set(name, [...(hooks.get(name) ?? []), handler]); },
    } as unknown as OpenClawPluginApi;
    const delegated = ['handoff', 'disconnected', 'failure'].includes(scenario);
    const reactions: string[] = [];
    let online = scenario !== 'offline';
    const local = !['original','other-group'].includes(scenario);
    let ack = '我先画着，画好发你。';
    let modelCalls = 0;
    registerVoiceReplyPrompt(api, {
      lifecycleMessageEnricher: async () => { modelCalls++; return ack; },
      captionEnricher: async () => ({ caption: '画好了。' }),
    });
    registerImageAssets(api);

    const boundary = (globalThis as Record<string, unknown>)[DELIVERY_BOUNDARY_GLOBAL] as {
      acceptImageGeneration(input: any): Promise<void>;
      failImageGeneration(input: any): Promise<void>;
      completeImageGeneration(input: any): Promise<any>;
      finishImageGeneration(input: any): Promise<void>;
      createWhatsAppPlan(port: WhatsAppDeliveryPort): any;
    };
    const conversationId = scenario === 'direct' ? 'peer' : scenario === 'other-group' ? '123456@g.us' : [...TEST_GROUP_IDS][0]!;
    const sessionKey = scenario === 'direct' ? 'agent:main:whatsapp:secondary:direct:peer' : scenario === 'original' ? 'whatsapp:dup-guard-session' : `agent:main:whatsapp:group:${conversationId}:thread:whatsapp-account-secondary`;
    const frames: string[] = [];
    const taskId = '00000000-0000-4000-8000-00000000078' + index;
    const plan = boundary.createWhatsAppPlan({
      sessionKey, accountId: 'secondary', conversationId, messageId: 'msg-dup', inboundVoice: false,
      openMayuri: async () => ({
        online: () => online,
        react: async emoji => { reactions.push('mayuri:' + emoji); },
        sendImage: async (_asset, caption) => {
          sends.push({ kind: 'mayuri', ...(caption ? { caption } : {}) });
          return { messageId: 'mayuri-image' };
        },
      }),
      beginImageStatus: async (emoji = '🎨') => { reactions.push('creator:' + emoji); },
      endImageStatus: async emoji => { reactions.push('creator:' + emoji); },
      sendText: async (text, _progress, theater) => {
        if (!sends.length && local) {
          assert.ok(theater?.first.includes(delegated ? '收到啦～' : '已受理'));
          theater?.play(async frame => { frames.push(frame); });
          assert.equal(text,scenario === 'offline' ? theater?.first : delegated ? '真由理来画这只猫。' : '我来画这只猫。');
          ack = text;
        }
        sends.push({ kind: 'text', text });
        return { messageId: 'm-' + sends.length };
      },
      sendVoice: async () => ({ messageId: 'v-1' }),
      sendImage: async (_asset, caption) => { sends.push({ kind: 'image', ...(caption ? { caption } : {}) }); return { messageId: `img-${sends.length}` }; },
      sendDocument: async () => ({ messageId: 'doc-1' }),
      start() {}, stop() {},
    });
    const turn1RunId = 'turn1-run-dup-guard-' + index;
    plan.replyOptions.onAgentRunStart(turn1RunId);
    await boundary.acceptImageGeneration({
      deliverAs: ['explicit', 'direct'].includes(scenario) ? 'self' : 'mayuri',
      receiptText: ['explicit', 'direct'].includes(scenario) ? '我来画这只猫。' : '真由理来画这只猫。', receiptEmoji: '😼',
      taskId, sessionKey, requesterAgentId: 'main', channel: 'whatsapp', accountId: 'secondary', conversationId,
    });
    for (const hook of hooks.get('after_tool_call') ?? []) {
      await hook(
        { toolName: 'image_generate', runId: turn1RunId, result: { details: { async: true, status: 'started', taskId } } },
        { runId: turn1RunId, sessionKey, toolName: 'image_generate', channelId: 'whatsapp' },
      );
    }
    // Simulate OpenClaw sessions_yield ending Turn-1 with no queued reply payloads:
    // acceptImageGeneration already set visible=true, so finalize must not send SILENT_TURN_TEXT.
    assert.equal(plan.finalize({ observedReplyDelivery: false }), true);
    assert.equal(modelCalls, local ? 0 : 1);
    assert.deepEqual(sends, [{ kind: 'text', text: ack }]);

    if (scenario === 'failure') {
      await boundary.failImageGeneration({ taskId, sessionKey, requesterAgentId: 'main', channel: 'whatsapp', accountId: 'secondary', conversationId });
      assert.deepEqual(reactions, ['creator:', 'mayuri:🎨', 'mayuri:❌']);
      assert.match(sends[1]?.text ?? '', /没有生成成功/);
      assert.equal(modelCalls, 0);
      return;
    }
    if (scenario === 'disconnected') online = false;
    const route = await boundary.completeImageGeneration({
      taskId, sessionKey, requesterAgentId: 'main', channel: 'whatsapp', accountId: 'secondary', conversationId,
      attachments: [{ type: 'image', path: generatedPath, mimeType: 'image/png' }],
    });
    if (local) {
      assert.ok(frames[0]?.includes(delegated ? library.mayuri.clock : library.main.clock));
      assert.match(frames.at(-1)!, /画好啦|图像已生成/);
    }
    const handoff = scenario === 'handoff';
    assert.equal(route.mayuriSessionKey, handoff ? `agent:mayuri:whatsapp:group:${conversationId}:thread:whatsapp-account-mayuri` : undefined);
    const captionSession = route.mayuriSessionKey ?? sessionKey;
    const completionRunId = 'completion-run-dup-guard-' + index;
    for (const hook of hooks.get('before_prompt_build') ?? []) {
      hook({}, { runId: completionRunId, sessionKey: captionSession, channel: 'whatsapp', inputProvenance: { kind: 'inter_session', sourceTool: 'image_generate', sourceSessionKey: `image_generate:${taskId}` } });
    }
    const replyHook = hooks.get('reply_payload_sending')?.[0];
    const settledResult = await replyHook?.(
      { kind: 'final', runId: completionRunId, sessionKey: captionSession, channel: 'whatsapp', payload: { text: JSON.stringify({ version: 2, silent: false, parts: [{ kind: 'text', text: '画好了，看看这张。' }] }) } },
      { channelId: 'whatsapp', sessionKey },
    );
    assert.deepEqual(settledResult, { cancel: true, reason: 'delivery_settled' });
    await boundary.finishImageGeneration({
      taskId, sessionKey, requesterAgentId: 'main', channel: 'whatsapp', accountId: 'secondary', conversationId,
    });
    if (local) {
      assert.match(frames.at(-2)!, /发送中/);
      assert.match(frames.at(-1)!, /完成啦|实验完成/);
    }
    assert.deepEqual(reactions, handoff ? ['creator:', 'mayuri:🎨', 'mayuri:✅'] :
      scenario === 'disconnected' ? ['creator:', 'mayuri:🎨', 'creator:🎨', 'creator:✅'] : ['creator:🎨', 'creator:✅']);
    assert.deepEqual(sends, [
      { kind: 'text', text: ack },
      { kind: handoff ? 'mayuri' : 'image', caption: '画好了，看看这张。' },
    ]);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
  }
});
}

test('concurrent media_completion and queued WhatsApp plan do not hijack an active turn runId', async () => {
  const root = await mkdtemp(join(tmpdir(), 'amadeus-concurrent-runs-'));
  const hooks = new Map<string, Array<(...args: any[]) => any>>();
  const sends: string[] = [];
  const sessionKey = 'agent:main:whatsapp:group:120363412330136379@g.us:thread:whatsapp-account-secondary';
  try {
    const api = {
      rootDir: join(import.meta.dirname, '..'),
      pluginConfig: { telegramEnabled: false },
      logger: { info() {}, warn() {}, error() {} },
      on(name: string, fn: (...args: any[]) => any) { hooks.set(name, [...(hooks.get(name) ?? []), fn]); },
    };
    registerVoiceReplyPrompt(api as any);
    const boundary = (globalThis as any)[DELIVERY_BOUNDARY_GLOBAL];
    const plan1 = boundary.createWhatsAppPlan({
      accountId: 'secondary', conversationId: '120363412330136379@g.us', messageId: 'msg-1', sessionKey, inboundVoice: false,
      start() {}, stop() {}, sendText: async (text: string) => { sends.push(text); return { messageId: 'sent-1' }; }, sendVoice: async () => ({}), sendImage: async () => ({}), sendDocument: async () => ({}), sendReaction: async () => {},
    });
    const run1 = 'active-user-run-1';
    plan1.replyOptions.onAgentRunStart(run1);

    // Simulate a queued WhatsApp plan and an overlapping media_completion prompt build on the same sessionKey.
    boundary.createWhatsAppPlan({
      accountId: 'secondary', conversationId: '120363412330136379@g.us', messageId: 'msg-2', sessionKey, inboundVoice: false,
      start() {}, stop() {}, sendText: async () => ({}), sendVoice: async () => ({}), sendImage: async () => ({}), sendDocument: async () => ({}), sendReaction: async () => {},
    });
    for (const hook of hooks.get('before_prompt_build') ?? []) {
      hook({}, { runId: 'image_generate:task-99:ok:agent-loop', sessionKey, channel: 'whatsapp', inputProvenance: { kind: 'inter_session', sourceTool: 'image_generate', sourceSessionKey: 'image_generate:task-99' } });
    }

    const wire = JSON.stringify({ version: 2, silent: false, parts: [{ kind: 'text', text: '正常回复。' }] });
    const prepared = await plan1.delivery.preparePayload({ text: wire }, { kind: 'final' });
    assert.equal(prepared?.channelData?.amadeusDelivery?.runId, run1);
    await plan1.delivery.deliver(prepared, { kind: 'final' });
    assert.equal(plan1.finalize({ observedReplyDelivery: false }), true);
    assert.deepEqual(sends, ['正常回复。']);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('WhatsApp /reset status notice reacts with ✅ once and sends no text message', async () => {
  const root = await mkdtemp(join(tmpdir(), 'amadeus-reset-react-'));
  try {
    const api = {
      rootDir: new URL('../', import.meta.url).pathname,
      config: { plugins: { entries: { amadeus: { config: { mediaAdapterBaseUrl: 'http://media.invalid', identityDatabasePath: join(root, 'id.sqlite'), ownerTargetFile: join(root, 'owner') } } } } },
      logger: { info() {}, warn() {}, error() {}, debug() {} },
      on() {},
    } as never;
    registerVoiceReplyPrompt(api);
    const boundary = (globalThis as Record<string, unknown>)[DELIVERY_BOUNDARY_GLOBAL] as { createWhatsAppPlan(port: WhatsAppDeliveryPort): any };
    const sends: string[] = [];
    const reactions: string[] = [];
    let releaseReaction!: () => void;
    const reactionSettled = new Promise<void>((resolve) => { releaseReaction = resolve; });
    const sessionKey = 'agent:main:whatsapp:group:120363412330136379@g.us:thread:whatsapp-account-secondary';
    const plan = boundary.createWhatsAppPlan({
      accountId: 'secondary', conversationId: '120363412330136379@g.us', messageId: 'msg-reset', sessionKey, inboundVoice: false,
      start() {}, stop() {},
      sendText: async (text: string) => { sends.push(text); return { messageId: 'unexpected' }; },
      sendVoice: async () => ({}), sendImage: async () => ({}), sendDocument: async () => ({}),
      // Matches whatsapp-plan.js: sendReaction resolves only after finalize() runs.
      sendReaction: (emoji: string) => { reactions.push(emoji); return reactionSettled; },
    });
    const notice = { text: '✅ Session reset.', isStatusNotice: true };
    assert.equal(await plan.delivery.preparePayload(notice, { kind: 'final' }), null);
    assert.deepEqual(await plan.delivery.deliver(notice, { kind: 'final' }), { visibleReplySent: true });
    assert.equal(plan.finalize({ observedReplyDelivery: false }), true);
    releaseReaction();
    await reactionSettled;
    assert.deepEqual(sends, []);
    assert.deepEqual(reactions, ['✅']);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('WhatsApp restart settles a persisted envelope only on the original session', async () => {
  const api = { rootDir: join(import.meta.dirname, '..'), pluginConfig: {}, logger: { info() {}, warn() {} }, on() {} };
  registerVoiceReplyPrompt(api as unknown as OpenClawPluginApi);
  const boundary = (globalThis as any)[DELIVERY_BOUNDARY_GLOBAL];
  const events: string[] = [];
  const port: WhatsAppDeliveryPort = {
    accountId: 'test', conversationId: 'room', sessionKey: 'restart-test', messageId: 'm', inboundVoice: false,
    start() {}, stop() {}, checkpoint(_envelope, intent) { events.push('saved-' + intent); },
    delivered() { events.push('confirmed'); },
    async sendText(text) { events.push(text); return { messageId: 'sent' }; },
    async sendVoice() { throw Error(); }, async sendImage() { throw Error(); }, async sendDocument() { throw Error(); },
  };
  const plan = boundary.createWhatsAppPlan(port);
  const text = JSON.stringify({ version: 2, silent: false, parts: [{ kind: 'text', text: '恢复测试' }] });
  const payload = await plan.delivery.preparePayload({ text }, { kind: 'final' });
  await plan.delivery.deliver(payload, { kind: 'final', amadeusIntent: 'intent' });
  assert.deepEqual(events, ['saved-intent', '恢复测试', 'confirmed']);
  const envelope = JSON.parse(JSON.stringify(payload.channelData.amadeusDelivery));
  envelope.runId = 'recovered';
  envelope.deliveryId = 'recovered:delivery';
  await assert.rejects(plan.resumeWhatsAppDelivery({ ...envelope, sessionKey: 'other' }));
  await plan.resumeWhatsAppDelivery(envelope);
  assert.deepEqual(events.slice(3), ['恢复测试', 'confirmed']);
});


test('wrapped edits require the configured owner and main WhatsApp account on a direct route', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'edit-scope-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const ownerTargetFile = join(dir, 'owner');
  const boundary = registerDeliveryBoundary({ config: {}, pluginConfig: { ownerTargetFile }, on() {} } as never);
  const route = 'agent:main:whatsapp:secondary:direct:+15550100000';
  assert.equal(boundary.wrappedReceiptEdit(route, 'secondary'), false);
  await writeFile(ownerTargetFile, 'whatsapp:+15550100000');
  assert.equal(boundary.wrappedReceiptEdit(route, 'secondary'), true);
  assert.equal(boundary.wrappedReceiptEdit(route + '1', 'secondary'), false);
  assert.equal(boundary.wrappedReceiptEdit(route, 'mayuri'), false);
  assert.equal(boundary.wrappedReceiptEdit(route.replace('direct', 'group'), 'secondary'), false);
  assert.equal(boundary.wrappedReceiptEdit(route.replace('main', 'okabe'), 'secondary'), false);
});

test('WhatsApp feedback survives registry changes and reset, scoped to the actual conversation', async () => {
 const hooks = new Map<string, (...args:any[])=>any>();
 const api = {rootDir:new URL('../',import.meta.url).pathname, config:{},logger:{info(){},warn(){}},on(n:string,f:(...args:any[])=>any){hooks.set(n,f);}} as never;
 registerVoiceReplyPrompt(api);
 const prompt = hooks.get('before_prompt_build')!;
 registerVoiceReplyPrompt(api);
 const boundary = (globalThis as Record<string, unknown>)[DELIVERY_BOUNDARY_GLOBAL] as {createWhatsAppPlan(port:WhatsAppDeliveryPort):any};
 const sessionKey='agent:main:whatsapp:secondary:direct:feedback';
 const sent:string[]=[];
 const plan=boundary.createWhatsAppPlan({sessionKey,accountId:'secondary',conversationId:'feedback',messageId:'feedback-in',inboundVoice:false,start(){},stop(){},sendText:async t=>{sent.push(t);return{};},sendVoice:async()=>{throw Error('no configured provider');},sendImage:async()=>({}),sendDocument:async()=>({})});
 const runId='feedback-native';
 plan.replyOptions.onAgentRunStart(runId);
 prompt({},{runId,sessionKey,channel:'whatsapp'});
 const reply=await hooks.get('reply_payload_sending')!({runId,sessionKey,channel:'whatsapp',kind:'final',payload:{text:JSON.stringify({mode:'voice',ja:'こんにちは。',zh:'你好。',emotion:'default'})}},{});
 await plan.delivery.deliver(reply.payload,{kind:'final'});
 assert.deepEqual(sent,['中文：你好。\n\n日本語：こんにちは。']);
 const next=async (sessionKey:string)=>(await prompt({},{sessionKey,channel:'whatsapp'})).appendSystemContext;
 assert.match(await next(sessionKey),/"requested":"voice","sent":"text","failure":"configuration"/u);
 assert.doesNotMatch(await next(sessionKey),/こんにちは。/u);
 assert.doesNotMatch(await next(sessionKey+'2'),/"requested":"voice"/u);
 hooks.get('before_reset')!({},{sessionKey});
 assert.match(await next(sessionKey),/"last":null/u);
});
