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

const replay = (events: object[]) =>
  ({
    read: async () =>
      Buffer.from(
        JSON.stringify([
          event('LogMatchStart', 0, { characters: [a, b, x, y, z].map((character) => ({ character })) }),
          ...events,
          event('LogMatchEnd', 180000, { gameResultOnFinished: { results: [{ accountId: 'x', rank: 1 }] } }),
        ]),
      ),
  }) as Parameters<typeof aggregate>[1];

test('engagements use all combat before filtering; first anchor sets timing, group and member', async () => {
  const raw = replay([
    hit(1, a, x),
    hit(2000, a, x),
    hit(2500, b, x),
    event('LogPlayerMakeGroggy', 6200, { attacker: x, victim: a, dBNOId: 12 }),
    hit(30000, x, b),
    hit(60000, a, y),
    hit(90001, a, x),
    hit(93000, a, z),
  ]);
  const query = { ...plan, event: 'hit', related: 'down', member: 'same' } as const;
  const calc = async (change: Partial<typeof plan>) =>
    (await aggregate([match], raw, { ...query, ...change })).rows!;
  const [events] = await calc({});
  assert.deepEqual([events.count, events.matched], [6, 1]);
  const [fights] = await calc({ unit: 'encounter' });
  assert.deepEqual([fights.count, fights.matched], [3, 0]);
  assert.equal(
    (await calc({ unit: 'encounter', groupBy: ['player'] })).reduce((s, r) => s + r.count, 0),
    4,
  );
  const [targets] = await calc({ unit: 'target' });
  assert.equal(targets.count, 3);
  const separate = await aggregate([match, { ...match, matchId: 'm2' }], raw, { ...query, unit: 'target' });
  assert.equal(separate.rows![0].count, 6);
});

test('one knock can follow multiple hits; repeat knocks after rescue stay distinct', async () => {
  const down = (t: number, id: number) => event('LogPlayerMakeGroggy', t, { attacker: x, victim: a, dBNOId: id });
  const raw = replay([
    hit(100, a, x),
    hit(200, a, x),
    down(500, 1),
    down(501, 1),
    event('LogPlayerRevive', 10000, { reviver: b, victim: a, dBNOId: 1 }),
    down(13000, 2),
  ]);
  const events = await aggregate([match], raw, { ...plan, event: 'hit', related: 'down', member: 'same' });
  assert.deepEqual([events.rows![0].matched, events.rows![0].distinctRelated], [2, 1]);
  const byKnock = await aggregate([match], raw, {
    ...plan,
    unit: 'knock',
    related: 'rescued',
    member: 'same',
    opponent: 'any',
    sameKnock: true,
    withinSeconds: 20,
  });
  assert.deepEqual([byKnock.rows![0].count, byKnock.rows![0].matched, byKnock.collapsed], [2, 1, 1]);
  assert.equal(validPlan({ ...plan, event: 'hit', unit: 'knock' }), false);
  assert.equal(validPlan({ ...plan, event: 'revive', unit: 'target', opponent: 'any' }), false);
});

test('daily investigations keep exact scope, reject bad or repeated plans and discard incomplete results', async () => {
  const { investigateDay } = await import('../src/daily-investigation.js');
  const q = { ...plan, unit: 'knock' };
  const ask = async () => [
    q,
    { ...q },
    { ...q, selector: { type: 'last_n_matches' } },
    { ...q, withinSeconds: 2 },
    { ...q, withinSeconds: 1 },
  ];
  let reads = 0;
  const result = await investigateDay(
    [match],
    {
      read(id) {
        reads++;
        return archive.read(id);
      },
    },
    {},
    ask,
  );
  assert.equal(reads, 1);
  assert.deepEqual(
    result.map((r) => r.plan?.withinSeconds),
    [5, 2],
  );
  assert.deepEqual(await investigateDay([match, { ...match, matchId: 'missing' }], archive, {}, ask), []);
  assert.deepEqual(
    await investigateDay([match], archive, {}, async () => {
      throw Error('offline');
    }),
    [],
  );
  assert.deepEqual(await investigateDay([{ ...match, gameMode: 'duo' }], archive, {}, ask), []);
});

test('paired review counts joint outcomes only on identical filtered anchors across games', async () => {
  const { investigateDay } = await import('../src/daily-investigation.js');
  const raw = replay([
    hit(1000, x, a),
    hit(1200, x, a),
    hit(1500, b, x),
    event('LogPlayerMakeGroggy', 2000, { attacker: x, victim: a, dBNOId: 1 }),
    hit(41000, x, a),
    hit(42000, b, x),
    hit(81000, x, a),
    event('LogPlayerMakeGroggy', 82000, { attacker: x, victim: a, dBNOId: 2 }),
    hit(121000, x, a),
    hit(161000, x, a),
  ]);
  const first = { ...plan, event: 'hurt', unit: 'encounter' };
  const second = { ...first, related: 'down', member: 'same' };
  const results = await investigateDay([match, { ...match, matchId: 'm2' }], raw, {}, async () => [
    first,
    second,
    { ...second, groupBy: ['size'] },
    { ...second, where: [{ field: 'range', op: 'eq', value: '<50' }] },
  ]);
  assert.equal(results.length, 4);
  assert.deepEqual(results[0].paired, [
    {
      queryB: 2,
      rows: [
        {
          group: { mode: 'squad', side: 'ours' },
          withA: { matched: 2, count: 4 },
          withoutA: { matched: 2, count: 6 },
        },
      ],
    },
  ]);
  assert.doesNotMatch(JSON.stringify(results), /private-|m2/);
  assert.deepEqual(await investigateDay([match], raw, {}, async () => [first, second], AbortSignal.abort()), []);
});
