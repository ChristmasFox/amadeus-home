import assert from 'node:assert/strict';
import test from 'node:test';
import { boundedSearch, fitsPage, noteCost, PAGE_LIMIT, queryViews, vectorOrder } from '../src/group-vectors.js';

test('cancel slow embedding calls without waiting for the provider', async()=>{
  let signal:AbortSignal|undefined;
  assert.deepEqual(await boundedSearch(async (_,s)=>{
    signal=s;
    return new Promise<never>(()=>{});
  },'上回那件事',5),[]);
  assert.ok(signal?.aborted);
  assert.deepEqual(await boundedSearch(async()=>{throw Error('offline');},'那次'),[]);
});

test('scope, vector evidence and overlapping references at increasing corpus sizes',()=>{
  for (const count of [100,1000,10000]) {
    const rows = Array.from({length:count},(_,i)=>({line:i+1,text:String(i)}));
    const hit = {source:'memory',path:'group',startLine:count,endLine:count,vectorScore:0.8};
    const unrelated = [{...hit,path:'other'},{...hit,source:'sessions'},{...hit,vectorScore:0},
      {...hit,startLine:-1},{...hit,vectorScore:NaN},{...hit,startLine:count+1}];
    assert.equal(vectorOrder(rows,'group',unrelated,false),rows);
    const hits = [...unrelated,hit,{...hit,startLine:count-1},{...hit,startLine:2,endLine:2}];
    assert.deepEqual(vectorOrder(rows,'group',hits,false),[rows[1],...rows.slice(-2)]);
    const all = vectorOrder(rows,'group',hits,true);
    assert.equal(all.length,count);
    assert.equal(new Set(all).size,count);
  }
});

test('a seventh independent range survives alongside overlaps and screened gaps',()=>{
  const rows = Array.from({length:122},(_,i)=>({line:3*i+8,text:'第'+i+'次活动'}));
  const hits = Array.from({length:7},(_,i)=>({
    startLine:i*30+7,endLine:i*30+28,vectorScore:0.9-i*0.1,source:'memory',path:'group',
  }));
  const page = vectorOrder(rows,'group',[...hits,...hits].reverse(),false);
  assert.ok(page.includes(rows[60]!));
  assert.equal(page[0],rows[0]);
  assert.equal(new Set(page).size,page.length);
  assert.equal(fitsPage(page),true);
  assert.ok(page.length<rows.length);
});

test('a long secondary list cannot crowd out direct, contextual or distant evidence',()=>{
  for (const count of [100,1000,10000]) {
    const rows=Array.from({length:count},(_,i)=>({line:i+1,text:'资料"\\'.repeat(34)+i}));
    const hit={source:'memory',path:'group',startLine:1,endLine:count,vectorScore:0.9};
    const last={...hit,startLine:count,vectorScore:0.1};
    const middle={...hit,startLine:count/2,endLine:count/2};
    const page=vectorOrder(rows,'group',[hit],false,[[hit,last],[last],[middle]]);
    assert.deepEqual(page.slice(0,4),[rows[0],rows[1],rows.at(-1),rows[count/2-1]]);
    assert.equal(fitsPage(rows),false);
    assert.ok(fitsPage(page));
    assert.ok(2+page.reduce((size,r,i)=>size+noteCost(i,r.text),0)<=PAGE_LIMIT);
    assert.equal(new Set(page).size,page.length);
  }
});

test('overlapping search views preserve Unicode and do not rewrite the model question',()=>{
  const message='🌙'.repeat(14)+'🎨'.repeat(14);
  const context=[{text:'活动'}];
  assert.deepEqual(queryViews(message,[],false),[message]);
  const views=queryViews(message,context,true);
  assert.equal(views.length,4);
  assert.equal(views[0],message);
  assert.equal(JSON.parse(views[1]!).message,message);
  assert.equal(views[2],'🌙'.repeat(14)+'🎨'.repeat(3));
  assert.equal(views[3],'🌙'.repeat(3)+'🎨'.repeat(14));
});

test('service and turn share only the active, verified workspace, account and revision', async()=>{
  const worker = await import('../src/group-vectors.js?worker' as string);
  const turn = await import('../src/group-vectors.js?turn' as string);
  const api = {runtime:{agent:{resolveAgentDir:()=>'/agent'}}};
  const scope = {dir:'/workspace',key:'main',path:'note',hash:'revision'};
  const manager = {status:()=>({backend:'builtin',workspaceDir:scope.dir,dbPath:'/agent/openclaw-agent.sqlite',sources:['memory']})};
  let active = true;
  assert.equal(await worker.prepareGroupVectors(api,()=>active,scope,async()=>manager),true);
  assert.equal(turn.preparedGroupSearch({...scope})?.manager,manager);
  for (const field of Object.keys(scope)) assert.equal(turn.preparedGroupSearch({...scope,[field]:'other'}),undefined);
  active = false;
  assert.equal(turn.preparedGroupSearch(scope),undefined);
  assert.equal(await worker.prepareGroupVectors(api,()=>true,{...scope,dir:'/foreign'},async()=>manager),false);
  assert.equal(turn.preparedGroupSearch(scope),undefined);
});
