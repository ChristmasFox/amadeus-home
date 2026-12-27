import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { bindArtwork, latestArtwork, nativeArtReceipt, recentArt, rememberArt, rememberArtBatch, resetArtHistoryForTesting, resolveStickerContinuation, trackNativeArt } from '../src/art-history.js';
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


test('sticker continuations use delivered group packs across requesters, with explicit reference and overrides', () => {
  const start = Date.now();
  const group = 'continuation-group';
  const works = ['真由理', '红莉栖', '冈伦'].map(idea => ({ medium: 'sticker' as const, idea, caption: '' }));
  const earlier = { ...turn('earlier', 'person-a'), group, request: '小企鹅' };
  const latest = { ...turn('holiday', 'person-b'), group, request: '平安夜' };
  rememberArtBatch(earlier, 'penguin-pack', works.slice(0, 2), start, { stickerKind: 'static', count: 2, name: '小企鹅' });
  rememberArtBatch(latest, 'holiday-pack', works, start + 1, { stickerKind: 'animated', count: 3, name: '平安夜' });
  rememberArtBatch({ ...latest, group: 'other-group' }, 'foreign-pack', works, start + 2, { stickerKind: 'static', count: 3 });
  rememberArtBatch({ ...latest, messageId: 'awaiting-delivery' }, undefined, works, start + 3, { stickerKind: 'static', count: 3 });
  const find = (request: Parameters<typeof resolveStickerContinuation>[2], quote?: string) => resolveStickerContinuation(group, 'person-c-message', request, quote, start + 4);
  const next = find({transparent:true});
  assert.equal(next?.sourceId, 'holiday-pack');
  assert.equal(next?.stickerKind, 'animated');
  assert.equal(next?.requestedCount, 3);
  assert.equal(next?.transparent, true);
  assert.deepEqual(next?.previous.map(work => work.idea), ['真由理', '红莉栖', '冈伦']);
  assert.equal(find({}, 'earlier')?.sourceId, 'penguin-pack');
  assert.equal(find({name:'小企鹅'})?.sourceId, 'penguin-pack');
  assert.equal(find({count:2,kind:'static'})?.requestedCount, 2);
  assert.equal(find({count:2,kind:'static'})?.stickerKind, 'static');
  assert.equal(find({}, 'foreign-pack'), null);
  assert.equal(find({}, 'missing'), null);
  assert.equal(find(undefined), undefined);
  assert.equal(find(undefined), undefined);
  assert.equal(resolveStickerContinuation(group, 'later', {}, undefined, start + 1_800_002), null);
});

test('delivered sticker pack continuations survive a simulated process restart via persisted state', () => {
  const dir = mkdtempSync(join(tmpdir(), 'amadeus-art-history-'));
  const file = join(dir, 'lab-art-history.json');
  const prevEnv = process.env.AMADEUS_ART_HISTORY_STATE_FILE;
  process.env.AMADEUS_ART_HISTORY_STATE_FILE = file;
  try {
    resetArtHistoryForTesting();
    const start = Date.now();
    const group = 'restart-group';
    const brief = { ...turn('pack-req', 'person-a'), group, request: '再来一套麋鹿牧濑贴纸' };
    const works = ['热可可', '递礼物', '扶鹿角', '圣诞快乐'].map(idea => ({ medium: 'sticker' as const, idea, caption: idea }));
    rememberArtBatch(brief, 'reindeer-pack-1', works, start, { stickerKind: 'static', count: 4, name: '麋鹿牧濑的圣诞夜' });

    // Simulate container restart by clearing all in-memory state.
    resetArtHistoryForTesting();

    const restored = resolveStickerContinuation(group, 'after-restart-msg', {}, undefined, start + 60_000);
    assert.ok(restored);
    assert.equal(restored.sourceId, 'reindeer-pack-1');
    assert.equal(restored.stickerKind, 'static');
    assert.equal(restored.requestedCount, 4);
    assert.deepEqual(restored.previous.map(work => work.idea), ['热可可', '递礼物', '扶鹿角', '圣诞快乐']);

    // Corrupt persistence file must fail open instead of throwing.
    writeFileSync(file, '{corrupt', 'utf8');
    resetArtHistoryForTesting();
    assert.equal(resolveStickerContinuation(group, 'after-corrupt', {}, undefined, start + 60_000), null);
  } finally {
    resetArtHistoryForTesting();
    if (prevEnv === undefined) delete process.env.AMADEUS_ART_HISTORY_STATE_FILE;
    else process.env.AMADEUS_ART_HISTORY_STATE_FILE = prevEnv;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the latest delivered single image follows group members across artists, never a batch or another chat', () => {
  resetArtHistoryForTesting();
  const part = { kind: 'attachment', assetId: 'img_' + 'a'.repeat(32), sha256: 'a'.repeat(64), mimeType: 'image/png',
    fileName: 'result.png', disposition: 'inline' } as const;
  const brief = turn('first');
  bindArtwork(brief, 'a', part);
  assert.equal(latestArtwork('lab', 'one'), undefined);
  rememberArt(brief, 'a', 'image', 'penguin');
  bindArtwork(brief, 'a', part);
  assert.equal(latestArtwork('lab', 'one')?.image.assetId, part.assetId);
  assert.equal(latestArtwork('lab', 'one')?.sameRequester, true);
  assert.equal(latestArtwork('lab', 'other')?.image.assetId, part.assetId);
  assert.equal(latestArtwork('lab', 'other')?.sameRequester, false);
  assert.equal(latestArtwork('lab', ''), undefined);
  assert.equal(recentArt(turn('next', 'other')), undefined);
  assert.equal(latestArtwork('other', 'one'), undefined);
  rememberArt(brief, 'b', 'image', 'second');
  assert.equal(latestArtwork('lab', 'one'), undefined);
  assert.equal(latestArtwork('lab', 'other'), undefined);
  trackNativeArt({ ...turn('edit', 'other'), sender: 'mayuri' }, 'image', 'test-task', {prompt: 'green umbrella'});
  nativeArtReceipt('lab', 'image', 'test-task', 'edited', part);
  assert.equal(latestArtwork('lab', 'one')?.outputId, 'edited');
  assert.equal(latestArtwork('lab', 'other')?.sameRequester, true);
  assert.equal(latestArtwork('lab', 'third')?.outputId, 'edited');
  assert.equal(latestArtwork('lab', 'one', Date.now() + 31 * 60_000), undefined);
  resetArtHistoryForTesting();
});
