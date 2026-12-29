import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import type { OpenClawPluginApi } from 'openclaw/plugin-sdk/core';
import { configFor } from '../src/config.js';
import { groupIndexState, reconcileGroupIndex, registerGroupIndex } from '../src/group-index.js';
import { contentHash, groupMemoryHeader, SECTION_START, SECTION_END } from '../src/memory-store.js';
import { groupMemoryRelativePath } from '../src/remember.js';

async function fixture(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(),'index-test-'));
  const group = '123456789@g.us';
  const target = join(dir,'group');
  const file = join(dir,'openclaw-agent.sqlite');
  const db = new DatabaseSync(file);
  t.after(async () => { db.close(); await rm(dir,{recursive:true,force:true}); });
  db.exec(`
    CREATE TABLE memory_index_sources (source, path, hash);
    CREATE TABLE memory_index_chunks (id, source, path);
    CREATE TABLE memory_index_chunks_vec_rowids (id);
  `);
  const api = {
    config:{agents:{defaults:{workspace:dir}}},
    runtime:{agent:{resolveAgentDir:()=>dir}},
    pluginConfig:{labChatterGroupTargetFile:target},
  } as unknown as OpenClawPluginApi;
  const config = configFor(api);
  const key = 'agent:main:whatsapp:group:' + group + ':thread:whatsapp-account-secondary';
  const path = groupMemoryRelativePath(key);
  await mkdir(join(dir,'memory/sessions'),{recursive:true});
  await writeFile(target,group);
  const origin = {originClass:'agent' as const,sessionKey:key,fileHash:''};
  const edit = async (body:string) => {
    const content = [groupMemoryHeader(key),SECTION_START,body,SECTION_END].join('\n');
    await writeFile(join(dir,path),content);
    origin.fileHash = contentHash(content);
  };
  await edit('- (2026-12-29) 小夏爱读书');
  const status = {backend:'builtin',workspaceDir:dir,dbPath:file,sources:['memory']};
  let syncs = 0, closes = 0;
  const manager = {
    status:()=>status,
    sync: async ({force}:{force:boolean})=>{
      assert.equal(force,false);
      syncs++;
      db.exec('DELETE FROM memory_index_sources; DELETE FROM memory_index_chunks; DELETE FROM memory_index_chunks_vec_rowids');
      db.prepare("INSERT INTO memory_index_sources VALUES ('memory',?,?)").run(path,origin.fileHash);
      db.prepare("INSERT INTO memory_index_chunks VALUES (1,'memory',?)").run(path);
      db.exec('INSERT INTO memory_index_chunks_vec_rowids VALUES (1)');
    },
    close:async()=>{closes++;},
  };
  const snapshots:number[] = [];
  const check = (open:Parameters<typeof reconcileGroupIndex>[3]=async()=>manager) =>
    reconcileGroupIndex(api,config,()=>true,open,async()=>origin,async(_scope,_trusted,chunks)=>{ snapshots.push(chunks); });
  return { snapshots,manager,status,check,edit,db,file,path,origin,target,counts:()=>[syncs,closes] };
}

test('startup, amendment and forgetting reconcile; matching files need no provider',async t=>{
  const {snapshots,check,edit,counts,db,file,path,origin,manager} = await fixture(t);
  assert.equal(await check(),'synced');
  assert.equal(await check(async()=>assert.fail('already current')),'current');
  await edit('- (2026-12-29) 小夏爱听书');
  assert.equal(await check(),'synced');
  await edit('');
  assert.equal(await check(),'synced');
  assert.deepEqual(counts(),[3,3]);
  db.exec('DELETE FROM memory_index_chunks_vec_rowids');
  assert.equal(groupIndexState(file,path,origin.fileHash),'incomplete');
  assert.equal(await check(async()=>({...manager,sync:async()=>{}})),'incomplete');
  assert.deepEqual(snapshots,[1,1,1,1]);
  assert.equal(await check(),'synced');
});

test('never sync a foreign workspace, account, source or unverified revision',async t=>{
  const {check,status,origin,counts,manager,target} = await fixture(t);
  const initial = {...status};
  for (const patch of [{backend:'other'},{dbPath:'foreign'},{workspaceDir:'other'},{sources:['memory','sessions']}]) {
    Object.assign(status,initial,patch);
    assert.equal(await check(),'unavailable');
  }
  Object.assign(status,initial);
  assert.equal(await check(async()=>{
    await writeFile(target,'123456788@g.us');
    return manager;
  }),'changed');
  await writeFile(target,'123456789@g.us');
  origin.sessionKey += '-other';
  assert.equal(await check(),'unverified');
  assert.deepEqual(counts(),[0,5]);
});

test('a failed or superseded publication cannot be acknowledged and can be retried',async t=>{
  const {check,manager,edit,counts} = await fixture(t);
  assert.equal(await check(async()=>null),'unavailable');
  await assert.rejects(check(async()=>({...manager,sync:async()=>{throw Error('offline');}})),/offline/);
  assert.equal(await check(async()=>({...manager,sync:async()=>{}})),'stale');
  assert.equal(await check(async()=>({...manager,sync:async()=>edit('- (2026-12-29) 读书会')})),'changed');
  assert.equal(await check(),'synced');
  assert.deepEqual(counts(),[1,4]);
});

test('the worker backs off after failure, recovers and stops without exposing diagnostics',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  let service!: { start():void; stop():void };
  const logs:string[]=[];
  const api = {registerService:(s:typeof service)=>{service=s;},
    logger:{info:(s:string)=>logs.push(s),warn:(s:string)=>logs.push(s)}} as unknown as OpenClawPluginApi;
  let calls = 0;
  registerGroupIndex(api,configFor(api),async()=>{
    if (++calls===1) throw Error('sensitive');
    return 'current';
  });
  const tick = async (ms:number) => {t.mock.timers.tick(ms);await new Promise<void>(r=>setImmediate(r));};
  service.start();
  await tick(0);
  await tick(60000);
  assert.equal(calls,1);
  await tick(60000);
  await tick(60000);
  assert.equal(calls,3);
  service.stop();
  await tick(60000);
  assert.equal(calls,3);
  assert.deepEqual(logs,['amadeus group memory index status=error','amadeus group memory index status=current']);
});
