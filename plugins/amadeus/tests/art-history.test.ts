import assert from 'node:assert/strict';
import test from 'node:test';
import { nativeArtReceipt, recentArt, rememberArt, rememberArtBatch, trackNativeArt } from '../src/art-history.js';
import type { ArtBrief } from '../src/mayuri-art.js';

function turn(messageId: string, scope = 'one'): ArtBrief {
  return { messageId, request: '换成夜晚', group: 'lab', sender: 'main', orders: { scope, recent: () => [], record() {} } };
}

test('only confirmed same-person artwork follows a handoff, with exact quote and expiry', () => {
  const start = Date.now();
  const prior = turn('source');
  const next = turn('next');
  rememberArt(prior, undefined, 'image', '未送达');
  assert.equal(recentArt(next), undefined);
  rememberArt(prior, 'receipt-a', 'sticker', '蓝色', '晚安', true, start);
  rememberArt(prior, 'receipt-a', 'sticker', '重复');
  rememberArt(prior, 'receipt-b', 'sticker', '黄昏', '', false, start);
  assert.equal(recentArt(prior), undefined);
  for (const sender of ['main', 'mayuri', 'okabe'] as const) {
    assert.deepEqual(recentArt({ ...next, sender })?.map(v => v.idea), ['蓝色', '黄昏']);
  }
  assert.deepEqual(recentArt({ ...next, quoteId: 'receipt-a' }), [
    { medium: 'sticker', request: '换成夜晚', idea: '蓝色', caption: '晚安', editable: true },
  ]);
  assert.equal(recentArt({ ...next, quoteId: 'source' })?.length, 2);
  for (const brief of [turn('next','other'), { ...next, group: 'other' }, { ...next, quoteId: 'unknown' }, { ...next, duel: 1 }])
    assert.equal(recentArt(brief), undefined);
  assert.equal(recentArt(next, start + 1_800_000), undefined);
});

test('detached task receipts keep original requester and scene order', () => {
  for (const medium of ['image','animation'] as const) {
    const prior = turn('first', medium);
    const next = turn('second', medium);
    trackNativeArt(prior, medium, 'task', { prompt: '雾', extraPrompts: ['雨'] });
    nativeArtReceipt('other', medium, 'task', 'r1');
    assert.equal(recentArt(next), undefined);
    nativeArtReceipt('lab', medium, 'task', 'r1');
    nativeArtReceipt('lab', medium, 'task', 'r1');
    nativeArtReceipt('lab', medium, 'task', 'r2');
    assert.deepEqual(recentArt(next)?.map(item => item.idea), ['雾', '雨']);
    assert.equal(recentArt(turn('third','foreign')), undefined);
  }
});

test('quoting one pack retrieves all its designs once and only for its requester', () => {
  const prior = turn('source', 'pack');
  const works = ['晴天', '雨天', '雪天'].map(idea => ({ medium: 'sticker' as const, idea, caption: '', editable: true }));
  rememberArtBatch(prior, 'pack-id', works);
  rememberArtBatch(prior, 'pack-id', works);
  const next = { ...turn('next', 'pack'), quoteId: 'pack-id' };
  assert.deepEqual(recentArt(next)?.map(item => item.idea), ['晴天', '雨天', '雪天']);
  assert.equal(recentArt({ ...turn('another', 'other'), quoteId: 'pack-id' }), undefined);
});
