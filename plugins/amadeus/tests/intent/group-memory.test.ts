import assert from 'node:assert/strict';
import { test } from 'node:test';
import { IntentCoordinator, intentCacheKey } from '../../src/intent/coordinator.js';
import { allowGroupBackground, groupMemoryFor } from '../../src/intent/group-memory.js';
import { resolveTurnRoute, type RouteFacts } from '../../src/intent/router.js';
import type { IntentInput } from '../../src/intent/schema.js';

const session = 'agent:main:whatsapp:group:123456@g.us:thread:whatsapp-account-secondary';
const id = 'msg';
const input:IntentInput = { surface:'whatsapp_group', actor:'main', text:'上回大家聊了什么？', currentMessageId:id,
  hasImage:false, hasSticker:false, hasQuote:false, isGroup:true };
const facts:RouteFacts = {surface:'whatsapp_group',accountId:'secondary',hasInboundMedia:false,hasQuote:false,
  inboundVoice:false,duelActive:false,groupRoundsEnabled:true};
const choice = (value:string, probabilities:Record<string,number> = {[value]:1}) =>
  ({type:'choice',choice:value,probabilities});
const here = choice('here',{here:0.96,attributed:0.03,outside:0.01});
const answers = {
  art_intent:choice('none'),request_relation:choice('new'),reply_modality:choice('any'),
  explicit_self_artist:{type:'noul',noul:0},edit_specific_missing_media:{type:'noul',noul:0},
  addressed_elsewhere:{type:'noul',noul:0},group_responder:choice('kurisu'),tool_domain:choice('memory'),
  duel:choice('none'),memory:choice('recall'),memory_scope:here,
};

async function classify(ms:number, overrides:Record<string,unknown>={}, route=facts, body=input.text) {
  let time=0, requests=0;
  const coordinator=new IntentCoordinator(()=>time);
  const key=intentCacheKey('room',id,'group');
  const bind=(messageId:string)=>coordinator.bindSession(session,{messageId,mode:'active',intent,route:resolveTurnRoute(route,intent)});
  const options={mode:'active' as const,config:{},apiKey:'fixture',model:'test',timeoutMs:4000,
    groupMemory:{session,id,facts:route},
    fetchImpl:async (_url:unknown,init?:RequestInit)=>{
      requests++;
      assert.ok(JSON.parse(String(init?.body)).questions.memory_scope);
      time=ms;
      return Response.json({answers:{...answers,...overrides}});
    }};
  const intent=await coordinator.classify(key,input,options);
  bind(id);
  const read=()=>groupMemoryFor(coordinator,session,id,body);
  assert.equal(await coordinator.classify(key,input,options),intent);
  assert.equal(requests,1);
  return {coordinator,intent,bind,read};
}

test('same request can admit a late recall without changing tools, routing or digest',async()=>{
  for(const ms of [1,4500,6072,6501]){
    const {coordinator,read,intent}=await classify(ms);
    assert.equal(intent.kind,ms<=4000?'classified':'unavailable');
    const bound=coordinator.turnIntentFor(session)!;
    assert.equal(allowGroupBackground(coordinator,session,id),ms<=4000);
    assert.equal((await read())?.memory.value,ms<=6500?'recall':undefined);
    assert.equal(coordinator.turnIntentFor(session),bound);
    assert.equal(bound.intent,intent);
    if(ms>4000) assert.deepEqual(bound.route,{kind:'chat'});
  }
});

test('ambiguous scope restricts attribution, outside and invalid results cannot unlock background',async()=>{
  for (const ms of [10,4500]){
    for(const scope of [undefined,choice('outside',{here:0,attributed:0,outside:1}),
      choice('here'),choice('here',{here:0.7,attributed:0,outside:0.3}),
      choice('here',{here:1,attributed:1,outside:0}),choice('here',{here:0.2,attributed:0.8,outside:0})]){
      const {read,coordinator}=await classify(ms,{memory_scope:scope});
      assert.equal(await read(),undefined);
      assert.equal(allowGroupBackground(coordinator,session,id),false);
    }
    for(const scope of [choice('here',{here:0.55,attributed:0.45,outside:0}),
      choice('attributed',{here:0,attributed:1,outside:0})]){
      const {read,coordinator}=await classify(ms,{memory_scope:scope});
      assert.equal((await read())?.scope,'attributed');
      assert.equal(allowGroupBackground(coordinator,session,id),false);
    }
  }
});

test('late answers cannot transfer to a newer turn, another group, media or an action',async()=>{
  const {read,coordinator,bind}=await classify(4500);
  assert.equal(await groupMemoryFor(coordinator,'elsewhere',id,input.text),undefined);
  const pending=read();
  bind('next');
  assert.equal(await pending,undefined);
  assert.equal(await (await classify(4500,{},facts,'changed')).read(),undefined);
  for(const attr of [{hasInboundMedia:true},{hasQuote:true},{duelActive:true},{inboundVoice:true},{accountId:'mayuri' as const}])
    assert.equal(await (await classify(4500,{},{...facts,...attr})).read(),undefined);
  for(const change of [{art_intent:choice('create_image')},{tool_domain:choice('homelab_ops')},{duel:choice('start')},
    {group_responder:choice('mayuri')},{memory:choice('schedule')},{memory:choice('recall',{recall:0.6})},
    {memory:undefined},{reply_modality:undefined}])
    assert.equal(await (await classify(4500,change)).read(),undefined);
});
