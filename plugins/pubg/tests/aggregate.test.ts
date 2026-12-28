import test from 'node:test';
import assert from 'node:assert/strict';
import { aggregate, validPlan } from '../src/aggregate.js';
import type { NormalizedMatch } from '@rine-kit/pubg-domain';

const plan: Parameters<typeof aggregate>[2] = {
  side: 'ours',
  event: 'down',
  where: [],
  groupBy: [],
  related: 'hit',
  relatedWhere: [],
  withinSeconds: 5,
  direction: 'after',
  member: 'teammate',
  opponent: 'sameTeam',
  sameKnock: false,
};
const match = {
  matchId: 'm',
  gameMode: 'squad',
  isCompetitive: true,
  players: [{ accountId: 'a', playerName: 'Alpha' }],
} as NormalizedMatch;
const person = (accountId: string, teamId: number, x = 0) => ({ accountId, teamId, location: { x, y: 0 } });
const a = person('a', 1),
  b = person('private-mate', 1),
  x = person('x', 2, 2000),
  y = person('private-enemy', 2),
  z = person('z', 3);
const event = (_T: string, ms: number, more: object) => ({ _T, _D: new Date(ms).toISOString(), ...more });
const hit = (ms: number, attacker: object, victim: object) =>
  event('LogPlayerTakeDamage', ms, { attacker, victim, damage: 35 });
const archive = {
  read: async (id: string) =>
    id === 'm'
      ? Buffer.from(
          JSON.stringify([
            event('LogMatchStart', 0, { characters: [a, b, x, y, z].map((character) => ({ character })) }),
            hit(1000, b, x),
            event('LogPlayerMakeGroggy', 2000, { attacker: person('', 0), victim: b }),
            event('LogPlayerMakeGroggy', 2500, { attacker: a, victim: b }),
            event('LogPlayerMakeGroggy', 3000, { attacker: x, victim: a, dBNOId: 1 }),
            hit(3000, b, x),
            hit(3010, a, x),
            hit(3020, b, z),
            hit(8000, b, y),
            hit(8001, b, x),
            event('LogPlayerRevive', 9000, { reviver: b, victim: a, dBNOId: 2 }),
            event('LogMatchEnd', 15000, { gameResultOnFinished: { results: [{ accountId: 'x', rank: 1 }] } }),
          ]),
        )
      : null,
} as Parameters<typeof aggregate>[1];
async function run(change: Partial<typeof plan> = {}) {
  const res = await aggregate([match], archive, { ...plan, ...change });
  assert.equal(res.status, 'ok');
  assert.doesNotMatch(JSON.stringify(res), /private-/);
  return res.rows![0];
}

test('strict order, inclusive window, nearest eligible teammate, victim and enemy team identity', async () => {
  const after = await run();
  assert.deepEqual([after.count, after.matched, after.meanDelaySec], [1, 1, 5]);
  assert.equal((await run({ opponent: 'same' })).matched, 0);
  assert.equal((await run({ withinSeconds: 4 })).matched, 0);
  assert.equal((await run({ direction: 'before' })).meanDelaySec, 2);
  assert.equal(
    (await run({ related: 'rescued', withinSeconds: 10, member: 'same', opponent: 'any', sameKnock: true }))
      .matched,
    0,
  );
});
test('arbitrary paired filters, group keys, missing coverage and no cross-match event joins', async () => {
  const r = await run({
    where: [{ field: 'distance', op: 'gte', value: '20' }],
    groupBy: ['range', 'player'],
    relatedWhere: [{ field: 'damage', op: 'gt', value: '35' }],
  });
  assert.deepEqual(r.group, { mode: 'squad', side: 'ours', range: '<50', player: 'Alpha' });
  assert.equal(r.matched, 0);
  const result = await aggregate([match, { ...match, matchId: 'missing' }], archive, plan);
  assert.equal(result.status, 'partial');
  assert.equal(result.verified, 1);
  assert.equal((await aggregate([{ ...match, isCompetitive: false }], archive, plan)).status, 'error');
  assert.equal(
    (
      await aggregate([match], archive, {
        ...plan,
        event: 'hit',
        related: 'none',
        withinSeconds: 0,
        member: 'any',
        opponent: 'any',
      })
    ).rows![0].totalDamage,
    210,
  );
});
test('invalid predicates and executable input are rejected', () => {
  for (const change of [
    { withinSeconds: 121 },
    { event: 'arbitrary' },
    { sql: 'select' },
    { where: [{ field: 'player', op: 'gt', value: '1' }] },
    { groupBy: ['__proto__'] },
    { where: [{ field: 'phase', op: 'eq', value: 'NaN' }] },
  ])
    assert.equal(validPlan({ ...plan, ...change }), false);
});
