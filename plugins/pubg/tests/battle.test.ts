import assert from 'node:assert/strict';
import test from 'node:test';
import { battle } from '../src/battle.js';
import { scoreboard } from '../src/scoreboard.js';
import { droppedReplyFacts } from '../src/evidence-guard.js';
import { currentRanks } from '../src/opponent-ranks.js';
import type { NormalizedMatch } from '@rine-kit/pubg-domain';

const a = { accountId: 'a', teamId: 1 },
  b = { accountId: 'b', teamId: 1 },
  v = { accountId: 'v', teamId: 2 };
const event = (_T: string, s: number, data: object) => ({ _T, _D: new Date(s * 1000).toISOString(), ...data });
const shot = {
  attacker: a,
  victim: v,
  damage: 10,
  attackId: 2,
  damageTypeCategory: 'Damage_Gun',
  damageCauserName: 'WeapAUG_C',
};
function round() {
  return battle(
    [
      event('LogMatchStart', 0, { characters: [a, b, v].map((character) => ({ character })) }),
      event('LogPlayerMakeGroggy', 1, { attacker: a, victim: b, dBNOId: 1 }),
      event('LogPlayerAttack', 2, { attacker: a, attackId: 2, weapon: { itemId: 'Item_Weapon_AUG_C' } }),
      event('LogPlayerTakeDamage', 2, shot),
      event('LogPlayerTakeDamage', 2, shot),
      event('LogPlayerTakeDamage', 3, { ...shot, attacker: v, victim: a }),
      event('LogPlayerMakeGroggy', 4, { ...shot, dBNOId: 2 }),
      event('LogPlayerRevive', 7, { victim: v }),
      event('LogPlayerMakeGroggy', 8, { ...shot, dBNOId: 3 }),
      event('LogPlayerKillV2', 10, { killer: a, victim: v, dBNOId: 3 }),
      event('LogMatchEnd', 15, {
        gameResultOnFinished: {
          results: [
            { accountId: 'a', rank: 1 },
            { accountId: 'b', rank: 1 },
          ],
        },
      }),
    ] as Parameters<typeof battle>[0],
    ['a', 'b'],
  )!;
}
test('friendly fire, duplicate hit and revive do not inflate opening, accuracy or personal credit', () => {
  const r = round(),
    p = r.players.get('a')!;
  assert.deepEqual([p.knocks, p.converted, p.revived, p.opening, r.players.get('b')!.down], [2, 1, 1, 1, 0]);
  assert.deepEqual([r.us.hits, r.us.shots, r.us.fights, r.us.mutualIntact], [1, 1, 1, 1]);
  assert.deepEqual(r.champion, r.us);
  assert.equal(battle([], ['a']), undefined);
});
test('mobile rows sort tied KD by average, keep missing data unknown and guard the exact card', () => {
  const games = [
    {
      matchId: 'one',
      gameMode: 'squad',
      players: ['a', 'b'].map((id, i) => ({
        accountId: id,
        playerName: 'Player_' + id,
        rank: 1,
        kills: 1,
        deaths: 1,
        damage: 100 + i,
        dbnos: 2,
        assists: 1,
        revives: 1,
        headshotKills: 1,
        longestKill: 50,
      })),
    },
  ] as NormalizedMatch[];
  const { text } = scoreboard(games, new Map([['one', round()]]), '昨日战绩');
  assert.match(text, /🥇 \*\*Player_b/);
  assert.match(text, /50.0%/);
  assert.match(scoreboard(games, new Map(), '昨日战绩').text, /遥测覆盖 0\/1/);
  const receipt = {
    cardVersion: 2,
    status: 'ok',
    coverage: { complete: true, status: 'OK' },
    displayText: text,
    presentation: {
      type: 'pubg_stats',
      status: 'ok',
      operation: 'report',
      groupBy: 'player',
      rows: [{ label: 'Player_a', values: { kd: 1 } }],
    },
  };
  const messages = [
    { role: 'user' },
    { role: 'toolResult', toolName: 'pubg_query_stats', content: JSON.stringify(receipt) },
  ];
  assert.deepEqual(droppedReplyFacts(messages, text), []);
  assert.ok(droppedReplyFacts(messages, text.slice(0, 80)).length);
});
test('unavailable season API never implies unranked', async () => {
  const result = await currentRanks(undefined, ['account.a'], 'squad');
  assert.equal(result.missing, 1);
  assert.deepEqual(result.ranks, []);
});
