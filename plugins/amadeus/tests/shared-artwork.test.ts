import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { nativeArtReceipt, recentArt, resetArtHistoryForTesting, trackNativeArt } from '../src/art-history.js';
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
  let choice = 'latest';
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
      return Response.json({ answers: { source: { type: 'choice', choice: choice === 'none' ? 'none' : 'latest',
        probabilities: { latest: probability, none: 1 - probability }, confidence: choice === 'uncertain' ? 0.2 : 1 } } });
    },
  });
  const request = '把真由理刚发的那张帽子改成蓝色';
  const select = () => boundary.sharedArtwork(group, reply.orders.scope, request);
  trackNativeArt(brief, 'image', 'job', { prompt: 'internal-only' });
  assert.equal(await select(), undefined);
  nativeArtReceipt(group, 'image', 'job', 'receipt', part, 'mayuri');
  resetArtHistoryForTesting();
  assert.equal(await boundary.sharedArtwork('different@g.us', reply.orders.scope, request), undefined);
  assert.equal(await boundary.sharedArtwork(group, '', request), undefined);
  assert.equal(recentArt(reply), undefined);
  assert.equal(states.length, 0);
  assert.deepEqual(await select(), { kind: 'image', path: 'staged.png', type: 'image/png', size: bytes.length });
  assert.deepEqual(staged, [bytes]);
  assert.deepEqual(states, [{ previousRequest: brief.request, previousImage: { sentBy: '真由理', requestedBy: '另一位群友' }, message: request }]);

  for (choice of ['none', 'uncertain', 'offline']) assert.equal(await select(), undefined);
  choice = 'latest';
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
  assert.deepEqual(states.at(-1), { previousRequest: reply.request, previousImage: { sentBy: '冈部', requestedBy: '当前用户' }, message: request });
  onSave = undefined;
  assetGroup = 'elsewhere@g.us';
  await assert.rejects(select(), /image_asset_group_mismatch/);
  assert.equal(staged.length, 2);
});
