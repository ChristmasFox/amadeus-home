import assert from 'node:assert/strict';
import test from 'node:test';
import { drawingTheater, parseTheater } from '../src/drawing-theater.js';

test('bad scene formatting keeps only the acceptance', () => {
  for (const beat of ['@Mayuri', '[[reply]]', 'http://foo', '🐈', '[react:👌]', 'MEDIA:thing']) {
    assert.deepEqual(parseTheater('收到。\n猫来了。\n' + beat), { ack: '收到。', scenes: [] });
  }
});

test('abort stops only that task and a rejected edit ends the sequence', async () => {
  const lines = ['first', 'second', 'third'];
  const stop = new AbortController();
  const edits: string[] = [], logs: string[] = [];
  const theater = drawingTheater(lines, stop.signal, line => logs.push(line), async () => {});
  assert.equal(theater.first, 'first');
  await theater.play(async line => { edits.push(line); stop.abort(); });
  const other = drawingTheater(lines, new AbortController().signal, line => logs.push(line), async () => {});
  await other.play(async line => { edits.push(line); throw new Error('offline'); });
  assert.deepEqual(edits, ['second', 'second']);
  assert.deepEqual(logs, ['scene=2', 'edit_failed']);
});
