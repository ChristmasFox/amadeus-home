import assert from 'node:assert/strict';
import test from 'node:test';
import { jsonToolResult } from '../src/index.js';
import { teamParagraph } from '../src/team-commentary.js';
import { FIXTURES } from './shared-glue-fixtures.js';

test('the model owns the entire paragraph, including its tone, length, and choice of topic', () => {
  for (const draft of [
    '你说没人肯扶你？救援那栏看得我都想替人讨杯奶茶了。',
    '刚才是谁说只看 K/D 的？我偏要把助攻这栏圈出来给你看。🙃',
    '这回真有点心疼你。',
    '第一眼还以为你们会在这栏上吵起来。',
    '布丁给谁都行，我可一点都没偏心。一看你们这出勤，场均好像更有意思。',
    '别光顾着笑人家，SG_LabmemNo004 一个人扛着输出呢。',
    '「打得开心就好」这句话我倒是同意。你们能互相拉一把就挺好。',
  ]) {
    assert.equal(teamParagraph(draft, ['SG_LabmemNo004']), draft);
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
    assert.equal(teamParagraph(draft, ['A12345678910']), '', draft);
  }
  assert.equal(teamParagraph('SG_LabmemNo0045 真强。', ['SG_LabmemNo004']), '');
  assert.equal(teamParagraph('SG_LabmemNo004 这就九杀了？', ['SG_LabmemNo004']), '');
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
  assert.match(group.model.replyGuide, /人设.*全队战绩/u);
  assert.doesNotMatch(group.model.replyGuide, /开场|逐人|收尾|写法示例|锐评|[0-9]+字/u);
  assert.doesNotMatch(original.model.replyGuide, /末行单独/u);
  assert.deepEqual({ ...group.model, replyGuide: original.model.replyGuide }, original.model);
  assert.deepEqual(group.details, original.details);
  for (const key of ['stats_error', 'stats_partial', 'stats_no_matches']) {
    assert.deepEqual(result(key, true), result(key, false));
  }
});
