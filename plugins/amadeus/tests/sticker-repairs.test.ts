import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import test from 'node:test';
import type { OpenClawPluginApi } from 'openclaw/plugin-sdk/core';
import { prepareStickers, stickerPlans } from '../src/sticker-production.js';

function runSheet(defect: 'split' | 'review', stop?: 'cancel' | 'failure') {
  const calls: number[] = [];
  let active = true, pending = 0, peak = 0, reviews = 0;
  const api = {
    config: { agents: { defaults: { mediaModels: { image: 'test/image' } } } },
    runtime: { imageGeneration: { async generate(request: { prompt: string }) {
      const body = JSON.parse(request.prompt);
      if (body.format === 'sticker_sheet') return { images: [{ buffer: Buffer.of(0) }] };
      const position = Number(body.prompt);
      calls.push(position);
      peak = Math.max(peak, ++pending);
      try {
        if (!stop || position === 1) await setImmediate();
        if (position === 1) await setImmediate();
        if (position === 3 && stop === 'failure') throw Error('repair_failed');
        if (position === 3 && stop === 'cancel') active = false;
        return { images: [{ buffer: Buffer.of(10 + position) }] };
      } finally { pending--; }
    } } },
  } as unknown as OpenClawPluginApi;
  const extras = [2, 3, 4, 5, 6].map(n => ({ prompt: String(n) }));
  const plans = stickerPlans({ action: 'create', prompt: '1', extras }, 'test', 'none', {}, false);
  const result = prepareStickers(api, 'test', plans, {
    stickerSheetSplitter: async () => ({ width: 1536, height: 1024,
      cells: [1, 2, 3, 4, 5, 6].map(n => defect === 'split' && n !== 2 && n !== 5 ? undefined : Buffer.of(n)) }),
    stickerRenderer: async bytes => {
      const preview = Buffer.from(bytes);
      return { variants: [preview], preview };
    },
    stickerProofReview: async () => defect === 'review' && reviews++ === 0 ? [0, 1, 0, 1, 1, 0] : [1, 1, 1, 1, 1, 1],
  }, () => active, () => {});
  return { calls, result, get peak() { return peak; }, get pending() { return pending; } };
}

for (const defect of ['split', 'review'] as const) {
  test(defect + ' repairs overlap in pairs and preserve original positions', async () => {
    const run = runSheet(defect);
    const prepared = await run.result;
    assert.equal(run.peak, 2);
    assert.deepEqual(run.calls, defect === 'split' ? [1, 3, 4, 6] : [1, 3, 6]);
    assert.deepEqual(prepared.map(p => p.source[0]), defect === 'split'
      ? [11, 2, 13, 14, 5, 16] : [11, 2, 13, 4, 5, 16]);
  });
}

for (const stop of ['failure', 'cancel'] as const) {
  test(stop + ' drains started repairs and leaves remaining positions untouched', async () => {
    const run = runSheet('split', stop);
    await assert.rejects(run.result, stop === 'failure' ? /repair_failed/ : /sticker_cancelled/);
    assert.equal(run.pending, 0);
    assert.equal(run.peak, 2);
    assert.deepEqual(run.calls, [1, 3]);
  });
}
