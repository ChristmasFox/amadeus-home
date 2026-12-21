import assert from 'node:assert/strict';
import test from 'node:test';
import { drawingPreview, previewFrames } from '../src/drawing-preview.js';
import { TEST_GROUP_IDS } from '../src/thinking-level.js';

const group = [...TEST_GROUP_IDS][0]!;
const first = previewFrames[0]!;
const key = { remoteJid: group, fromMe: true, id: 'one' };
const sent = { messageId: key.id, keys: [key] };

test('preview edits one accepted test message serially and confirms matching peer frames only', async () => {
  const logs: string[] = [], frames: string[] = [];
  const preview = drawingPreview(line => logs.push(line), async () => {});
  await preview.play('secondary', group, first, sent, async text => {
    frames.push(text);
    preview.received('mayuri', group, 'wrong', text);
    preview.received('okabe', 'other', key.id, text);
    preview.received('mayuri', group, key.id, text);
    preview.received('mayuri', group, key.id, text);
    await preview.play('secondary', group, first, sent, async () => frames.push('nested'));
  });
  assert.deepEqual(frames, previewFrames.slice(1));
  assert.deepEqual(logs.filter(x => x.startsWith('received')), frames.map((_, i) => 'received account=mayuri frame=' + (i + 1)));
});

test('preview ignores normal messages, other groups and unverified ownership, stops on edit failure', async () => {
  let count = 0;
  const preview = drawingPreview(() => {}, async () => {});
  const edit = async () => { count++; throw Error('offline'); };
  await preview.play('secondary', 'other', first, { ...sent, keys: [{ ...key, remoteJid: 'other' }] }, edit);
  await preview.play('secondary', group, first + '!', sent, edit);
  await preview.play('okabe', group, first, sent, edit);
  await preview.play('secondary', group, first, { ...sent, keys: [{ ...key, fromMe: false }] }, edit);
  await preview.play('secondary', group, first, { ...sent, messageId: 'two' }, edit);
  assert.equal(count, 0);
  await preview.play('secondary', group, first, sent, edit);
  assert.equal(count, 1);
});
