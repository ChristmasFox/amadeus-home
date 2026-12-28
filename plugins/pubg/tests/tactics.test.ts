import assert from 'node:assert/strict';
import test from 'node:test';
import { scopeMatchReviewFacts } from '@rine-kit/pubg-domain';
import { jsonToolResult } from '../src/index.js';
import { tacticalReview, tacticsRow } from '../src/tactics.js';
import { FIXTURES } from './shared-glue-fixtures.js';

const facts = {
  match: { matchId: 'm1' }, squad: { placement: 3 }, players: [{ playerId: 'a', playerName: 'A', keyOperations: [] }],
  combat: { events: [] }, specialEvents: [], fights: [{ participants: ['a'], evidenceIds: ['telemetry-1'] }],
  evidence: [{ id: 'evidence-fight-1', eventIds: ['telemetry-1', 'other'] }],
};
const tool = 'pubg_get_review_facts';
const input = { ...FIXTURES.match_list!.envelope, queryResolved: { tool, categories: ['tactics'] } };
test('cached aggregate registers only indexed events in scope and rejects unknown references before sharing', () => {
  const scoped = scopeMatchReviewFacts(facts as never, ['a']);
  assert.deepEqual(scoped.evidence.map(e => e.id), ['telemetry-1']);
  for (const id of ['telemetry-1', 'other', 'unindexed']) {
    let shared = false;
    const result = jsonToolResult(tool, { ...input, data: { facts: scoped,
      derivedAnalysis: { turningPoints: [{ text: 'moment', evidenceIds: [id] }] },
    } } as never, 'Asia/Shanghai', (_, text) => { shared = true; return { text }; });
    const wire = JSON.parse(result.content[0].text);
    assert.equal(shared, id === 'telemetry-1');
    assert.equal(wire.status, shared ? 'ok' : 'error');
    assert.equal(wire.status, result.details.status);
    if (!shared) assert.equal(wire.error.code, 'presentation_invalid');
  }
});

const victim = { accountId: 'a', teamId: 1 };
const attacker = { accountId: 'b', teamId: 2 };
const events = [
  { _T: 'LogMatchStart', characters: [{ character: victim }, { character: attacker }] },
  { _T: 'LogPlayerMakeGroggy', victim, attacker },
  { _T: 'LogPlayerRevive', victim, reviver: { accountId: 'untracked', teamId: 1 } },
  { _T: 'LogPlayerKillV2', victim, killer: attacker },
  { _T: 'LogPlayerMakeGroggy', victim, attacker },
  { _T: 'LogPlayerKillV2', victim, killer: attacker },
  { _T: 'LogMatchEnd', gameResultOnFinished: { results: [{ ...attacker, rank: 1, stats: { killCount: 2 } }] } },
].map((e, i) => ({ ...e, _D: new Date(1000 * i).toISOString() }));

test('untracked revive, multiple lives and champion settlement stay distinct', () => {
  const row = tacticsRow(events, facts);
  assert.deepEqual(row?.downs.map(d => d[5]), ['revived', 'died']);
  assert.equal(row?.deaths.length, 2);
  assert.equal(row?.champion?.kills, 2);
  assert.equal(tacticsRow(events.slice(0, -1), facts)?.champion, null);
});

test('period keeps gaps in order and does not read failed or out-of-range reviews', async () => {
  const reviews = Array.from({ length: 33 }, (_, i) => ({ matchId: String(i), status: i === 1 ? 'partial' : 'ok', data: { facts } }));
  const read = async (id: string) => {
    assert.notEqual(id, '1');
    return id === '0' ? null : new TextEncoder().encode(JSON.stringify(events));
  };
  const data = { reviews };
  const tactics = await tacticalReview({ ...input, data } as never, { read });
  assert.equal(tactics?.rows.length, 32);
  assert.deepEqual(tactics?.rows.slice(0, 2), [null, null]);
  assert.equal(tactics?.rows[2]?.champion?.kills, 2);
  const out = jsonToolResult('pubg_get_period_review', { ...input, data: { reviews, tactics } } as never);
  const wire = JSON.parse(out.content[0].text);
  assert.equal(wire.status, 'partial');
  assert.match(wire.replyGuide, /赛后教练/);
  assert.match(wire.replyGuide, /不要按局列流水账/);
  assert.equal(wire.tactics.total, 33);
  assert.equal(wire.tactics.totals.fatalDowns, wire.tactics.rows.length - 2);
  assert.equal(wire.tactics.totals.finalPairsWithin10s, 0);
  assert.equal(out.details.status, wire.status);
  assert.ok(out.content[0].text.length <= 18000);
});

test('last two fatal knocks use actual attacker, subsecond times and horizontal locations only', () => {
  const mate = { accountId: 'c', teamId: 1 };
  const sample = [
    { _T: 'LogMatchStart', characters: [victim, mate, attacker].map(character => ({ character })) },
    { _T: 'LogPlayerMakeGroggy', attacker, victim: { ...victim, location: { x: 0, y: 0 } } },
    { _T: 'LogPlayerMakeGroggy', attacker, victim: { ...mate, location: { x: 300, y: 400 } } },
    { _T: 'LogPlayerKillV2', victim },
    { _T: 'LogPlayerKillV2', victim: mate },
  ].map((e, i) => ({ ...e, _D: new Date(1250 * i).toISOString() }));
  const row = tacticsRow(sample, { ...facts, players: [...facts.players, { playerId: 'c', playerName: 'C' }] });
  assert.deepEqual(row?.finalPair, { teammateHit: false, seconds: 1.25, meters: 5, sameTeam: true, samePlayer: true });
  const players = [...facts.players, { playerId: 'c', playerName: 'C' }];
  const hit = { _T: 'LogPlayerTakeDamage', _D: new Date(2000).toISOString(), attacker: mate, victim: attacker, damage: 10 };
  for (const [event, expected] of [
    [hit, true], [{ ...hit, damage: 0 }, false], [{ ...hit, attacker: victim }, false],
    [{ ...hit, victim: { ...attacker, teamId: 3 } }, false], [{ ...hit, _D: sample[2]._D }, false],
  ] as const) {
    const raw = [...sample.slice(0, 2), event, ...sample.slice(2)];
    assert.equal(tacticsRow(raw, { ...facts, players })?.finalPair?.teammateHit, expected);
  }
  assert.equal(tacticsRow(events, facts)?.finalPair, null);
});
