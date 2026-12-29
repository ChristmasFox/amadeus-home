import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { dailySources, consolidateDaily, selectDailyFacts } from '../src/daily-group-memory.js';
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
  db.exec('UPDATE session_transcript_active_events SET context_eligible=0');
  assert.deepEqual(read(), []);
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
