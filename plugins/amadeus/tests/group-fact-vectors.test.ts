import assert from 'node:assert/strict';
import test from 'node:test';
import { FactVectors } from '../src/group-fact-vectors.js';

const scope = { dir:'workspace', path:'group', key:'key', hash:'first' };
const trusted = async()=>true;
const signal = new AbortController().signal;
const rows = Array.from({length:33},(_,i)=>({line:i+7,text:String(i)}));

test('partial batches stay hidden, unchanged facts survive reordering, deletion removes the reference',async()=>{
  const index = new FactVectors();
  const batches:string[][]=[];
  const provider = {
    embedBatch:async (inputs:string[])=>{batches.push(inputs);return inputs.map(x=>[1,Number(x)]);},
    embed:async()=>[0,1],
  };
  const query = (hash:string)=>index.search({...scope,hash},provider,'question',signal);
  assert.equal(await index.prepare(rows,scope.hash,provider,trusted,1),false);
  assert.equal(await query(scope.hash),undefined);
  assert.ok(await index.prepare(rows,scope.hash,provider,trusted));
  assert.deepEqual(batches.map(b=>b.length),[16,16,1]);
  assert.equal((await query(scope.hash))?.[0]?.startLine,39);
  assert.ok(await index.prepare(rows,scope.hash,provider,trusted));
  const revised=[{line:8,text:'2'},{line:50,text:'40'}];
  assert.ok(await index.prepare(revised,'second',provider,trusted));
  assert.equal(await query(scope.hash),undefined);
  assert.deepEqual(batches.slice(3),[['40']]);
  assert.deepEqual((await query('second'))?.map(r=>r.startLine),[50,8]);
});

test('no publication after a trust change, abort, malformed vector or revision during a query',async()=>{
  const index = new FactVectors();
  const provider = {embedBatch:async()=>[[1,2]],embed:async()=>[1,2]};
  const one=rows.slice(0,1);
  for(const invalid of [[],[[]],[[NaN]],[[0,0]]]) {
    await assert.rejects(index.prepare(one,scope.hash,{...provider,embedBatch:async()=>invalid},trusted));
  }
  let checks=0;
  assert.equal(await index.prepare(one,scope.hash,provider,async()=>++checks===1),false);
  assert.equal(await index.search(scope,provider,'query',signal),undefined);
  assert.ok(await index.prepare(one,scope.hash,provider,trusted));
  await assert.rejects(index.search(scope,{...provider,embed:async()=>[1]},'query',signal));
  assert.equal(await index.search(scope,provider,'query',AbortSignal.abort()),undefined);
  assert.equal(await index.search(scope,{...provider,embed:async()=>{
    await index.prepare(rows.slice(1,2),'changed',provider,trusted);
    return [1,2];
  }},'query',signal),undefined);
});
