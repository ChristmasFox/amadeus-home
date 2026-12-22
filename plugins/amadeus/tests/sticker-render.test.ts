import assert from 'node:assert/strict';
import test from 'node:test';
import { renderSticker } from '../src/sticker-render.js';

test('sticker rendering rejects oversized or multiline input before contacting the workshop', async () => {
  const signal = new AbortController().signal;
  await assert.rejects(renderSticker(Buffer.alloc(16 * 1024 * 1024 + 1), {}, signal), /invalid_sticker_input/);
  for (const text of ['字'.repeat(33), '第一行\n第二行', '\0']) {
    await assert.rejects(renderSticker(Buffer.of(1), { text }, signal), /invalid_sticker_input/);
  }
  await assert.rejects(renderSticker(Buffer.of(1), {}, AbortSignal.abort()), { name: 'AbortError' });
});
