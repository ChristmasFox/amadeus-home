import assert from 'node:assert/strict';
import test from 'node:test';
import { groupNames, type ReadGroupRoster } from '../src/group-addressing.js';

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

test('scoreboard names use exact accounts from the current group', () => {
  const names = groupNames(members, group, [account, other])!;
  assert.equal(names.forChat(account.toUpperCase()), '阿蓝');
  assert.equal(names.forChat(other), '小雨');
  assert.equal(names.forChat('004'), '004');
  assert.equal(names.forChat('kim_kkl'), 'kim_kkl');
  assert.equal(groupNames(members, 'another@g.us', [account])?.forChat(account), '别群昵称');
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
  assert.equal(overlap.forChat('004 和 SG_LabmemNo004'), '004 和 SG_LabmemNo004');
  assert.equal(overlap.forChat('007 次、007.5 伤害、助攻 007、007 伤害，全是统计。'), '007 次、007.5 伤害、助攻 007、007 伤害，全是统计。');
});
