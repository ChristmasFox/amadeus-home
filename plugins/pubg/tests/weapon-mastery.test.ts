import assert from 'node:assert/strict';
import test from 'node:test';
import {
  WeaponMasteryParameters,
  fetchWeaponMastery,
  normalizePubgApiKey,
  parseWeaponMasterySummaries,
  selectWeaponMastery,
} from '../src/weapon-mastery.js';

const SAMPLE_PAYLOAD = {
  data: {
    attributes: {
      weaponSummaries: {
        Item_Weapon_PanzerFaust100M_C: {
          XPTotal: 828055,
          LevelCurrent: 91,
          TierCurrent: 4,
          StatsTotal: { Kills: 0, Groggies: 0, DamagePlayer: 0, HeadShots: 0, Defeats: 0, MostKillsInAGame: 0, MostGroggiesInAGame: 0, LongestDefeat: 0 },
          OfficialStatsTotal: { Kills: 12, Groggies: 9, DamagePlayer: 1492, HeadShots: 0, Defeats: 0, MostKillsInAGame: 2, MostGroggiesInAGame: 0, LongestKill: 38 },
          CompetitiveStatsTotal: { Kills: 872, Groggies: 889, DamagePlayer: 112450, HeadShots: 0, Defeats: 0, MostKillsInAGame: 5, MostGroggiesInAGame: 0, LongestKill: 78 },
        },
        Item_Weapon_Mortar_C: {
          XPTotal: 32303,
          LevelCurrent: 11,
          TierCurrent: 0,
          StatsTotal: { Kills: 0, Groggies: 0, DamagePlayer: 0, HeadShots: 0, Defeats: 0, MostKillsInAGame: 0, MostGroggiesInAGame: 0, LongestDefeat: 0 },
          OfficialStatsTotal: { Kills: 0, Groggies: 0, DamagePlayer: 0, HeadShots: 0, Defeats: 0, MostKillsInAGame: 0, MostGroggiesInAGame: 0, LongestKill: 0 },
          CompetitiveStatsTotal: { Kills: 5, Groggies: 8, DamagePlayer: 923, HeadShots: 0, Defeats: 0, MostKillsInAGame: 4, MostGroggiesInAGame: 0, LongestKill: 445 },
        },
        Item_Weapon_Unused_C: {
          XPTotal: 0,
          LevelCurrent: 1,
          TierCurrent: 0,
          StatsTotal: { Kills: 0, Groggies: 0, DamagePlayer: 0, HeadShots: 0, Defeats: 0, MostKillsInAGame: 0, MostGroggiesInAGame: 0, LongestDefeat: 0 },
          OfficialStatsTotal: { Kills: 0, Groggies: 0, DamagePlayer: 0, HeadShots: 0, Defeats: 0, MostKillsInAGame: 0, MostGroggiesInAGame: 0, LongestKill: 0 },
          CompetitiveStatsTotal: { Kills: 0, Groggies: 0, DamagePlayer: 0, HeadShots: 0, Defeats: 0, MostKillsInAGame: 0, MostGroggiesInAGame: 0, LongestKill: 0 },
        },
      },
    },
  },
};

test('normalizePubgApiKey strips optional Bearer prefix and whitespace', () => {
  assert.equal(normalizePubgApiKey('  Bearer abc.def.ghi \n'), 'abc.def.ghi');
  assert.equal(normalizePubgApiKey('bearer xyz123'), 'xyz123');
  assert.equal(normalizePubgApiKey('raw-key-only'), 'raw-key-only');
  assert.equal(normalizePubgApiKey(undefined), '');
});

test('parseWeaponMasterySummaries aggregates official + competitive and sorts by kills', () => {
  const weapons = parseWeaponMasterySummaries(SAMPLE_PAYLOAD);
  assert.equal(weapons.length, 3);
  const panzer = weapons[0]!;
  assert.equal(panzer.weaponId, 'Item_Weapon_PanzerFaust100M_C');
  assert.equal(panzer.level, 91);
  assert.equal(panzer.tier, 4);
  assert.equal(panzer.total.kills, 884);
  assert.equal(panzer.total.groggies, 898);
  assert.equal(panzer.total.damage, 113942);
  assert.equal(panzer.total.longestKill, 78);
  assert.equal(panzer.official.kills, 12);
  assert.equal(panzer.competitive.kills, 872);
  assert.equal(panzer.legacyStatsTotal, undefined);
});

test('selectWeaponMastery matches full weaponId or returns non-zero catalog for semantic LLM matching', () => {
  const weapons = parseWeaponMasterySummaries(SAMPLE_PAYLOAD);
  const exact = selectWeaponMastery(weapons, 'item_weapon_panzerfaust100m_c');
  const partial = selectWeaponMastery(weapons, 'panzerfaust', 1);
  assert.equal(partial.matched, false);
  assert.equal(partial.weapons.length, 2);
  assert.equal(exact.matched, true);
  assert.deepEqual(exact.weapons.map(w => w.weaponId), ['Item_Weapon_PanzerFaust100M_C']);

  const chinese = selectWeaponMastery(weapons, '火箭筒');
  assert.equal(chinese.matched, false);
  assert.deepEqual(chinese.weapons.map(w => w.weaponId), ['Item_Weapon_PanzerFaust100M_C', 'Item_Weapon_Mortar_C']);

  const all = selectWeaponMastery(weapons, undefined, 1);
  assert.equal(all.matched, false);
  assert.equal(all.weapons.length, 1);
});

test('fetchWeaponMastery sends single Bearer header and parses official response', async () => {
  let seenAuth = '';
  let seenUrl = '';
  const weapons = await fetchWeaponMastery({
    accountId: 'account.29044012052444c0848d617ba100fe1e',
    apiKey: 'Bearer test-token-123',
    fetchImpl: (async (url: string | URL | Request, init?: RequestInit) => {
      seenUrl = String(url);
      seenAuth = String((init?.headers as Record<string, string>)?.Authorization ?? '');
      return new Response(JSON.stringify(SAMPLE_PAYLOAD), { status: 200 });
    }) as typeof fetch,
  });
  assert.equal(seenAuth, 'Bearer test-token-123');
  assert.equal(seenUrl, 'https://api.pubg.com/shards/steam/players/account.29044012052444c0848d617ba100fe1e/weapon_mastery');
  assert.equal(weapons[0]?.total.kills, 884);
});

test('weapon tool advertises the official account identifier format', () => {
  const format = new RegExp(WeaponMasteryParameters.properties.accountId.pattern!);
  assert.ok(format.test('account.valid_id-123'));
  for (const invalid of ['person:owner', '123456', 'accountXabc', 'account.']) assert.ok(!format.test(invalid));
});
