import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { verifiedDailyFacts } from '../src/daily-evidence.js';
import { dailyWindows, windowInput } from '../src/daily-windows.js';
import { dailyGroupMemory, dailySources, consolidateDaily, selectDailyFacts, recoverWindows, legacyDay } from '../src/daily-group-memory.js';
import { sessionDigestFile } from '../src/dm-digest.js';
import { gameSlots } from '../src/group-game.js';
import { contentHash, readGroupFacts, projectMemoryPrompt, rememberFact, type NoteOrigin, type ProvenanceMarker } from '../src/memory-store.js';
import { groupMemoryRelativePath } from '../src/remember.js';

const now = Date.parse('2026-12-29T09:10:00+08:00');
const sessionKey = 'agent:main:whatsapp:group:123456@g.us:thread:whatsapp-account-secondary';
const session = { sessionId: 'session', sessionKey, account: 'secondary', workspaceDir: '' };
const sources = [
  { speaker: '小雨', text: '我一直喜欢纸质书' },
  { speaker: '小雨', text: '看书我只选纸质版' },
  { speaker: '小云', text: '我更喜欢听书' },
];

test('daily reset selects prior Shanghai day, reviewed senders and current group only', t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec(`
    CREATE TABLE session_windows(session_id, session_key, account_id, channel, chat_type, primary_conversation_id);
    CREATE TABLE session_nodes(session_key, current_session_id);
    CREATE TABLE session_transcript_active_events(session_id, event_seq, context_eligible);
    CREATE TABLE transcript_event_identities(session_id, seq, event_type, message_idempotency_key, created_at);
    CREATE TABLE transcript_events(session_id, seq, event_json);
  `);
  db.prepare("INSERT INTO session_windows VALUES ('session', ?, 'secondary', 'whatsapp', 'group', 'here')").run(sessionKey);
  db.prepare("INSERT INTO session_nodes VALUES (?, 'session')").run(sessionKey);
  const at = Date.parse('2026-12-29T03:59:59+08:00');
  function add(seq: number, timestamp: number, content: string, senderId = 'sender', conversationRef = 'here') {
    const message = { timestamp, content, role: 'user', __openclaw: { senderId, transport: { channel: 'whatsapp', conversationRef } } };
    db.prepare("INSERT INTO transcript_events VALUES ('session', ?, ?)").run(seq, JSON.stringify({ message }));
    db.prepare("INSERT INTO transcript_event_identities VALUES ('session',?,'message','channel-user:v1:test',?)").run(seq, timestamp);
    db.prepare("INSERT INTO session_transcript_active_events VALUES ('session',?,1)").run(seq);
  }
  add(1, at, sources[0]!.text);
  add(2, at + 1000, '今天的新话题');
  add(3, at, '另一个群', 'sender', 'other');
  add(4, at, '未核准成员', 'unknown');
  add(5, at, '密码 abcdef');
  add(7, at, '重置后的迟到事件');
  const read = (cutoff = 0, account = session.account) =>
    dailySources(db, { ...session, account }, now, cutoff, new Map([['sender','小雨']]));
  assert.equal(read(), undefined);
  db.prepare("INSERT INTO transcript_event_identities VALUES ('session',6,'reset',NULL,?)").run(now);
  db.exec("INSERT INTO session_transcript_active_events VALUES ('session',6,1)");
  for (const reason of ['idle', 'reset', 'daily']) {
    db.prepare("INSERT OR REPLACE INTO transcript_events(rowid,session_id,seq,event_json) VALUES (88,'session',6,?)").run(JSON.stringify({ reason }));
    assert.deepEqual(read(), reason === 'daily' ? [sources[0]] : undefined);
  }
  db.prepare("INSERT INTO transcript_event_identities VALUES ('session',8,'reset',NULL,?)").run(now);
  db.prepare("INSERT INTO transcript_events VALUES ('session',8,?)").run(JSON.stringify({reason:'idle'}));
  assert.deepEqual(read(), [sources[0]]);
  assert.equal(read(0, 'wrong'), undefined);
  assert.deepEqual(read(at), []);
  db.exec('UPDATE transcript_event_identities SET seq=seq+1000; UPDATE transcript_events SET seq=seq+1000; UPDATE session_transcript_active_events SET event_seq=event_seq+1000;');
  for (let i = 1; i <= 610; i++) add(i, at, '读书会'.repeat(16));
  assert.equal(read()?.length, 611);
  db.exec('UPDATE session_transcript_active_events SET context_eligible=0 WHERE event_seq != 1006');
  assert.deepEqual(read(), []);
  db.exec('UPDATE session_transcript_active_events SET context_eligible=0');
  assert.equal(read(),undefined);
});

test('model decides ambiguity and synonyms, cannot invent text or references', async () => {
  const select = (output: unknown) => selectDailyFacts(async () => output, '', [], sources);
  assert.deepEqual(await select({keep:[]}), []);
  assert.deepEqual(await select({keep:[1,2]}), ['小雨「看书我只选纸质版」','小云「我更喜欢听书」']);
  for (const result of [undefined, {}, {keep:[-1]}, {keep:[2,2]}, {keep:[8]}, {keep:[0],text:'替换'}]) {
    assert.equal(await select(result), undefined);
  }
});

async function fixture(t: TestContext) {
  const workspaceDir = await mkdtemp(join(tmpdir(), 'lab-daily-'));
  t.after(() => rm(workspaceDir, { recursive: true, force: true }));
  const relativePath = groupMemoryRelativePath(sessionKey);
  const file = join(workspaceDir, relativePath);
  let origin: NoteOrigin | undefined;
  const marker: ProvenanceMarker = async params => {
    const prior = origin;
    origin = { originClass:'agent', sessionKey, fileHash:contentHash(params.contentAfter) };
    return async () => { origin = prior; };
  };
  const job: Parameters<typeof consolidateDaily>[0] = {
    ...session, workspaceDir, now, current: () => true, sources: () => sources,
    origin: async () => origin, marker: async () => marker, infer: async () => ({keep:[0,2]}),
  };
  return { file, job, marker, relativePath };
}

test('one atomic group update survives concurrent turns and restarts, uses only group digest', async t => {
  const { job, file } = await fixture(t);
  await mkdir(join(job.workspaceDir,'.amadeus-private/sessions'), {recursive:true});
  await writeFile(sessionDigestFile(job.workspaceDir,sessionKey,true), 'private');
  await writeFile(sessionDigestFile(job.workspaceDir,sessionKey,false), 'group');
  let calls = 0;
  job.infer = async (_, input) => {
    calls++;
    assert.deepEqual(input, {digest:'group', existing:[], sources});
    return {keep:[0,2]};
  };
  assert.deepEqual(await Promise.all([consolidateDaily(job), consolidateDaily(job)]), ['added','done']);
  assert.equal(await consolidateDaily(job), 'done');
  assert.equal(calls, 1);
  const body = await readFile(file, 'utf8');
  assert.match(body,/小雨「我一直喜欢纸质书」/);
  assert.match(body,/小云「我更喜欢听书」/);
  assert.equal((await job.origin())?.fileHash, contentHash(body));
  assert.equal(await consolidateDaily({...job, now:now+86400000, infer:async()=>({keep:[0,2]})}), 'duplicate');
  assert.equal(await readFile(file,'utf8'), body);
});

test('empty and failed model decisions, invalid scope and missing provenance cannot write', async t => {
  const { job, file } = await fixture(t);
  assert.equal(await consolidateDaily({...job, sources:()=>undefined}), 'no_reset');
  assert.equal(await consolidateDaily({...job, infer:async()=>undefined}), 'model_failed');
  assert.equal(await consolidateDaily({...job, current:()=>false}), 'skipped');
  assert.equal(await consolidateDaily({...job, marker:async()=>undefined}), 'unverified');
  let calls = 0;
  assert.equal(await consolidateDaily({...job, sources:()=> ++calls === 1 ? sources : []}), 'sources_changed');
  assert.equal(await consolidateDaily({...job, infer:async()=>({keep:[]})}), 'empty');
  assert.equal(await consolidateDaily(job), 'done');
  await assert.rejects(readFile(file), { code:'ENOENT' });
});

test('concurrent forget wins and invalidates the candidate snapshot', async t => {
  const { job, file, relativePath, marker } = await fixture(t);
  assert.equal(await consolidateDaily(job), 'added');
  job.now += 86400000;
  job.infer = async () => {
    const result = await rememberFact({...session, workspaceDir:job.workspaceDir, relativePath, scope:'public',
      action:'forget', text:'小雨「我一直喜欢纸质书」', markProvenance:marker, now:new Date(job.now)});
    assert.equal(result.ok, true);
    return {keep:[0]};
  };
  assert.equal(await consolidateDaily(job), 'concurrent_edit');
  assert.doesNotMatch(await readFile(file,'utf8'), /小雨/);
  assert.equal(await consolidateDaily({...job, origin: async()=>undefined}), 'unverified');
});

test('large daily imports remain readable and editable without increasing the prompt', async t => {
  const { job, file, marker, relativePath } = await fixture(t);
  const rows = Array.from({ length: 212 }, (_, i) => ({ speaker:'小雨', text:'读书笔记'.repeat(32) + i }));
  job.sources = () => rows;
  job.infer = async (_, input) => {
    const {sources,existing} = input as {sources:unknown[]; existing?:unknown[]};
    assert.ok(sources.length <= 96 && (existing?.length ?? 0) <= 48);
    return {keep:sources.map((_, i) => i)};
  };
  assert.equal(await consolidateDaily(job), 'added');
  const read = async () => readGroupFacts(job.workspaceDir, relativePath, sessionKey, (await job.origin())!, job.now, true);
  const all = await read();
  assert.equal(all.length, rows.length);
  const body = await readFile(file,'utf8');
  assert.ok(body.length > 18000);
  assert.ok(projectMemoryPrompt(body,'public').length < 1600);
  job.now += 86400000;
  assert.equal(await consolidateDaily(job), 'duplicate');
  assert.equal((await rememberFact({...session,workspaceDir:job.workspaceDir,relativePath,scope:'public',
    action:'forget',text:all[0]!,markProvenance:marker,now:new Date(job.now)})).ok,true);
  assert.deepEqual(await read(),all.slice(1));
  const slots = await gameSlots(all,async (_,state) => {
    const facts = (state as {facts:string[]}).facts;
    assert.ok(facts.length <= 32);
    return {slots:facts.map(f => f === all.at(-1) ? {day:3,time:'19:00',game:'PUBG'} : null)};
  });
  assert.equal(slots?.get(all.at(-1)!)?.time,'19:00');
});

test('later corrections veto earlier candidates and a failed page cannot commit partial results', async t => {
  const {job,file} = await fixture(t);
  const rows = Array.from({length:97},(_,i)=>({speaker:'小雨',text:'读书会记录'+i}));
  job.sources = () => rows;
  job.infer = async (_,s) => 'later' in s ? undefined : {keep:[0,1]};
  assert.equal(await consolidateDaily(job),'model_failed');
  await assert.rejects(readFile(file),{code:'ENOENT'});
  job.infer = async (_,s) => 'later' in s ? {keep:[1]} :
    {keep:(s as {sources:unknown[]}).sources.length > 1 ? [0,1] : []};
  assert.equal(await consolidateDaily(job),'added');
  const body = await readFile(file,'utf8');
  assert.ok(!body.includes(rows[0]!.text) && body.includes(rows[1]!.text));
});

const day = 86_400_000;
const range = {after:1,end:50,at:now-day,conversation:'fixture'};
const cited = sources.map((row,i)=>({...row,seq:i+5,at:now-2*day+i}));

async function checkpoint(workspaceDir:string) {
  const dir=join(workspaceDir,'.amadeus-private/daily-v2',contentHash(sessionKey));
  const files=await readdir(dir);
  assert.equal(files.length,1);
  const path=join(dir,files[0]!);
  const text=await readFile(path,'utf8');
  return {path,text,data:JSON.parse(text)};
}

function transcript(t:TestContext) {
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  db.exec(`
    CREATE TABLE session_windows(session_id, session_key, account_id, channel, chat_type, primary_conversation_id);
    CREATE TABLE session_nodes(session_key, current_session_id);
    CREATE TABLE session_transcript_active_events(session_id, event_seq, context_eligible);
    CREATE TABLE transcript_event_identities(session_id, seq, event_type, message_idempotency_key, created_at);
    CREATE TABLE transcript_events(session_id, seq, event_json);
  `);
  db.prepare("INSERT INTO session_windows VALUES('session',?,'secondary','whatsapp','group','here')").run(sessionKey);
  db.prepare("INSERT INTO session_nodes VALUES(?,'session')").run(sessionKey);
  function event(seq:number, timestamp:number, reason?:string) {
    const message={role:'user',timestamp,content:'这次活动很难忘',__openclaw:{senderId:'sender',
      transport:{channel:'whatsapp',conversationRef:'here'}}};
    db.prepare("INSERT INTO transcript_events VALUES('session',?,?)").run(seq,JSON.stringify(reason?{reason}:{message}));
    db.prepare("INSERT INTO transcript_event_identities VALUES('session',?,?,?,?)").run(seq,reason?'reset':'message',
      reason?null:'channel-user:v1:'+seq,timestamp);
    db.prepare("INSERT INTO session_transcript_active_events VALUES('session',?,1)").run(seq);
  }
  return {db,event};
}

test('reset intervals cover a multi-day gap and carry delayed morning input once, never through manual reset', t=>{
  const {db,event}=transcript(t);
  event(1,now-7*day,'daily');
  event(2,now-6*day,'reset');
  event(3,now-5*day);
  event(4,now-4*day,'idle');
  event(5,now-3*day);
  event(6,now-2*day-3600000);
  event(7,now-2*day,'daily');
  event(8,now-day);
  event(9,now,'daily');
  const windows=dailyWindows(db,session,now)!;
  assert.deepEqual(windows.map(r=>[r.after,r.end]),[[2,7],[7,9]]);
  const read=(i:number,cutoff=0)=>windowInput(db,session,windows[i]!,cutoff,new Map([['sender','小雨']]));
  assert.deepEqual(read(0).sources.map(r=>r.seq),[3,5]);
  assert.deepEqual(read(0).later.map(r=>r.seq),[6,8]);
  assert.deepEqual(read(1).sources.map(r=>r.seq),[6,8]);
  assert.deepEqual(read(1,now-2*day).sources.map(r=>r.seq),[8]);
  assert.equal(dailyWindows(db,{...session,account:'foreign'},now),undefined);
  event(10,now,'reset');
  assert.deepEqual(dailyWindows(db,session,now),[]);
});

test('a failed middle window is resumed chronologically after restart, completed work is not replayed',async t=>{
  const {job,file}=await fixture(t);
  const intervals=[1,2,3].map(i=>({...range,after:i-1,end:i,at:now-(3-i)*day}));
  const calls:number[]=[];
  let offline=true;
  const run=()=>recoverWindows(intervals,r=>consolidateDaily({...job,range:r,sources:()=>[cited[r.end-1]!],
    infer:async()=>{calls.push(r.end);return offline && r.end===2 ? undefined : {keep:[0]};}}));
  assert.deepEqual(await run(),{status:'model_failed',completed:1});
  offline=false;
  assert.deepEqual(await run(),{status:'done',completed:2});
  assert.deepEqual(await run(),{status:'done',completed:0});
  assert.deepEqual(calls,[1,2,2,3]);
  assert.equal((await readFile(file,'utf8')).split('「').length,4);
});

test('multi-speaker synthesis needs a separate evidence review and a private receipt with no raw dialogue',async t=>{
  const {job,file}=await fixture(t);
  const fact='读书会合办了首次交换书活动';
  const draft={keep:[],joint:[{text:fact,refs:[0,1]}]};
  const rows=[{...cited[0]!,text:'读书会和我们一起办了交换书活动'},
    {...cited[2]!,text:'今天是第一次，活动刚结束'}];
  for (const refs of [[0],[0,0],[1,3],[0,'1']]) {
    assert.equal(await selectDailyFacts(async()=>({keep:[],joint:[{text:fact,refs}]}),'',[],rows),undefined);
  }
  assert.deepEqual(await selectDailyFacts(async(_,data)=>'samePage' in data?{keep:[]}:draft,'',[],rows),[]);
  assert.equal(await consolidateDaily({...job,range,sources:()=>rows,
    infer:async(_,data)=>'samePage' in data?{keep:[0]}:draft}),'added');
  const receipt=await checkpoint(job.workspaceDir);
  assert.ok((await readFile(file,'utf8')).includes(fact));
  assert.ok(!receipt.text.includes(fact) && !receipt.text.includes('小雨') && !receipt.text.includes(rows[0]!.text));
  assert.deepEqual(receipt.data.evidence[0].refs.map((r:{seq:number})=>r.seq),[5,7]);
  receipt.data.state='pending';
  await writeFile(receipt.path,JSON.stringify(receipt.data));
  assert.equal(await consolidateDaily({...job,range,sources:()=>rows,infer:async()=>assert.fail()}),'recovered');
});

test('late evidence reopens an empty day and later vetoes never supply new facts',async t=>{
  const {job,file}=await fixture(t);
  const replay=(rows:typeof cited,later:typeof cited)=>consolidateDaily({...job,range,
    sources:()=>({sources:rows,later}),infer:async(_,data)=>'later' in data?{keep:[]}:{keep:[0]}});
  assert.equal(await replay([],[]),'empty');
  assert.equal(await replay(cited.slice(0,1),cited.slice(1)),'empty');
  await assert.rejects(readFile(file),{code:'ENOENT'});
  assert.equal(await replay(cited,[]),'added');
  assert.equal(await replay(cited,[]),'done');
  assert.equal(await consolidateDaily({...job,range,sources:()=>[...cited,{...cited[2]!,seq:42}],
    infer:async(_,data)=>{assert.equal((data as {sources:unknown[]}).sources.length,3);return {keep:[]};}}),'empty');
});

test('a withdrawal while publishing a note aborts the rename and leaves the interval retryable',async t=>{
  const {job,file,marker}=await fixture(t);
  let active=true;
  const result=await consolidateDaily({...job,range,sources:()=>active?cited:[],
    marker:async()=>async params=>{const rollback=await marker(params);active=false;return rollback;}});
  assert.equal(result,'automatic_refused');
  assert.equal(await job.origin(),undefined);
  await assert.rejects(readFile(file),{code:'ENOENT'});
  assert.equal(await consolidateDaily({...job,range,sources:()=>[]}),'empty');
});

test('old checkpoints are validated and never overwritten',async t=>{
  const {job}=await fixture(t);
  const dir=join(job.workspaceDir,'.amadeus-private');
  await mkdir(dir,{recursive:true});
  const old=join(dir,'daily-'+contentHash(sessionKey));
  await writeFile(old,'2026-12-27');
  assert.equal(legacyDay(job.workspaceDir,sessionKey),'2026-12-27');
  await consolidateDaily({...job,range});
  assert.equal(await readFile(old,'utf8'),'2026-12-27');
  await writeFile(old,'invalid');
  assert.throws(()=>legacyDay(job.workspaceDir,sessionKey));
});

test('startup and timer check the configured group without a successful user turn, stop cancels subsequent checks',async t=>{
  const {job}=await fixture(t);
  const target=join(job.workspaceDir,'main-group');
  await writeFile(target,'123456789@g.us');
  const db=new DatabaseSync(join(job.workspaceDir,'openclaw-agent.sqlite'));
  db.exec('CREATE TABLE session_nodes(session_key,current_session_id)');
  t.after(()=>db.close());
  let service!:{start():void;stop():void};
  let checks=0;
  const api={
    config:{agents:{defaults:{workspace:job.workspaceDir}}},
    runtime:{agent:{resolveAgentDir:()=>{checks++;return job.workspaceDir;}}},
    registerService:(s:typeof service)=>{service=s;},
    logger:{warn:()=>assert.fail(),info:()=>{}},
  };
  t.mock.timers.enable({apis:['setInterval','Date'],now});
  const wake=dailyGroupMemory(api as never,{ownerWhatsappAccountId:'secondary',labChatterGroupTargetFile:target} as never);
  service.start();
  await new Promise<void>(resolve=>setImmediate(resolve));
  assert.equal(checks,1);
  t.mock.timers.tick(15*60_000);
  await new Promise<void>(resolve=>setImmediate(resolve));
  assert.equal(checks,2);
  service.stop();
  t.mock.timers.tick(15*60_000);
  wake({agentId:'main',channel:'whatsapp',accountId:'secondary',trigger:'user',sessionKey});
  assert.equal(checks,2);
});

test('a conversation crossing the page boundary needs evidence on both sides',async()=>{
  const rows=Array.from({length:97},(_,i)=>({speaker:'小雨',text:'记录'+i,seq:i+1}));
  const text='首次换书活动已结束';
  const decide=(leadRefs:number[],refs:number[])=>selectDailyFacts(async(_,data)=>{
    if ('lead' in data) return {keep:[],joint:[{text,leadRefs,refs}]};
    if ('samePage' in data || 'earlier' in data) {
      const evidence=(data as unknown as {sources:{evidence:{seq:number}[]}[]}).sources[0]!.evidence;
      assert.deepEqual(evidence.map(row=>row.seq),[96,97]);
      return {keep:[0]};
    }
    return {keep:[]};
  },'',[],rows);
  assert.deepEqual(await decide([11],[0]),[text]);
  assert.equal(await decide([12],[0]),undefined);
  assert.equal(await decide([10,11],[]),undefined);
});

test('approved daily links survive index loss, but never an absent approval or a withdrawn source',async t=>{
  const {job,relativePath,file}=await fixture(t);
  const {db,event}=transcript(t);
  const names=new Map([['sender','小雨']]);
  event(1,now-3*day,'reset');
  event(2,now-2*day);
  event(3,now-day);
  event(4,now,'daily');
  const range=dailyWindows(db,job,now)![0]!;
  const fact='大家一起回顾了这次活动';
  let calls=0;
  const run=()=>consolidateDaily({...job,range,
    sources:cutoff=>windowInput(db,job,range,cutoff,names),
    infer:async(_,data)=>{
      calls++;
      return 'samePage' in data ? {keep:[0]} : {keep:[],joint:[{text:fact,refs:[0,1]}]};
    }});
  assert.equal(await run(),'added');
  const first=calls;
  const origin=(await job.origin())!;
  const read=(key=sessionKey)=>{
    const valid=verifiedDailyFacts(db,{...job,sessionKey:key},now,0,names);
    return readGroupFacts(job.workspaceDir,relativePath,sessionKey,origin,now,false,undefined,
      text=>valid.has(contentHash(text)));
  };
  assert.deepEqual(read(),[fact]);
  assert.deepEqual(read('other'),[]);
  assert.deepEqual(readGroupFacts(job.workspaceDir,relativePath,sessionKey,origin,now),[]);
  assert.ok(!projectMemoryPrompt(await readFile(file,'utf8'),'public').includes(fact));
  const receipt=await checkpoint(job.workspaceDir);
  for(const damage of ['partial','empty','absent','wrong']){
    const data=JSON.parse(receipt.text);
    if(damage==='partial') data.evidence[0].refs.pop();
    if(damage==='empty') data.evidence=[];
    if(damage==='absent') delete data.evidence;
    if(damage==='wrong') data.evidence[0].refs[0].seq++;
    await writeFile(receipt.path,JSON.stringify(data));
    assert.deepEqual(read(),[]);
    assert.equal(await run(),'recovered');
    assert.deepEqual(read(),[fact]);
    assert.deepEqual(read('other'),[]);
    assert.equal(await run(),'done');
    assert.equal(calls,first);
  }
  for(const partial of [true,false]){
    const data=JSON.parse(receipt.text);
    if(partial) data.approval.facts[0].refs.pop();
    else delete data.approval;
    await writeFile(receipt.path,JSON.stringify(data));
    assert.deepEqual(read(),[]);
    assert.equal(await run(),'unverified');
    assert.equal(calls,first);
  }
  await writeFile(receipt.path,receipt.text);
  assert.deepEqual(read(),[fact]);
  names.set('sender','小明');
  assert.deepEqual(read(),[]);
  names.set('sender','小雨');
  db.exec('UPDATE session_transcript_active_events SET context_eligible=0 WHERE event_seq=2');
  assert.deepEqual(read(),[]);
  db.exec('UPDATE session_transcript_active_events SET context_eligible=1 WHERE event_seq=2');
  assert.deepEqual(read(),[fact]);
  db.exec("UPDATE transcript_events SET event_json=json_set(event_json,'$.message.content','已编辑') WHERE seq=3");
  assert.deepEqual(read(),[]);
});
