import assert from 'node:assert/strict';
import test from 'node:test';
import { boundedSearch, vectorOrder } from '../src/group-vectors.js';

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
