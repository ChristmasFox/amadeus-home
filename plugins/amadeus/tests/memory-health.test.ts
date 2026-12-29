import assert from 'node:assert/strict';
import test from 'node:test';
import { boundedInference } from '../src/memory-health.js';

test('only fast transport failure retries once inside the first selection budget', async () => {
  for (const [value,elapsed,retries] of [[undefined,200,1],[undefined,4400,0],[{},1,0],[null,2,0],[{expand:true},3,0]] as const) {
    const budgets:number[] = [];
    let count = 0;
    const select = boundedInference(ms=>async()=>{
      budgets.push(ms);
      return value;
    },()=>count++,()=>budgets.length ? elapsed : 0);
    assert.equal(await select('test',{}),value);
    assert.equal(count,retries);
    assert.deepEqual(budgets,retries ? [5500,5300] : [5500]);
  }
});

test('a 5011ms answer fits the first pass without extending later expansion',async()=>{
  const answer = {index:0, kind:'shared', relation:'answer', safe:true};
  const budgets:number[] = [];
  const select = boundedInference(ms=>async()=>{
    budgets.push(ms);
    return 5011 < ms ? answer : undefined;
  },()=>assert.fail('no time for a second attempt'),()=>budgets.length*5011);
  assert.equal(await select('test',{}),answer);
  assert.equal(await select('test',{}),undefined);
  assert.deepEqual(budgets,[5500,4500]);
});
