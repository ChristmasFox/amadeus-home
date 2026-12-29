import assert from 'node:assert/strict';
import test from 'node:test';
import { boundedInference } from '../src/memory-health.js';

test('only fast transport failure retries once inside the original selection budget', async () => {
  for (const [value,elapsed,retries] of [[undefined,200,1],[undefined,4400,0],[{},1,0],[null,2,0],[{expand:true},3,0]] as const) {
    const budgets:number[] = [];
    let count = 0;
    const select = boundedInference(ms=>async()=>{
      budgets.push(ms);
      return value;
    },()=>count++,()=>budgets.length ? elapsed : 0);
    assert.equal(await select('test',{}),value);
    assert.equal(count,retries);
    assert.deepEqual(budgets,retries ? [4500,4300] : [4500]);
  }
});
