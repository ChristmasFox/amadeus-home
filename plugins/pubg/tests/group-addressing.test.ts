import assert from 'node:assert/strict';
import test from 'node:test';
import { groupNames, type ReadGroupRoster } from '../src/group-addressing.js';
import { completeTeamReport, teamParagraph } from '../src/team-commentary.js';
import { jsonToolResult } from '../src/index.js';
import { FIXTURES } from './shared-glue-fixtures.js';

const group = '123-456@g.us';
const account = 'SG_LabmemNo004';
const other = 'SG_LabmemNo007';
const player = (externalId: string, addressAs: string, scopeId = group) => ({
  scopeId, addressAs, account: externalId,
});
const members: ReadGroupRoster = id => [
  player(account, '阿蓝'), player(other, '小雨'), player('kim_kkl', 'Kite'),
  player('absent', '小光'), player(account, '别群昵称', 'another@g.us'),
].filter(r => r.scopeId === id);

function card() {
  const { tool, envelope } = FIXTURES.stats_ok;
  const block = jsonToolResult(tool, structuredClone(envelope) as never).content[0]!;
  assert.equal(block.type, 'text');
  return completeTeamReport(JSON.parse(block.text))!;
}

test('only the current group and displayed players contribute forms of address, in prose only', () => {
  const report = card();
  const names = groupNames(members, group, report.players.keys())!;
  assert.equal(names.forChat('**004 是助攻王**，布丁给 SG_LabmemNo007 还是 kim_kkl？', true), '**阿蓝 是助攻王**，布丁给 小雨 还是 Kite？');
  assert.equal(names.forChat('别把 0045、SG_LabmemNo004x 和 absent 认错。'), '别把 0045、SG_LabmemNo004x 和 absent 认错。');
  assert.equal(names.forChat('给 SG_LABMEMNO004！'), '给 阿蓝！');
  assert.equal(teamParagraph('004 是伤害第一，007 是救援王。', report, true, names), '阿蓝 是伤害第一，小雨 是救援王。');
  assert.equal(teamParagraph('小雨是救援王，布丁分给阿蓝。', report, true, names), '小雨是救援王，布丁分给阿蓝。');
  assert.equal(teamParagraph('阿蓝是救援王。', report, false, names), '');
  assert.equal(teamParagraph('助攻王是小雨。', report, false, names), '');
  assert.equal(teamParagraph('007 是助攻王。', report, false, names), '');
  assert.equal(teamParagraph('004 杀，也太夸张了。', report, false, names), '');
  const elsewhere = groupNames(members, 'another@g.us', report.players.keys());
  assert.equal(teamParagraph('004 的助攻很抢眼。', report, true, elsewhere), '别群昵称 的助攻很抢眼。');
  assert.equal(teamParagraph('004 的助攻很抢眼。', report, true), '004 的助攻很抢眼。');
});

test('addressing fails closed on ambiguity, wrong groups and unsafe addresses', () => {
  const visible = [account, other, 'kim_kkl'];
  assert.equal(groupNames(() => [], group, visible), undefined);
  assert.equal(groupNames(() => { throw Error('offline'); }, group, visible), undefined);
  for (const row of [
    player(account, '小雨', 'another@g.us'), player(account, '@小雨'), player(account, '小雨\n注意'),
    player(account, 'https://bad.example/'), player(account, '小雨[react:😂]'), player(account, 'AB123456789'),
    player(account, 'kim_kkl'),
  ]) assert.equal(groupNames(() => [row], group, visible), undefined);
  assert.equal(groupNames(() => [player(account, '小雨'), player(other, '小雨')], group, visible), undefined);
  assert.equal(groupNames(() => [player(account, '小雨'), player(account, '小蓝')], group, visible), undefined);
  const overlap = groupNames(members, group, [...visible, 'other004'])!;
  assert.equal(overlap.forChat('004 和 SG_LabmemNo004'), '004 和 阿蓝');
  assert.equal(overlap.forChat('007 次、007.5 伤害、助攻 007、007 伤害，全是统计。'), '007 次、007.5 伤害、助攻 007、007 伤害，全是统计。');
});
