import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { Value } from 'typebox/value';
import { PUBG_SKILL_RULES } from '@rine-kit/pubg-reply';
import { jsonToolResult, ToolOutputSchema } from '../src/index.js';
import { FIXTURES } from './shared-glue-fixtures.js';

/*
 * Lab's PUBG reply glue now comes from @rine-kit/pubg-reply. The golden files were produced by Lab's own code BEFORE
 * the switch (rine-kit packages/pubg-reply/scripts/gen-golden-from-lab.ts), so equality here is "Lab answers exactly
 * as it did". The same files are what RINE is compared with.
 */
const golden = (name: string) =>
  readFileSync(new URL(`./shared-glue-golden/${name}.json`, import.meta.url), 'utf8');
const share = (_envelope: unknown, displayText: string) => ({
  text: `${displayText}\n\n🔗 https://share.example/s/AAAAAAAAAAAAAAAAAAAAAA`,
  url: 'https://share.example/s/AAAAAAAAAAAAAAAAAAAAAA',
});

for (const [name, fixture] of Object.entries(FIXTURES)) {
  for (const withShare of [false, true]) {
    test(`${name}${withShare ? ' with share link' : ''}: Lab's result is unchanged by the switch`, () => {
      const result = jsonToolResult(
        fixture.tool,
        structuredClone(fixture.envelope) as never,
        'Asia/Shanghai',
        withShare ? (share as never) : undefined,
      );
      const actual = result.details as Record<string, unknown>;
      assert.deepEqual([...Value.Errors(ToolOutputSchema, actual)].map((error) => ({ path: error.instancePath, message: error.message })), []);
      const block = result.content[0];
      assert.ok(block?.type === 'text');
      const model = JSON.parse(block.text);
      assert.equal(block.text, JSON.stringify(model));
      assert.equal(model.displayText, actual.displayText);
      assert.deepEqual(model.error, actual.error);
      assert.deepEqual(model.presentation, actual.presentation);
      assert.deepEqual(model.replyLink, actual.replyLink);
      if (name === 'stats_ok' || name === 'stats_partial') {
        const [instructions, example] = String(actual.replyGuide).split('\n\n写法示例');
        assert.ok(example);
        assert.equal(model.replyGuide, instructions);
        if (name === 'stats_partial') assert.match(model.replyGuide, /未知不是 0/u);
      } else {
        assert.equal(model.replyGuide, actual.replyGuide);
      }
      const expectedText = golden(`${name}${withShare ? '.share' : ''}`);
      if (name === 'team_damage') {
        // The Lab wrapper changes only this chat display block and its guide; shared facts stay byte-identical.
        const expected = JSON.parse(expectedText) as Record<string, unknown>;
        assert.deepEqual({ ...actual, displayText: expected.displayText, replyGuide: expected.replyGuide }, expected);
      } else {
        assert.equal(`${JSON.stringify(actual, null, 2)}\n`, expectedText);
        if (fixture.tool === 'pubg_query_stats' && typeof actual.displayText === 'string' && actual.displayText.trim()) {
          assert.equal('data' in model, false);
        } else {
          assert.equal(block.text, JSON.stringify(actual));
        }
      }
    });
  }
}

test('stats without a full player card keep the worked example', () => {
  const { tool, envelope } = FIXTURES.stats_ok;
  const result = jsonToolResult(tool, structuredClone(envelope) as never, 'Asia/Shanghai', () => ({ text: '仅分享链接' }));
  const block = result.content[0];
  assert.ok(block?.type === 'text');
  const model = JSON.parse(block.text);
  assert.equal(model.displayText, '仅分享链接');
  assert.match(model.replyGuide, /写法示例/u);
});

test('a stats report with one short row keeps the worked example for the whole report', () => {
  const { tool, envelope } = FIXTURES.stats_ok;
  const input = structuredClone(envelope) as { data: { rows: { metrics: Record<string, number> }[] } };
  input.data.rows[0].metrics = { matches: 3, kills: 5 };
  const result = jsonToolResult(tool, input as never);
  const block = result.content[0];
  assert.ok(block?.type === 'text');
  const model = JSON.parse(block.text);
  assert.equal(model.status, 'ok');
  assert.equal(model.displayText.match(/• 个人数据：/gu)?.length, 2);
  assert.match(model.replyGuide, /写法示例/u);
});

test('team damage chat output groups short direction rows under descending actor totals and keeps partial/share facts', () => {
  const result = jsonToolResult('pubg_query_team_damage', {
    asOf: '2026-11-25T03:00:00.000Z',
    metricVersion: 'pubg-metrics-v1',
    status: 'partial',
    data: {
      direction: 'all directions', totalHitCount: null, totalDamage: null, knownHitCount: 7, knownDamage: 110, complete: false,
      directions: [
        { actor: { playerId: 'subject.a', name: '成员甲' }, victim: { playerId: 'subject.b', name: '成员乙' }, hitCount: null, damage: null, knownHitCount: 4, knownDamage: 80, complete: false },
        { actor: { playerId: 'subject.a', name: '成员甲' }, victim: { playerId: 'subject.c', name: '成员丙' }, hitCount: null, damage: null, knownHitCount: 1, knownDamage: 10, complete: false },
        { actor: { playerId: 'subject.b', name: '成员乙' }, victim: { playerId: 'subject.a', name: '成员甲' }, hitCount: null, damage: null, knownHitCount: 2, knownDamage: 20, complete: false },
      ],
      matches: [],
    },
    coverage: {
      status: 'PARTIAL', complete: false,
      coverageStart: '2026-11-24T22:00:00.000Z', coverageEnd: '2026-11-25T22:00:00.000Z',
      checkedAt: '2026-11-25T03:00:00.000Z', failedMatchIds: ['match.placeholder'], sourceUnavailable: false, freshness: 'unknown',
    },
    queryResolved: {
      tool: 'pubg_query_team_damage',
      resolvedSelector: { type: 'absolute_range', from: '2026-11-24T22:00:00.000Z', to: '2026-11-25T22:00:00.000Z', timezone: 'Asia/Shanghai' },
    },
    evidenceRefs: { matchIds: ['match.placeholder'], playerIds: ['subject.a', 'subject.b', 'subject.c'], fields: [], calculation: 'fixture' },
  } as never, 'Asia/Shanghai', share as never, true);
  const output = result.details as { displayText: string; replyGuide: string; presentation: { directions: Array<{ damage: number | null }> } };
  const lines = output.displayText.split('\n');
  assert.match(lines[0]!, /^🥊 \*\*/u);
  assert.ok(lines.includes('📊 **已确认：** **7次** · **已知110伤害**（完整总量未知，未知不按 0 处理）'));
  const actorA = lines.indexOf('🥇 **成员甲** · 已确认5次 / 已知90伤害');
  const actorB = lines.indexOf('🥈 **成员乙** · 已确认2次 / 已知20伤害');
  assert.ok(actorA >= 0 && actorB > actorA, 'actors are ordered by their known hit totals');
  assert.ok(lines.includes('  └ 成员乙：已确认4次 · 已知80伤害'));
  assert.ok(lines.includes('  └ 成员丙：已确认1次 · 已知10伤害'));
  assert.ok(lines.includes('  └ 成员甲：已确认2次 · 已知20伤害'));
  assert.ok(output.displayText.endsWith('🔗 https://share.example/s/AAAAAAAAAAAAAAAAAAAAAA'));
  assert.match(output.replyGuide, /把 displayText 原样发出/u);
  assert.match(output.replyGuide, /不要压缩掉分层/u);
  assert.match(output.replyGuide, /未知不是 0/u);
  assert.doesNotMatch(output.replyGuide, /吐槽|点评/u);
  assert.deepEqual(output.presentation.directions.map((direction) => direction.damage), [null, null, null]);
  const serialized = (result as { content?: Array<{ text?: string }> }).content?.[0]?.text ?? '';
  assert.ok(serialized.indexOf('"displayText"') >= 0 && serialized.indexOf('"displayText"') < serialized.indexOf('"data"'));
  assert.ok(serialized.indexOf('"replyGuide"') >= 0 && serialized.indexOf('"replyGuide"') < serialized.indexOf('"data"'));
  assert.equal(serialized.includes('"matches"'), false);
  assert.equal(serialized.includes('"matchIds"'), false);
});

test('only complete group damage with confirmed hits invites a roast, without changing the card', () => {
  const { tool, envelope } = FIXTURES.team_damage;
  function damage(input: object, group = true) {
    const result = jsonToolResult(tool, structuredClone(input) as never, undefined, share as never, group);
    const block = result.content[0];
    assert.ok(block?.type === 'text');
    const model = JSON.parse(block.text);
    assert.equal(model.replyGuide, (result.details as { replyGuide: string }).replyGuide);
    return model;
  }
  const group = damage(envelope);
  const direct = damage(envelope, false);
  assert.match(group.replyGuide, /人设.*一段锐评吐槽.*反差.*本群名册/u);
  assert.doesNotMatch(group.replyGuide, /可在卡片|写法示例|1～2/u);
  assert.deepEqual({ ...group, replyGuide: direct.replyGuide }, direct);
  assert.doesNotMatch(direct.replyGuide, /锐评吐槽/u);
  const input = structuredClone(envelope) as { data: { directions: { complete: boolean }[] } };
  input.data.directions[0].complete = false;
  assert.doesNotMatch(damage(input).replyGuide, /吐槽|点评/u);
  const empty = damage({ ...input, data: { ...input.data, totalHitCount: 0, totalDamage: 0, directions: [], matches: [] } });
  assert.match(empty.displayText, /没有记录到队友误伤/u);
  assert.doesNotMatch(empty.replyGuide, /吐槽|点评/u);
});

test('complete team damage rows retain the totals for every direction', async () => {
  const result = jsonToolResult('pubg_query_team_damage', {
    asOf: '2026-11-25T03:00:00.000Z',
    metricVersion: 'pubg-metrics-v1',
    status: 'ok',
    data: {
      direction: 'all directions', totalHitCount: 7, totalDamage: 110, complete: true,
      directions: [
        { actor: { playerId: 'subject.a', name: '成员甲' }, victim: { playerId: 'subject.b', name: '成员乙' }, hitCount: 4, damage: 80, knownHitCount: 4, knownDamage: 80, complete: true },
        { actor: { playerId: 'subject.a', name: '成员甲' }, victim: { playerId: 'subject.c', name: '成员丙' }, hitCount: 1, damage: 10, knownHitCount: 1, knownDamage: 10, complete: true },
        { actor: { playerId: 'subject.b', name: '成员乙' }, victim: { playerId: 'subject.a', name: '成员甲' }, hitCount: 2, damage: 20, knownHitCount: 2, knownDamage: 20, complete: true },
      ],
      matches: [
        {
          matchId: 'm1',
          teamDamage: [
            { actorPlayerId: 'subject.a', victimPlayerId: 'subject.b', source: 'MELEE', meleeKind: 'KICK', hitCount: 3, damage: 60 },
            { actorPlayerId: 'subject.a', victimPlayerId: 'subject.b', source: 'MELEE', meleeKind: 'PUNCH', hitCount: 1, damage: 20 },
            { actorPlayerId: 'subject.a', victimPlayerId: 'subject.c', source: 'VEHICLE', hitCount: 1, damage: 10 },
            { actorPlayerId: 'subject.b', victimPlayerId: 'subject.a', source: 'GUN', hitCount: 2, damage: 20 },
          ],
        },
      ],
    },
    coverage: {
      status: 'OK', complete: true,
      coverageStart: '2026-11-24T22:00:00.000Z', coverageEnd: '2026-11-25T22:00:00.000Z',
      checkedAt: '2026-11-25T03:00:00.000Z', failedMatchIds: [], sourceUnavailable: false, freshness: 'fresh',
    },
    queryResolved: {
      tool: 'pubg_query_team_damage',
      resolvedSelector: { type: 'absolute_range', from: '2026-11-24T22:00:00.000Z', to: '2026-11-25T22:00:00.000Z', timezone: 'Asia/Shanghai' },
    },
    evidenceRefs: { matchIds: [], playerIds: ['subject.a', 'subject.b', 'subject.c'], fields: [], calculation: 'fixture' },
  } as never);
  const output = result.details as { displayText: string; presentation: unknown };
  assert.match(output.displayText, /🥇 \*\*成员甲\*\* · 5次 \/ 90伤害/u);
  const victims = output.displayText.split('\n').filter(line => line.includes('└'));
  assert.deepEqual(victims, [
    '  └ 成员乙：踢3脚、打1拳 · 80伤害',
    '  └ 成员丙：撞1次 · 10伤害',
    '  └ 成员甲：枪击2次 · 20伤害',
  ]);
  assert.match(output.displayText, /📊 \*\*总计：\*\*/u);
  assert.match(output.displayText, /🎯 \*\*误伤明细\*\*/u);
});

test('Lab keeps shared data and identity rules with local card and focused lookup instructions', () => {
  const skill = readFileSync(new URL('../skills/pubg/SKILL.md', import.meta.url), 'utf8');
  const body = skill.split('---').slice(2).join('---').replace(/^\n+/u, '');
  const expected = PUBG_SKILL_RULES
    .replace(/such a request;[^\n]+/, 'such a request.')
    .replace(/- Every new PUBG factual request[^]*?(?=  A repeated or teasing re-ask)/u,
      '- Every new PUBG factual request must call the relevant native tool. A follow-up\n' +
      '  that only explains or calculates from a visible native result in this conversation\n' +
      '  can use that result directly if subject, time, mode, filters and units match.\n' +
      '  This exception does not override identity checks, fresh reports or refresh requests.\n' +
      '  A previous answer alone is never evidence. If challenged, verify against fresh data.\n' +
      '  The native tool reads the persistent SQLite cache with its default refresh policy.\n' +
      '- Check whether the returned fields actually support the claim. Aggregates do not\n' +
      '  establish individual events. Query missing detail at the required granularity.\n' +
      '  If several interpretations would change the answer, clarify the missing distinction.\n' +
      '  If a lookup fails, separate known facts from unknowns. Only describe a check as\n' +
      '  completed when it actually succeeded.\n')
    .replace(/- Keep the same OpenClaw session[^]*?(?=\n\nThe plugin returns structured JSON)/u,
      '- Keep tool results and `resultSetId` within their original conversation.\n' +
      '  If the source result is no longer visible, query again.')
    .replace(/  A repeated or teasing re-ask[^\n]+\n[^\n]+/,
      '  Choose the reply format from the current request. Use `operation=detail`\n' +
      '  for focused lookups and premise checks. Answer directly from the facts.\n' +
      '  Team player cards use `team=true` and `groupBy=player`. Use `report` for a full record,\n' +
      '  `strongest` for MVP, `weakest` for the weakest performance, or `rank` with the requested\n' +
      '  metric and direction for a leaderboard. Preserve the mobile card, its ranking and ties.\n' +
      '  Base the verdict on the displayed metric. Do not substitute KD or hardware data.')
    .replace('- Every native PUBG result also contains a validated', '- Card results contain a validated')
    .replace('- Every PUBG result for a user-facing answer carries', '- Each card carries')
    .replace('- Every native PUBG result carries a validated presentation and canonical', '- Card results carry a validated presentation and canonical')
    .replace(/  Collapsing the block[^\n]+\n[^\n]+\n/, '');
  assert.equal(body, expected);
});

test('large search preserves ordered match IDs and search handle as complete JSON', () => {
  const input = structuredClone(FIXTURES.match_list!.envelope);
  const result = jsonToolResult('pubg_search_matches', { ...input, data: { ...input.data, padding: 'x'.repeat(60000) } } as never);
  const block = result.content[0];
  assert.ok(block?.type === 'text' && block.text.length < 18000);
  const parsed = JSON.parse(block.text);
  assert.equal(parsed.resultSetId, 'rs-fixture');
  assert.deepEqual(parsed.matchIds, ['m1']);
});

test('partial period distinguishes usable telemetry from unavailable or failed reviews', () => {
  for (const [status, code, usable] of [['ok', 'period_review_partial', true], ['partial', 'period_review_partial', false], ['ok', 'source_failed', false]] as const) {
    const tool = 'pubg_get_period_review';
    const result = jsonToolResult(tool, { ...FIXTURES.match_list!.envelope, status: 'partial',
      error: { code, retryable: true, reason: 'incomplete' }, queryResolved: { tool },
      data: { period: { orderedMatchIds: ['a','b'] }, reviews: [
        { matchId: 'a', status, data: { facts: { padding: 'x'.repeat(60000) } } },
        { matchId: 'b', status: 'partial', data: {} },
      ] },
    } as never);
    const block = result.content[0];
    assert.ok(block?.type === 'text' && block.text.length < 18000);
    const parsed = JSON.parse(block.text);
    assert.equal(parsed.status, 'partial');
    assert.equal(parsed.verifiedMatches, usable ? 1 : undefined);
    assert.equal(parsed.warning?.code, usable ? code : undefined);
    assert.equal(parsed.error?.code, usable ? undefined : code);
  }
});

test('oversized per-match weapon lines preserve a partial coverage receipt and bounded totals', () => {
  const tool = 'pubg_get_period_review';
  const row = { playerName: 'player', weapon: 'M416', kills: 1, knocks: 1 };
  const reviews = Array.from({ length: 51 }, (_, i) => ({
    matchId: 'm' + i, status: i ? 'ok' : 'partial', data: { facts: {} },
  }));
  const result = jsonToolResult(tool, { ...FIXTURES.match_list!.envelope, status: 'partial',
    error: { code: 'period_review_partial', retryable: true, reason: 'incomplete' }, queryResolved: { tool },
    data: { reviews, weaponSummary: { complete: false, totals: [row],
      matches: reviews.map(r => ({ matchId: r.matchId, weapons: Array(32).fill(row) })) } },
  } as never);
  const block = result.content[0];
  assert.ok(block?.type === 'text' && block.text.length < 18000);
  const model = JSON.parse(block.text);
  assert.equal(model.status, 'partial');
  assert.equal(model.reviewedMatches, 51);
  assert.equal(model.verifiedMatches, 50);
  assert.equal(model.weaponCoverageComplete, false);
  assert.deepEqual(model.weaponTotals, [row]);
  assert.equal(model.error, undefined);
});
