import assert from 'node:assert/strict';
import test from 'node:test';
import { mobileReport, sources } from '../src/scoreboard.js';
import type { PubgDomainService, ToolEnvelope, NormalizedMatch } from '@rine-kit/pubg-domain';

test('rank lookup follows the selected team even when we win and encounter order differs from placement', async t => {
  const service = {} as PubgDomainService;
  const [us, first, second, other] = [71, 35, 88, 9].map(teamId => ({ teamId, accountId: 'account.p' + teamId }));
  const events = [
    { _T: 'LogMatchStart', characters: [us, first, second, other].map(character => ({ character })) },
    ...[first, second].map(victim => ({ _T: 'LogPlayerTakeDamage', attacker: us, victim,
      damageTypeCategory: 'Damage_Gun', damage: 20, damageCauserName: 'WeapAUG_C' })),
    ...[first, other, second].map((p, i) => ({ _T: 'LogPlayerKillV2', victim: p, killer: us,
      victimGameResult: { ...p, rank: i + 2 } })),
    { _T: 'LogMatchEnd', gameResultOnFinished: { results: [{ ...us, rank: 1 }] } },
  ].map((e, i) => ({ ...e, _D: new Date(i * 1000).toISOString() }));
  const game = { matchId: 'match', isCompetitive: true, shard: 'steam', gameMode: 'squad',
    players: [{ ...us, playerName: 'Test', rank: 1 }] } as NormalizedMatch;
  sources.set(service, {
    db: { getMatch: () => game }, archive: { read: async () => Buffer.from(JSON.stringify(events)) },
    api: { apiKey: 'fixture', baseUrl: 'https://example.invalid' },
  });
  const calls: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    calls.push(url);
    return Response.json({ data: url.endsWith('/seasons') ? [{ id: 'season', attributes: { isCurrentSeason: true } }] :
      { attributes: { rankedGameModeStats: { squad: { currentTier: { tier: 'Gold', subTier: 'I' } } } } } });
  });
  async function query(rankTeamRef?: string) {
    const result = await mobileReport(service, { status: 'ok', evidenceRefs: { matchIds: [game.matchId] } } as ToolEnvelope,
      '', undefined, undefined, { view: 'opponents', rankTeamRef });
    assert.ok(result && 'analysis' in result);
    assert.ok(!JSON.stringify(result.analysis).includes('account.'));
    return result.analysis.segments[0]!;
  }
  const list = await query();
  assert.deepEqual(list.teams!.map(x => x.rank), [1, 2, 3, 4]);
  assert.equal(list.enemies[1].teamRef, list.teams![3].teamRef);
  assert.equal((await query('different/88')).ranks, undefined);
  assert.equal(calls.length, 0);
  for (const [ref, player] of [[list.enemies[1].teamRef, second], [list.teams![0].teamRef, us],
    [list.teams![1].teamRef, first]] as const) {
    assert.equal((await query(ref)).ranks?.ranks[0].tier, 'Gold I');
    assert.ok(calls.at(-1)?.includes('/players/' + player.accountId + '/'));
  }
});
