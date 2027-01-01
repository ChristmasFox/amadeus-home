import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { bindSelection, candidates, recallArtwork } from '../src/group-art-memory.js';
import { rememberArt, nativeArtReceipt, recentArt, resetArtHistoryForTesting, trackNativeArt } from '../src/art-history.js';
import { registerDeliveryBoundary } from '../src/delivery-boundary.js';
import type { ArtBrief } from '../src/mayuri-art.js';
import { TEST_GROUP_IDS } from '../src/thinking-level.js';

test('a second group member can use a delivered image after restart, without inheriting private work history', async t => {
  const root = mkdtempSync(join(tmpdir(), 'lab-shared-art-'));
  const originalKey = process.env.OPENCLAW_9ROUTER_API_KEY;
  const originalFile = process.env.AMADEUS_ART_HISTORY_STATE_FILE;
  process.env.OPENCLAW_9ROUTER_API_KEY = 'fixture';
  process.env.AMADEUS_ART_HISTORY_STATE_FILE = join(root, 'history.json');
  resetArtHistoryForTesting();
  t.after(() => {
    resetArtHistoryForTesting();
    if (originalFile === undefined) delete process.env.AMADEUS_ART_HISTORY_STATE_FILE;
    else process.env.AMADEUS_ART_HISTORY_STATE_FILE = originalFile;
    if (originalKey === undefined) delete process.env.OPENCLAW_9ROUTER_API_KEY;
    else process.env.OPENCLAW_9ROUTER_API_KEY = originalKey;
    rmSync(root, { recursive: true, force: true });
  });

  const group = [...TEST_GROUP_IDS][0]!;
  const bytes = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82, 0, 0, 0, 1, 0, 0, 0, 1]);
  const part = { kind: 'attachment', assetId: 'img_' + 'f'.repeat(32), fileName: 'art.png', mimeType: 'image/png',
    disposition: 'inline', sha256: createHash('sha256').update(bytes).digest('hex') } as const;
  writeFileSync(join(root, 'asset.png'), bytes);
  writeFileSync(join(root, 'token'), 'fixture');
  const brief: ArtBrief = { group, messageId: 'first', request: '画一只戴红帽的小企鹅', sender: 'main',
    orders: { scope: 'member-a', recent: () => [], record() {} } };
  const reply = { ...brief, messageId: 'second', orders: { ...brief.orders!, scope: 'member-b' } };
  const states: unknown[] = [];
  const staged: Buffer[] = [];
  let choice = 'v0';
  let use = 'edit';
  let assetGroup = group;
  let onReview: (() => void) | undefined;
  let onSave: (() => void) | undefined;
  const metadata = t.mock.method(globalThis, 'fetch', async (url: string) => {
    assert.equal(new URL(url).pathname, '/v1/assets/' + part.assetId + '/metadata');
    return Response.json({ asset: { imageId: part.assetId, origin: { channel: 'whatsapp', conversationId: assetGroup },
      storageKey: 'asset.png', status: 'ready', width: 1, height: 1,
      byteSize: bytes.length, sha256: part.sha256, mimeType: part.mimeType } });
  });
  const boundary = registerDeliveryBoundary({
    config: {}, on() {}, logger: { info() {}, warn() {} },
    pluginConfig: { imageAssetServiceTokenFile: join(root, 'token'), imageAssetContainerRoot: root,
      labChatterGroupTargetFile: join(root, 'unused') },
    runtime: { channel: { media: { async saveMediaBuffer(data: Buffer, type: string, kind: string) {
      assert.equal(type, 'image/png');
      assert.equal(kind, 'inbound');
      staged.push(data);
      onSave?.();
      return { path: 'staged.png', size: data.length };
    } } } },
  } as never, {
    intentFetch: async (_, init) => {
      states.push(JSON.parse(String(init?.body)).state);
      onReview?.();
      if (choice === 'offline') throw Error('fixture offline');
      const probability = choice === 'none' ? 0 : choice === 'uncertain' ? 0.54 : 1;
      return Response.json({ answers: { source: { type: 'choice', choice: choice === 'uncertain' ? 'v0' : choice,
        probabilities: { [choice]: probability, none: 1 - probability }, confidence: choice === 'uncertain' ? 0.2 : 1 },
        use: { type: 'choice', choice: use, probabilities: { [use]: 1 } } } });
    },
  });
  const request = '把真由理刚发的那张帽子改成蓝色';
  const turn = { id: reply.messageId, relation: 'revise', author: '乙' };
  const select = () => boundary.sharedArtwork(group, reply.orders.scope, request, turn);
  trackNativeArt(brief, 'image', 'job', { prompt: 'internal-only' });
  assert.equal(await select(), undefined);
  nativeArtReceipt(group, 'image', 'job', 'receipt', part, 'mayuri');
  resetArtHistoryForTesting();
  assert.equal(await boundary.sharedArtwork('different@g.us', reply.orders.scope, request, turn), undefined);
  assert.equal(await boundary.sharedArtwork(group, '', request, turn), undefined);
  assert.equal(recentArt(reply), undefined);
  assert.equal(states.length, 0);
  assert.deepEqual(await select(), { kind: 'image', path: 'staged.png', type: 'image/png', size: bytes.length });
  assert.deepEqual(staged, [bytes]);
  assert.equal(JSON.stringify(states).includes('internal-only'), false);
  assert.match(JSON.stringify(states), /其他群友/);
  assert.match(JSON.stringify(states), /画一只戴红帽的小企鹅/);
  const bound: ArtBrief = { ...reply };
  bindSelection(bound, ['staged.png']);
  assert.equal(bound.selection?.parent, 'receipt');
  assert.equal(bound.selection?.mode, 'edit');
  for (choice of ['none', 'uncertain', 'offline']) {
    assert.equal(await select(), undefined);
    const ambiguous: ArtBrief = { ...reply };
    bindSelection(ambiguous);
    if (choice !== 'none') assert.equal(ambiguous.selection?.mode, 'clarify');
    const followup = { ...reply, messageId: 'new-pack-' + choice };
    await boundary.sharedArtwork(group, reply.orders.scope, '就按这个主意做一套吧', { id: followup.messageId, relation: 'continue' });
    bindSelection(followup);
    assert.equal(followup.selection, undefined);
  }
  choice = 'v0';
  trackNativeArt(reply, 'image', 'edit', { prompt: 'another prompt' });
  onReview = () => nativeArtReceipt(group, 'image', 'edit', 'receipt-2', part, 'okabe');
  assert.equal(await select(), undefined);
  assert.equal(metadata.mock.callCount(), 1);
  onReview = undefined;
  const third = { ...brief, messageId: 'third' };
  trackNativeArt(third, 'image', 'third', { prompt: 'new scene' });
  onSave = () => nativeArtReceipt(group, 'image', 'third', 'receipt-3', part);
  assert.equal(await select(), undefined);
  assert.equal(metadata.mock.callCount(), 2);
  assert.match(JSON.stringify(states.at(-1)), /okabe/);
  onSave = undefined;
  assetGroup = 'elsewhere@g.us';
  await assert.rejects(select(), /image_asset_group_mismatch/);
  assert.equal(staged.length, 2);
  assetGroup = group;
  choice = 'v2';
  const branch: ArtBrief = { ...reply, messageId: 'branch', request: '回到最初那版，帽子保留' };
  await boundary.sharedArtwork(group, reply.orders.scope, branch.request, { ...turn, id: branch.messageId });
  bindSelection(branch, ['staged.png']);
  assert.equal(branch.selection?.parent, 'receipt');
  trackNativeArt(branch, 'image', 'fourth', { prompt: 'red hat' });
  nativeArtReceipt(group, 'image', 'fourth', 'receipt-4', part);
  resetArtHistoryForTesting();
  assert.equal(candidates(group)[0]?.parent, 'receipt');
  assert.equal(candidates(group, 'receipt')[0]?.outputId, 'receipt');
  assert.equal(candidates('elsewhere@g.us', 'receipt').length, 0);
  use = 'original';
  choice = 'v0';
  assert.equal(await select(), undefined);
  assert.equal(staged.length, 3);
});

test('version graph survives the order cache, pins the actual source, and isolates turns', async t => {
  const root = mkdtempSync(join(tmpdir(), 'lab-versions-'));
  const env = process.env.AMADEUS_ART_HISTORY_STATE_FILE;
  process.env.AMADEUS_ART_HISTORY_STATE_FILE = join(root, 'history.json');
  resetArtHistoryForTesting();
  t.after(() => {
    resetArtHistoryForTesting();
    if (env === undefined) delete process.env.AMADEUS_ART_HISTORY_STATE_FILE;
    else process.env.AMADEUS_ART_HISTORY_STATE_FILE = env;
    rmSync(root, { recursive: true, force: true });
  });
  const group = 'example@g.us';
  const original = { kind: 'attachment', assetId: 'img_' + 'a'.repeat(32), fileName: 'base.png',
    mimeType: 'image/png', disposition: 'inline', sha256: 'a'.repeat(64) } as const;
  const version = { ...original, assetId: 'img_' + 'b'.repeat(32), sha256: 'b'.repeat(64) };
  const brief: ArtBrief = { group, author: '甲', messageId: 'initial', sender: 'main', request: '上格换成我', original,
    orders: { scope: 'A', recent: () => [], record() {} } };
  trackNativeArt(brief, 'image', 'first-image', { prompt: '上下分镜' });
  nativeArtReceipt(group, 'image', 'first-image', 'result', version, 'mayuri');
  assert.equal(recentArt({ ...brief, messageId: 'later' }, Date.now() + 86400000), undefined);
  resetArtHistoryForTesting();
  const edit: ArtBrief = { group, messageId: 'revision', request: '用上传的底稿再来一次，下面换成我',
    sender: 'okabe', author: '乙', orders: { ...brief.orders!, scope: 'B' } };
  const saved = { kind: 'image', path: 'base.png', type: 'image/png', size: 123 } as const;
  await recallArtwork(group, 'B', edit.request, { id: edit.messageId, relation: 'revise', author: edit.author! },
    async state => {
      assert.equal(state.currentAuthor, '乙');
      assert.equal((state.works as { author: string }[])[0]?.author, '甲');
      return { source: 'v0', use: 'original' };
    }, async part => { assert.equal(part.assetId, original.assetId); return saved; });
  for (const other of [{ ...edit, group: 'other@g.us' }, { ...edit, orders: brief.orders! }, { ...edit, messageId: 'unrelated' }]) {
    bindSelection(other, [saved.path]);
    assert.equal(other.selection, undefined);
  }
  const missing = { ...edit };
  bindSelection(missing, ['different.png']);
  assert.equal(missing.selection?.mode, 'clarify');
  bindSelection(edit, [saved.path]);
  assert.equal(edit.selection?.mode, 'edit');
  assert.equal(edit.selection?.parent, 'result');
  rememberArt(edit, 'revised', 'animation', '动起来');
  assert.equal(candidates(group)[0]?.original?.assetId, original.assetId);
  const next = { ...brief, messageId: 'next' };
  await recallArtwork(group, 'A', '延续这个主题做贴纸', { id: next.messageId, relation: 'continue' },
    async () => ({ source: 'v0', use: 'text' }), async () => assert.fail('text only'));
  bindSelection(next);
  assert.equal(next.selection?.history?.length, 2);
  rememberArt(next, 'pack', 'sticker', '一张贴纸');
  assert.equal(candidates(group)[0]?.root, 'result');
  assert.equal(candidates(group)[0]?.parent, 'revised');
  assert.equal(candidates(group, 'result')[0]?.image?.assetId, version.assetId);
  const textPack: ArtBrief = { group, messageId: 'text-pack-req', sender: 'mayuri', request: '画一套桶子贴纸',
    orders: { scope: 'A', recent: () => [], record() {} } };
  rememberArt(textPack, 'text-pack', 'sticker', '桶子贴纸九张');
  const stickerFollow = { ...textPack, messageId: 'sticker-follow' };
  await recallArtwork(group, 'A', '按桶子那套再画 9 张', { id: stickerFollow.messageId, relation: 'continue' },
    async () => ({ source: 'v0', use: 'edit' }), async () => assert.fail('sticker pack has no stored image'));
  bindSelection(stickerFollow);
  assert.equal(stickerFollow.selection?.mode, 'text');
  assert.equal(stickerFollow.selection?.parent, 'text-pack');
  const stickerOriginalMissing = { ...textPack, messageId: 'sticker-orig-missing' };
  await recallArtwork(group, 'A', '回到我上传的底图', { id: stickerOriginalMissing.messageId, relation: 'revise' },
    async () => ({ source: 'v0', use: 'original' }), async () => assert.fail('missing original should clarify'));
  bindSelection(stickerOriginalMissing);
  assert.equal(stickerOriginalMissing.selection?.mode, 'clarify');
});
