import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { IdentityStore } from '@agent/identity';
import type { OpenClawPluginApi } from 'openclaw/plugin-sdk/core';
import { configFor } from '../src/config.js';
import { associationMessage, groupAssociation } from '../src/group-association.js';
import { groupMemoryRelativePath } from '../src/remember.js';
import { contentHash, groupMemoryHeader, rememberFact, type NoteOrigin } from '../src/memory-store.js';

const group = '123456789@g.us';
const account = 'secondary';
const sessionKey = 'agent:main:whatsapp:group:' + group + ':thread:whatsapp-account-' + account;
const shared = '群友把读书会叫做猫咪议会';
const personal = '小夏爱读推理小说';
const pick = { index: 0, safe: true, kind: 'shared' };
const now = Date.parse('2026-12-29T12:00:00+08:00');
const post = { mode:'post' as const, group, account, clock:'午后', recent:['翻书'] };
async function fixture(t: TestContext, extra: string[] = []) {
  const workspaceDir = await mkdtemp(join(tmpdir(),'assoc-'));
  t.after(() => rm(workspaceDir,{recursive:true,force:true}));
  const target = join(workspaceDir,'group');
  const db = join(workspaceDir,'identity.sqlite');
  const presetsFile = join(workspaceDir,'presets.json');
  const senderId = '111111111111@lid';
  await writeFile(target,group);
  await writeFile(presetsFile,JSON.stringify({ persons:[{personId:'xia',displayName:'小夏',
    addressing:[{scope:'group',scopeId:group,addressAs:'小夏'}]}] }));
  const store = new IdentityStore(db,{presetsFile});
  store.bindChannel({personId:'xia',source:'confirmed',confidence:1,
    identity:{channel:'whatsapp',accountId:account,platformUserId:senderId,conversationId:group}});
  store.close();
  const api = {config:{agents:{defaults:{workspace:workspaceDir}}},
    pluginConfig:{labChatterGroupTargetFile:target,identityDatabasePath:db}} as unknown as OpenClawPluginApi;
  const config = configFor(api);
  const relativePath = groupMemoryRelativePath(sessionKey);
  let origin: NoteOrigin | undefined;
  for (const text of [shared,personal,...extra]) {
    const result = await rememberFact({workspaceDir,relativePath,sessionKey,scope:'public',action:'add',text,
      now:new Date(now),initialHeader:groupMemoryHeader(sessionKey),
      markProvenance:async params => {
        origin = {originClass:'agent',sessionKey,fileHash:contentHash(params.contentAfter)};
        return async () => {};
      }});
    assert.ok(result.ok);
  }
  await writeFile(join(workspaceDir,'MEMORY.md'),'私聊内容');
  const reply = {mode:'reply' as const,workspaceDir,sessionKey,senderId,message:'猫又来开会了',explicit:false,recent:[]};
  const ask = (input: Parameters<typeof groupAssociation>[2], infer: Parameters<typeof groupAssociation>[5],
      exclude: string[] = [], source = async () => origin) =>
    groupAssociation(api, config, input, now, exclude, infer, source);
  return {api,config,ask,reply,target,file:join(workspaceDir,relativePath),origin};
}
test('only verified speaker preferences enter replies, shared memories can inspire posts', async t => {
  const {ask,reply} = await fixture(t);
  const preference = async () => ({...pick,relation:'continuation',kind:'personal',index:1});
  const state: object[] = [];
  const hint = await ask({...reply,message:'推荐本侦探故事'},async (_,s)=>{state.push(s);return preference();});
  assert.deepEqual(state,[{speaker:'小夏',message:'推荐本侦探故事',recall:false,recent:[],notes:[{index:0,text:shared},{index:1,text:personal}]}]);
  assert.ok(hint && hint.hint.includes(personal));
  assert.ok(!hint.hint.includes(shared));
  assert.equal(await ask({...reply,senderId:'other'},preference),undefined);
  assert.equal(await ask(post,preference),undefined);
  const selected = await ask(post,async()=>pick);
  assert.ok(selected && selected.hint.includes(shared));
  assert.ok(!selected.hint.includes(personal));
  const seen: object[] = [];
  await ask(post,async (_,s)=>{seen.push(s);return {};},[selected.hash]);
  assert.deepEqual(seen,[{clock:'午后',scene:undefined,recent:['翻书'],notes:[{index:0,text:personal}]}]);
});
test('ambiguity, model failure, fabricated index, stale data or a changed destination cannot inject', async t => {
  const {ask,reply,target,file,origin} = await fixture(t);
  for (const result of [{},undefined,{...pick,safe:false},{...pick,index:2},{...pick,index:1.2},{...pick,text:'invented'}]) {
    assert.equal(await ask(reply,async()=>result),undefined);
  }
  assert.equal(await ask(reply,async()=>{throw Error('timeout');}),undefined);
  let calls = 0;
  const infer = async () => { calls++; return pick; };
  assert.equal(await ask({...reply,sessionKey:'agent:main:whatsapp:direct:demo'},infer),undefined);
  assert.equal(await ask({...post,account:'okabe'},infer),undefined);
  assert.equal(await ask({...post,group:'other@g.us'},infer),undefined);
  assert.equal(await ask(reply,infer,[],async()=>({...origin!,sessionKey:'other'})),undefined);
  assert.equal(await ask(reply,infer,[],async()=>({...origin!,originClass:'untrusted'})),undefined);
  assert.equal(calls,0);
  const selected = await ask(post,infer);
  assert.ok(await selected?.current());
  await writeFile(target,'other@g.us');
  assert.equal(await selected?.current(),false);
  await writeFile(target,group);
  assert.equal(await ask(reply,async()=>{await writeFile(file,'changed');return {...pick,relation:'answer'};}),undefined);
  assert.equal(await selected?.current(),false);
});

test('only a verified self mention may be substituted before identifier screening', () => {
  assert.equal(associationMessage('@12345678 猫主席', {lid:'12345678'}), '红莉栖 猫主席');
  assert.equal(associationMessage('@12345678 猫主席'), undefined);
  assert.equal(associationMessage('@123456789 猫主席', {lid:'12345678'}), undefined);
  assert.equal(associationMessage('@12345678 @98765432', {lid:'12345678'}), undefined);
});

test('recent notes remain eligible for direct questions but cannot prompt repetitive tangents', async t => {
  const {ask,reply} = await fixture(t);
  const recent = [contentHash(shared)];
  const question = {...reply,message:'咱们的读书会还有个什么别名？'};
  const direct = async () => ({...pick,relation:'answer'});
  const selected = await ask(question,direct,recent);
  assert.equal(selected?.hash,recent[0]);
  assert.equal(await ask(reply,async()=>({...pick,relation:'continuation'}),recent),undefined);
  assert.equal((await ask(reply,async()=>({...pick,relation:'continuation'})))?.hash,recent[0]);
  for (const result of [pick,{...pick,relation:'weak'},{...pick,relation:'answer',index:99}]) {
    assert.equal(await ask(question,async()=>result),undefined);
  }
  assert.equal(await ask(post,direct),undefined);
});

test('a hundred short memories need one model call, including a match near the end', async t => {
  const {ask,reply} = await fixture(t,Array.from({length:120},(_,i)=>'本群读书会第'+i+'期'));
  let calls = 0;
  const selected = await ask(reply,async (_,s)=>{
    calls++;
    assert.equal((s as {notes:unknown[]}).notes.length,122);
    return {...pick,relation:'answer',index:121};
  });
  assert.equal(calls,1);
  assert.ok(selected?.hint.includes('第119期'));
});

test('large notes still compare page winners and fail closed on incomplete results', async t => {
  const extra = Array.from({length:66},(_,i)=>'本群读书会第'+i+'期'+'研讨'.repeat(132));
  const {ask,reply} = await fixture(t,extra);
  const sizes: number[] = [];
  const selected = await ask(reply,async (_,s)=>{
    const page = (s as {notes:{index:number}[]}).notes;
    sizes.push(page.length);
    assert.ok(JSON.stringify(page).length <= 14000);
    assert.deepEqual(page.map(p=>p.index), page.map((_,i)=>i));
    return {...pick,relation:'answer',index:sizes.length === 3 ? 1 : page.length - 1};
  });
  assert.equal(sizes.length,3);
  assert.equal(sizes[0]! + sizes[1]!,68);
  assert.equal(sizes[2],2);
  assert.ok(selected?.hint.includes('第65期'));
  let calls = 0;
  assert.equal(await ask(reply,async()=>++calls === 1 ? {...pick,relation:'answer'} : undefined),undefined);
});

test('vector references use screened live rows, preserve full explicit recall and respect abstention',async t=>{
  const {api,config,reply,file,origin} = await fixture(t);
  const lines = (await readFile(file,'utf8')).split('\n');
  const line = lines.findIndex(row=>row.endsWith(personal))+1;
  const path = groupMemoryRelativePath(sessionKey);
  const hit = {source:'memory',path,startLine:line,endLine:line,vectorScore:0.7,snippet:'伪造的笔记'};
  const seen: unknown[] = [];
  const search = async()=>[hit,hit,{...hit,path:'MEMORY.md',startLine:1},{...hit,startLine:1,vectorScore:0}];
  const run = (explicit:boolean,lookup:Parameters<typeof groupAssociation>[7]=search) =>
    groupAssociation(api,config,{...reply,explicit},now,[],async (_,state)=>{
      seen.push((state as {notes:unknown[]}).notes);
      return {};
    },async()=>origin,lookup);
  assert.equal(await run(false),undefined);
  await run(true);
  await run(false,async()=>{throw Error('offline');});
  assert.deepEqual(seen,[
    [{index:0,text:personal}],
    [{index:0,text:personal},{index:1,text:shared}],
    [{index:0,text:shared},{index:1,text:personal}],
  ]);
  await run(false,async()=>{origin!.fileHash='new';return [hit];});
  assert.equal(seen.length,3);
});

const joint = (...indices:number[]) => ({items:indices.map(index=>({...pick,index,relation:'answer'}))});

test('joint evidence is atomic, deduplicated and invalidated by any revision',async t=>{
  const {ask,reply,file} = await fixture(t,['读书会首场在湖边','第二场在山顶']);
  const result = await ask(reply,async()=>joint(0,2,3));
  assert.deepEqual(result?.hashes,[shared,'读书会首场在湖边','第二场在山顶'].map(contentHash));
  assert.ok(result?.hint.includes('湖边') && result.hint.includes('山顶') && !result.hint.includes(personal));
  for (const choice of [joint(0),joint(0,0),joint(0,2,3,1),joint(0,5),{...joint(0,2),extra:true},
    {items:[...joint(0).items,{...pick,index:2,relation:'continuation'}]},
    {items:[...joint(0).items,{...pick,index:2,relation:'answer',safe:false}]}]) {
    assert.equal(await ask(reply,async()=>choice),undefined);
  }
  const mixed = {items:[...joint(0).items,{...pick,index:1,relation:'answer',kind:'personal'}]};
  assert.equal(await ask({...reply,senderId:'unknown'},async()=>mixed),undefined);
  assert.equal(await ask(post,async()=>joint(0,2)),undefined);
  assert.ok(await result?.current());
  await writeFile(file,(await readFile(file,'utf8')).replace('山顶','海边'));
  assert.equal(await result?.current(),false);
});

test('joint review compares complementary page winners before attachment',async t=>{
  const {ask,reply} = await fixture(t,Array.from({length:66},(_,i)=>'第'+i+'场'+'研讨'.repeat(132)));
  const sizes:number[]=[];
  const result = await ask(reply,async(_,state)=>{
    const size = (state as {notes:unknown[]}).notes.length;
    sizes.push(size);
    return sizes.length === 3 ? joint(0,3) : joint(size-2,size-1);
  });
  assert.equal(sizes[2],4);
  assert.equal(result?.hashes?.length,2);
  assert.ok(result?.hint.includes('第65场'));
});

test('only explicit, approved history can survive abstention and a subsequent revision revokes it',async t=>{
  const {ask,reply,origin} = await fixture(t);
  let authorized:(()=>Promise<boolean>)|undefined;
  const query = {...reply,explicit:true,reviewHistory:(check?:()=>Promise<boolean>)=>{authorized=check;}};
  const check = ()=>authorized?.();
  for (const choice of [{},undefined,{history:true,extra:true}]) {
    await ask(query,async()=>choice);
    assert.equal(check(),undefined);
  }
  await ask({...query,explicit:false},async()=>({history:true}));
  assert.equal(check(),undefined);
  await ask(query,async()=>({history:true}));
  assert.equal(await check(),true);
  origin!.fileHash='revised';
  assert.equal(await check(),false);
});

test('visible group turns are bound to active events, never claimed names or other windows',async t=>{
  const {api,config,reply,origin,file} = await fixture(t,['第二场在山顶']);
  const db = new DatabaseSync(join(reply.workspaceDir,'openclaw-agent.sqlite'));
  t.after(()=>db.close());
  Object.assign(api,{runtime:{agent:{resolveAgentDir:()=>reply.workspaceDir}}});
  db.exec(`
    CREATE TABLE session_nodes(session_key,current_session_id);
    CREATE TABLE session_windows(session_id,session_key,account_id,channel,chat_type,primary_conversation_id);
    CREATE TABLE session_transcript_active_events(session_id,event_seq,context_eligible);
    CREATE TABLE transcript_event_identities(session_id,seq,event_type,message_idempotency_key);
    CREATE TABLE transcript_events(session_id,seq,event_json);
  `);
  db.prepare("INSERT INTO session_nodes VALUES(?,'s')").run(sessionKey);
  db.prepare("INSERT INTO session_windows VALUES('s',?,?,'whatsapp','group','groupRef')").run(sessionKey,account);
  const recent:unknown[]=[];
  function add(seq:number,senderId:string,content:string,conversationRef='groupRef',eligible=1) {
    const timestamp=now-1000+seq;
    recent.push({role:'user',timestamp,content:[{type:'text',text:content}],senderName:'伪造'});
    const message={role:'user',timestamp,content,__openclaw:{senderId,transport:{channel:'whatsapp',conversationRef}}};
    db.prepare("INSERT INTO session_transcript_active_events VALUES('s',?,?)").run(seq,eligible);
    db.prepare("INSERT INTO transcript_event_identities VALUES('s',?,'message','channel-user:v1:test')").run(seq);
    db.prepare("INSERT INTO transcript_events VALUES('s',?,?)").run(seq,JSON.stringify({message}));
  }
  add(1,reply.senderId,'私聊内容','foreign');
  add(2,reply.senderId,'已撤回','groupRef',0);
  add(3,reply.senderId,'读书会');
  add(4,'other','哪次？');
  for (const [seq,stopReason] of [[5,'stop'],[6,'aborted']] as const) {
    const message={role:'assistant',timestamp:now-1000+seq,content:[{type:'text',text:'在说猫咪议会吗'}],stopReason};
    recent.push(message);
    db.prepare("INSERT INTO session_transcript_active_events VALUES('s',?,1)").run(seq);
    db.prepare("INSERT INTO transcript_event_identities VALUES('s',?,'message',NULL)").run(seq);
    db.prepare("INSERT INTO transcript_events VALUES('s',?,?)").run(seq,JSON.stringify({message}));
  }
  const query={...reply,message:'它第二场在哪？',recent,sessionId:'s'};
  const path=groupMemoryRelativePath(sessionKey);
  const lines=(await readFile(file,'utf8')).split('\n');
  const queries:string[]=[];
  const result=await groupAssociation(api,config,query,now,[],async(_,state)=>{
    const data=state as {recent:unknown[];notes:{text:string}[]};
    assert.deepEqual(data.recent,[{text:'读书会',speaker:'小夏',sameSender:true},{text:'哪次？',speaker:null,sameSender:false},
      {role:'assistant',text:'在说猫咪议会吗',speaker:null,sameSender:false}]);
    assert.deepEqual(data.notes.map(r=>r.text),[shared,'第二场在山顶']);
    return joint(0,1);
  },async()=>origin,async(_,scope,message)=>{
    queries.push(message);
    const n=lines.findIndex(s=>s.endsWith(message===query.message?shared:'第二场在山顶'))+1;
    return [{path,source:'memory',vectorScore:0.6,startLine:n,endLine:n}];
  });
  assert.ok(result && await result.current());
  assert.equal(queries.length,2);
  assert.ok(queries[1]?.includes('猫咪议会') && !queries[1]?.includes('小夏'));
  db.exec('UPDATE session_transcript_active_events SET context_eligible=0 WHERE event_seq=3');
  assert.equal(await result.current(),false);
});

test('an incomplete shortlist expands once by model request, never on ambiguous abstention',async t=>{
  const {api,config,reply,file,origin} = await fixture(t,['第二场在山顶']);
  const path=groupMemoryRelativePath(sessionKey);
  const line=(await readFile(file,'utf8')).split('\n').findIndex(s=>s.endsWith(shared))+1;
  const run=(infer:Parameters<typeof groupAssociation>[5])=>groupAssociation(api,config,reply,now,[],infer,
    async()=>origin,async()=>[{path,source:'memory',startLine:line,endLine:line,vectorScore:0.5}]);
  const sizes:number[]=[];
  const result=await run(async(_,data)=>{
    const state=data as {notes:unknown[];canExpand?:boolean};
    sizes.push(state.notes.length);
    return state.canExpand ? {expand:true} : joint(0,2);
  });
  assert.deepEqual(sizes,[1,3]);
  assert.equal(result?.hashes?.length,2);
  let calls=0;
  assert.equal(await run(async()=>{calls++;return {expand:true};}),undefined);
  assert.equal(calls,2);
  assert.equal(await run(async()=>{calls++;return {};}),undefined);
  assert.equal(calls,3);
});

test('large explicit recall joins distant facts on the first page and can deepen once without another search',async t=>{
  const {api,config,reply,origin}=await fixture(t,Array.from({length:110},(_,i)=>'第'+i+'次聚会'+'研讨'.repeat(68)));
  const path=groupMemoryRelativePath(sessionKey);
  let calls=0;
  const run=(infer:Parameters<typeof groupAssociation>[5])=>groupAssociation(api,config,{...reply,explicit:true},now,[],infer,
    async()=>origin,async()=>{
      calls++;
      return Array.from({length:130},(_,i)=>({path,source:'memory',startLine:130-i,endLine:130-i,vectorScore:1-i/200}));
    });
  const sizes:number[]=[];
  const result=await run(async(_,state)=>{
    const {notes,canExpand}=state as {notes:{text:string}[];canExpand?:boolean};
    sizes.push(notes.length);
    assert.ok(JSON.stringify(notes).length<=14000);
    return canExpand ? {expand:true} : joint(0,notes.length-1);
  });
  assert.ok(result && await result.current());
  assert.equal(sizes.length,2);
  assert.ok(sizes[0]!<sizes[1]!);
  assert.equal(calls,1);
});
