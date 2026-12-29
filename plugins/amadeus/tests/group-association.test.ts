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
