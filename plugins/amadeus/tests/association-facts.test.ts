import assert from 'node:assert/strict';
import test from 'node:test';
import { checkedEntries, interpret } from '../src/association-updates.js';
import { contentHash } from '../src/memory-store.js';

const rows = [{ text: '我喜欢咖啡', day: '2026-12-11', automatic: true },
  { text: '我喜欢数学', day: '2026-12-10', automatic: false }];
const body = '以后只喝茶';
const facts = [{ text: '我只喝茶', temporary: false, quote: '只喝茶' }];
const analyze = (answer: unknown, write = true, hash?: string) =>
  interpret(async () => answer, body, Date.parse('2026-12-13'), rows, hash, write);

test('observation needs exact supporting text, bounded unique facts and a valid reference', async () => {
  for (const response of [null, undefined, {}, {facts:[]}, {facts, reference:1}, {facts, usedPrevious:true},
    {facts:[...facts,...facts]}, {facts:[{...facts[0],quote:'喝咖啡'}]}, {facts:[{...facts[0],text:'<tag>'}]},
    {facts, retire:[0]}, {facts, revise:true, retire:[1]}, {facts, select:[2]}, {facts, select:[0,0]},
    {facts, select:['0']}, {facts, retire:[-1]}, {facts:[{ ...facts[0], temporary:'yes' }]}]) {
    assert.equal((await analyze(response))?.plan, undefined);
  }
  assert.equal((await analyze({facts}, false))?.plan, undefined);
});
test('a correction binds to the exact automatic snapshot and cannot overwrite an explicit note', async () => {
  const plan = (await analyze({ facts, retire:[0], revise:true, reference:0 }))!.plan!;
  assert.equal(plan.reference, contentHash(facts[0]!.text));
  assert.deepEqual(checkedEntries(rows, plan)[0]?.supersedes,[rows[0]]);
  assert.deepEqual(checkedEntries(rows.slice().reverse(), plan),[]);
  assert.deepEqual(checkedEntries(rows.map(row => ({...row, automatic:false})),plan),[]);
});
test('selection is scoped and the previous reference must exist in automatic notes', async () => {
  const result = await analyze({select:[1]}, false);
  assert.match(result!.cue!, /数学/u);
  assert.doesNotMatch(result!.cue!, /咖啡/u);
  assert.equal(await analyze({usedPrevious:true}, false, contentHash(rows[1]!.text)),undefined);
  assert.match((await analyze({usedPrevious:true}, false, contentHash(rows[0]!.text)))!.cue!,/咖啡/u);
});
