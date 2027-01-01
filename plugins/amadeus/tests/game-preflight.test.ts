import assert from 'node:assert/strict';
import { test } from 'node:test';
import { matchGame, planTimeout } from '../src/capabilities/ibm5100/game-preflight.js';

const library = [{ appId: 9, name: 'Orbit' }];
const input = { target: 'Orbit' };
const live = () => true;

test('only the game lookup gets two bounded attempts, aborted or ambiguous requests stop immediately', async t => {
  const task = new AbortController();
  const limits: AbortController[] = [];
  t.mock.method(AbortSignal, 'timeout', (ms: number) => {
    assert.equal(ms, 15_000);
    const limit = new AbortController();
    limits.push(limit);
    return limit.signal;
  });
  const timeout = async () => { limits.at(-1)!.abort(); return { appId: 9 }; };
  assert.equal(await matchGame(input, library, timeout, task.signal, live), 'match_timeout');
  assert.equal(limits.length, 2);
  for (const choice of [{}, { appId: 9, more: true }, { appId: '9' }, null, { appId: 10 }]) {
    let count = 0;
    assert.equal(await matchGame(input, library, async () => { count++; return choice; }, task.signal, live), 'ambiguous');
    assert.equal(count, 1);
  }
  assert.equal(await matchGame(input, [...library, ...library], async () => ({ appId: 9 }), task.signal, live), 'ambiguous');
  let calls = 0;
  const abort = async () => { calls++; task.abort(); };
  assert.equal(await matchGame(input, library, abort, task.signal, live), 'forbidden');
  assert.equal(calls, 1);
});

test('owner and members share startup budgets, with extra time only for an explicit update', () => {
  assert.equal(planTimeout(['wake', 'boost_start', 'launch'], 0), 480_000);
  assert.equal(planTimeout(['wake', 'update', 'launch'], 0), 600_000);
  assert.equal(planTimeout(['launch'], 0), 360_000);
  assert.equal(planTimeout(['boost_pause', 'boost_exit'], 210_000), 210_000);
});
