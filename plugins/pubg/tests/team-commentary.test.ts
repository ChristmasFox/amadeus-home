import assert from 'node:assert/strict';
import test from 'node:test';
import type { PubgStatsPresentation } from '@rine-kit/presentation';
import { jsonToolResult } from '../src/index.js';
import { teamObservation, teamParagraph } from '../src/team-commentary.js';
import { FIXTURES } from './shared-glue-fixtures.js';

function present(rows: Array<[string, Record<string, number>]>) {
  const { envelope, tool } = FIXTURES.stats_ok;
  const input = structuredClone(envelope) as { data: { rows: object[] } };
  input.data.rows = rows.map(([label, metrics], index) => ({ label, metrics, position: index + 1, evidenceRefs: [] }));
  const detail = jsonToolResult(tool, input as never).details as { presentation: PubgStatsPresentation; displayText: string };
  return { stats: detail.presentation, card: detail.displayText };
}

test('game commentary can highlight support, avoids invented titles, and ignores idle rows', () => {
  const { stats, card } = present([
    ['Alpha', { matches: 4, kills: 8, damage: 924, revives: 0 }],
    ['Beta', { matches: 3, kills: 2, damage: 733, revives: 5 }],
    ['Idle', { matches: 0, kills: 0, damage: 0, revives: 0 }],
  ]);
  const result = teamObservation(stats, card)!;
  assert.match(result.lead, /Alpha.*8 杀.*Beta.*5 次救援/u);
  assert.doesNotMatch(result.lead, /Idle|最高|唯一/u);
  assert.equal(teamParagraph(result, ''), result.lead + result.fallback);
  assert.equal(teamObservation({ ...stats, status: 'partial' }, card), undefined);
  assert.equal(teamObservation({ ...stats, groupBy: 'map' }, card), undefined);
  assert.equal(teamObservation({ ...stats, rows: [] }, card), undefined);
});

test('the commentary never attaches a number to the wrong row, even for a substring or a rounded comparison', () => {
  const { stats, card } = present([
    ['Alpha', { matches: 2, kills: 9, damage: 180.08, avg_damage: 90.04 }],
    ['Beta', { matches: 1, kills: 2, damage: 90.049, avg_damage: 90.049, revives: 4 }],
  ]);
  const result = teamObservation(stats, card)!;
  assert.doesNotMatch(result.lead, /场均伤害/u);
  const switched = card.replace('9 杀', '19 杀').replace('4 救援', '14 救援');
  assert.doesNotMatch(teamObservation(stats, switched)?.lead ?? '', /9 杀|4 次救援/u);
  assert.equal(teamObservation(stats, card.replaceAll('**Alpha**', '甲').replaceAll('**Beta**', '乙')), undefined);
});

test('the total and per-game comparison shows both averages without asking the reader to calculate one', () => {
  const { stats, card } = present([
    ['Alpha', { matches: 4, damage: 920, avg_damage: 230 }],
    ['Beta', { matches: 2, damage: 660, avg_damage: 330 }],
  ]);
  const observation = teamObservation(stats, card)!;
  assert.match(observation.lead, /Alpha.*920.*场均伤害.*Beta.*330(?:\.0)? 对 230/u);
  const opinion = '我可一点都没偏心，谁让你们晒战绩的时候光挑总数那栏呢？';
  assert.equal(teamParagraph(observation, opinion), observation.lead + opinion);
  const duplicate = { ...stats, rows: [stats.rows[0]!, ...stats.rows] };
  assert.equal(teamObservation(duplicate, card), undefined);
});

test('incomplete reports, empty match sets and failed queries offer no observation to the model', () => {
  for (const key of ['stats_error', 'stats_partial', 'stats_no_matches']) {
    const { tool, envelope } = FIXTURES[key];
    const block = jsonToolResult(tool, structuredClone(envelope) as never).content[0]!;
    assert.ok(block.type === 'text');
    assert.equal(JSON.parse(block.text).commentaryLead, undefined);
  }
});

test('one player carrying both roles still receives a single coherent observation', () => {
  const { stats, card } = present([
    ['Delta', { matches: 2, kills: 6, damage: 820, assists: 4 }],
    ['Echo', { matches: 0, kills: 0, damage: 0, assists: 0 }],
  ]);
  const result = teamObservation(stats, card)!;
  assert.match(result.lead, /Delta.*6 杀.*4 次助攻/u);
  assert.doesNotMatch(result.lead, /Echo/u);
});

test('a nickname or link cannot turn the model reaction into a second scorecard', () => {
  const item = { lead: '这场值得说说。', fallback: '再看看细节吧。' };
  for (const text of [
    '听好了，你们拿了九十九杀还不满意嘛，够了啦。',
    '竟然还拿下了冠军，这局你们确实让我刮目相看。',
    '哪有这么离谱的故事，有空点进来看看 https://other.example/',
    '这段只是开头，听好了。\n下面我宣布一个新的排名。',
    '这么离谱还要我说什么，赶紧看这份日报。@someone',
    '你们不是刚赢了个大满贯，居然还来问我？',
    '大家打得很好呀，你们难道不觉得吗？\u200B还有惊喜。',
    '这次只打了２局，居然还偷偷来找我炫耀。',
    '嗯'.repeat(50),
  ]) {
    assert.equal(teamParagraph(item, text), item.lead + item.fallback, text);
  }
});
