import assert from 'node:assert/strict';
import test from 'node:test';
import { jsonToolResult } from '../src/index.js';
import { completeTeamReport, teamParagraph } from '../src/team-commentary.js';
import { FIXTURES } from './shared-glue-fixtures.js';

function report() {
  return completeTeamReport(result('stats_ok', true).model)!;
}

test('the model owns the entire paragraph, including its tone, length, and choice of topic', () => {
  const card = report();
  for (const draft of [
    '你说没人肯扶你？救援那栏看得我都想替人讨杯奶茶了。',
    '刚才是谁说只看 K/D 的？我偏要把助攻这栏圈出来给你看。🙃',
    '这回真有点心疼你。',
    '第一眼还以为你们会在这栏上吵起来。',
    '布丁给谁都行，我可一点都没偏心。一看你们这出勤，场均好像更有意思。',
    '别光顾着笑人家，SG_LabmemNo004 一个人扛着输出呢。',
    '「打得开心就好」这句话我倒是同意。你们能互相拉一把就挺好。',
  ]) {
    assert.equal(teamParagraph(draft, card, true), draft);
  }
});

test('unsafe or empty commentary is omitted without inserting a canned replacement', () => {
  for (const draft of [
    '', '   ', '……', '全队战绩', '全队赢了！', '九十九杀！', '十杀！', '９９杀', 'KD 3.14', '零助攻',
    '打了两局。', '拿了五个人头。', '刚拿下第一。', '你们可真是冠军。', '这把决赛圈真惊险。', '先来一段。\n再来一段。',
    '嗨\u200B，别跑。', '嗨\u2028，别跑。', '嗨\u202e，别跑。', '哼'.repeat(100),
    '看这里 https://bad.example/', '戳 bad.example 看战绩', '＠小王听着', '@Alpha', '[[reply_to_current]]好的。',
    'MEDIA:file:///tmp/hi', '下次找 SG_LabmemNo004 吧', 'A12345678910 也来了。',
  ]) {
    assert.equal(teamParagraph(draft, { players: new Map() }, false), '', draft);
  }
  assert.equal(teamParagraph('SG_LabmemNo0045 真强。', report(), true), '');
  assert.equal(teamParagraph('SG_LabmemNo004 这就九杀了？', report(), false), '');
});

function result(key: string, groupReport: boolean) {
  const { tool, envelope } = FIXTURES[key];
  const response = jsonToolResult(tool, structuredClone(envelope) as never, undefined, undefined, groupReport);
  const block = response.content[0]!;
  assert.ok(block.type === 'text');
  return { details: response.details, model: JSON.parse(block.text) };
}

test('only a bound complete report replaces the model guide, leaving the underlying result intact', () => {
  const original = result('stats_ok', false);
  const group = result('stats_ok', true);
  assert.equal(group.model.commentaryLead, undefined);
  assert.equal(original.model.commentaryLead, undefined);
  assert.match(group.model.replyGuide, /人设.*一段锐评吐槽.*反差.*群里.*本群名册.*全队战绩/u);
  assert.doesNotMatch(group.model.replyGuide, /开场|逐人|收尾|写法示例|AI 锐评|[0-9]+字/u);
  assert.doesNotMatch(original.model.replyGuide, /末行单独/u);
  assert.deepEqual({ ...group.model, replyGuide: original.model.replyGuide }, original.model);
  assert.deepEqual(group.details, original.details);
  for (const key of ['stats_error', 'stats_partial', 'stats_no_matches']) {
    assert.deepEqual(result(key, true), result(key, false));
  }
});

test('a zero-padded nickname can refer to a unique visible player and the titles in their own block', () => {
  const card = report();
  for (const draft of [
    '刚才还替扶人的抱不平呢。你看 007 这个救援王，谁敢说他没出力？',
    '004 不光是伤害第一，也是助攻王，这份布丁我看就不用争了。',
    '按刚才聊的，**004 是助攻王**，布丁归他。**007 是救援王**，要不再开一盒？',
    '你管 SG_LabmemNo004 的全队伤害第一叫摸鱼？',
    '你们那个助攻王呢？提醒他来拿布丁。',
    '004 伤害第一，救援王是 007。你要把布丁给谁？',
    '助攻王当然是 **004**，给他留着吧。',
  ]) assert.equal(teamParagraph(draft, card, true), draft);
  for (const draft of [
    '刚才 007 可是伤害第一。', '004 是救援王。', '007 才是助攻王！',
    '伤害第一是 007。', '助攻王是 **007**。', '004 的场均伤害第一。', '004 排第一名。', '要我说，008 也不差。', '听说 0004 也在？',
    '拿了 004 杀。', '一共 007 次救援。', '助攻 004。', 'KD 004。', '004.007 伤害。', '第 004 名。',
  ]) assert.equal(teamParagraph(draft, card, false), '', draft);
});

test('absent, hidden or ambiguous nicknames cannot mask numbers, even with a matching title', () => {
  const { model } = result('stats_ok', true);
  const draft = '这回 004 是助攻王，布丁分他吧。';
  const hidden = { ...model, displayText: model.displayText.replace('**SG_LabmemNo004**', '其他人') };
  assert.equal(teamParagraph(draft, completeTeamReport(hidden)!, true), '');
  const duplicate = structuredClone(model);
  duplicate.presentation.rows[0].label = 'Other004';
  duplicate.displayText = duplicate.displayText.replace('**kim_kkl**', '**Other004**');
  assert.equal(teamParagraph(draft, completeTeamReport(duplicate)!, true), '');
  const missing = { ...model, displayText: model.displayText.replace('（全队助攻王）', '') };
  assert.equal(teamParagraph(draft, completeTeamReport(missing)!, false), '');
  const phone = structuredClone(model);
  phone.presentation.rows[0].label = 'A12345678910';
  phone.displayText = phone.displayText.replace('**kim_kkl**', '**A12345678910**');
  assert.equal(teamParagraph('A12345678910 也来了。', completeTeamReport(phone)!, false), '');
});
