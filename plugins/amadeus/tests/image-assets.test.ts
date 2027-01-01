import test from 'node:test';
import assert from 'node:assert/strict';
import type { OpenClawPluginApi } from 'openclaw/plugin-sdk/core';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { configFor } from '../src/config.js';
import { deliveryRuns } from '../src/delivery-runs.js';
import { inboundArtwork, registerImageAssets, repairInboundReferenceParams, upscaleImage } from '../src/image-assets.js';

test('rebinds model-authored inbound staging paths to the current channel path', () => {
  const canonical = '/home/node/.openclaw/workspace/media/inbound/openclaw-staged-abfbb217-c172-4987/input-reference.jpg';
  const malformed = '/home/node/.openclaw/workspace/media/inbound/openclaw-staged-abfbb217c172-4987/input-reference.jpg';
  const repaired = repairInboundReferenceParams({ image: malformed }, canonical);
  assert.deepEqual(repaired, { image: canonical });
});

test('does not rewrite durable generated paths and deduplicates inbound arrays', () => {
  const canonical = '/home/node/.openclaw/workspace/media/inbound/openclaw-staged-current/input-reference.png';
  const malformed = '/home/node/.openclaw/workspace/media/inbound/openclaw-staged-current/input-reference.pngx';
  const durable = '/home/node/.openclaw/media/tool-image-generation/generated.png';
  assert.equal(repairInboundReferenceParams({ image: durable }, canonical), undefined);
  assert.deepEqual(repairInboundReferenceParams({ images: [malformed, '/tmp/other.png', canonical] }, canonical), {
    images: [canonical, '/tmp/other.png'],
  });
});

test('self-directed images honor reference intent for all three artists', () => {
  type Hook = (event: object, context: object) => { params: Record<string, unknown> };
  let before!: Hook;
  registerImageAssets({
    config: {}, logger: { info() {} }, registerTool() {},
    on(name: string, hook: Hook) { if (name === 'before_tool_call') before = hook; },
  } as unknown as OpenClawPluginApi);
  const capped = before({ toolName: 'image_generate', params: { count: 1, requestedCount: 10, prompt: '猫' } },
    { sessionKey: 'agent:main:whatsapp:secondary:direct:peer' }).params;
  assert.equal(capped.count, 1);
  assert.match(String(capped.receiptText), /单次最多 1 张，本次画 1 张/);
  for (const agent of ['main', 'mayuri', 'okabe']) {
    for (const referenceMode of ['edit', 'inspire', 'none', undefined]) {
      const params = { prompt: '窗外的猫', image: 'photo.png', images: ['second.png'], extraPrompts: ['秋天', '冬天'], referenceMode, quality: 'max', count: 3 };
      const result = before({ toolName: 'image_generate', params }, { sessionKey: 'agent:' + agent + ':whatsapp:group:lab@g.us' }).params;
      assert.equal(result.quality, 'max');
      assert.equal(result.count, 1);
      assert.match(String(result.receiptText), /最多 1 张/);
      assert.equal(result.image, referenceMode === 'none' ? '' : params.image);
      assert.deepEqual(result.images, referenceMode === 'none' ? [] : params.images);
      assert.equal(String(result.prompt).includes('编辑范围约束'), referenceMode === 'edit');
      assert.equal(String(result.prompt).includes('灵感'), referenceMode === 'inspire' || referenceMode === undefined);
      assert.deepEqual(result.extraPrompts, []);
    }
  }
});

test('group upscaling pins the selected image despite interleaved member uploads and duplicate hooks', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'lab-group-upscale-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'token'), 'fixture');
  const hooks = new Map<string, (event: object, ctx: object) => unknown>();
  const api = {
    config: {}, pluginConfig: { imageAssetServiceTokenFile: join(dir, 'token') },
    on(name: string, hook: (event: object, ctx: object) => unknown) { hooks.set(name, hook); },
    logger: { warn() {} }, registerTool() {},
  } as unknown as OpenClawPluginApi;
  registerImageAssets(api);
  const config = configFor(api);
  const conversationId = 'artwork@g.us';
  const sessionKey = 'agent:main:whatsapp:group:' + conversationId;
  const ctx = { sessionKey, nativeChannelId: conversationId, messageChannel: 'whatsapp' };
  const uploads: string[] = [];
  const targets: { imageId?: string; replyMessageId?: string }[] = [];
  const id = (ch: string) => 'img_' + ch.repeat(32);
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    let imageId = id('d');
    if (new URL(url).pathname === '/v1/assets/import') {
      const origin = JSON.parse(new Headers(init.headers).get('X-Amadeus-Origin')!);
      uploads.push(origin.messageId);
      if (origin.messageId === 'failed') return Response.json({}, { status: 500 });
      imageId = id(origin.messageId);
    } else {
      assert.equal(new URL(url).pathname, '/v1/upscale');
      targets.push(JSON.parse(String(init.body)));
    }
    return Response.json({ asset: { imageId, storageKey: 'result.png', width: 1, height: 1,
      mimeType: 'image/png', status: 'ready', sha256: 'f'.repeat(64), byteSize: 16 } });
  });
  const received = (messageId: string) => {
    const path = join(dir, messageId + '.png');
    writeFileSync(path, 'fixture');
    return hooks.get('message_received')!({ media: [{ path, kind: 'image' }] },
      { sessionKey, channelId: 'whatsapp', conversationId, messageId });
  };
  const dispatch = (messageId: string, replyToId?: string) => {
    hooks.get('before_dispatch')!({}, { sessionKey, channelId: 'whatsapp', conversationId, messageId, replyToId });
    hooks.get('before_dispatch')!({}, { sessionKey, channelId: 'whatsapp', conversationId, messageId, replyToId });
    return upscaleImage(config, { target: { imageId: id('c') } }, ctx);
  };
  await received('a');
  assert.equal(inboundArtwork(sessionKey, 'a', [join(dir, 'a.png')])?.assetId, id('a'));
  assert.equal(inboundArtwork(sessionKey, 'a', [join(dir, 'b.png')]), undefined);
  await received('b');
  await received('a');
  await dispatch('a');
  await dispatch('b');
  await dispatch('a');
  const inFlight = received('e');
  await dispatch('e');
  await inFlight;
  assert.deepEqual(uploads, ['a', 'b', 'e']);
  assert.deepEqual(targets.map(t => t.imageId), [id('a'), id('b'), id('a'), id('e')]);
  await received('failed');
  await assert.rejects(dispatch('failed'), /image_reference_registration_failed/);
  assert.equal(targets.length, 4);
  await dispatch('new', 'selected-quote');
  assert.equal(targets.at(-1)?.replyMessageId, 'selected-quote');
  assert.equal(targets.at(-1)?.imageId, undefined);
});

test('a model-provided asset ID must belong to the WhatsApp group before upscaling', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'lab-upscale-origin-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'token'), 'fixture');
  const config = configFor({ config: {}, pluginConfig: { imageAssetServiceTokenFile: join(dir, 'token') } } as never);
  const conversationId = 'group-b@g.us';
  const sessionKey = 'agent:okabe:whatsapp:group:' + conversationId + ':thread:whatsapp-account-okabe';
  const imageId = 'img_' + 'c'.repeat(32);
  let origin: object | undefined;
  let upscales = 0;
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    const path = new URL(url).pathname;
    if (path === '/v1/upscale') {
      upscales++;
      assert.equal(JSON.parse(String(init.body)).imageId, imageId);
      assert.equal(JSON.parse(String(init.body)).conversationId, conversationId);
    } else assert.equal(path, '/v1/assets/' + imageId + '/metadata');
    return Response.json({ asset: { imageId, origin, storageKey: 'result.png', width: 1, height: 1,
      mimeType: 'image/png', status: 'ready', sha256: 'f'.repeat(64), byteSize: 16 } });
  });
  const select = () => upscaleImage(config, { target: { imageId } }, { sessionKey, messageChannel: 'whatsapp' });
  for (origin of [undefined, { channel: 'whatsapp', conversationId: 'group-a@g.us' },
    { channel: 'telegram', conversationId }, { channel: 'whatsapp', conversationId: 'direct' }]) {
    await assert.rejects(select(), /image_asset_group_mismatch/);
  }
  assert.equal(upscales, 0);
  origin = { channel: 'whatsapp', conversationId };
  await select();
  assert.equal(upscales, 1);
});

test('a pinned correction cannot silently discard the chosen group reference', () => {
  type Hook = (event: object, context: object) => { params: Record<string, unknown> };
  let before!: Hook;
  registerImageAssets({ config: {}, logger: { info() {} }, registerTool() {},
    on(name: string, hook: Hook) { if (name === 'before_tool_call') before = hook; },
  } as unknown as OpenClawPluginApi);
  for (const sender of ['main', 'mayuri', 'okabe'] as const) {
    const sessionKey = 'agent:' + sender + ':whatsapp:group:fixture@g.us';
    const runId = 'edit-' + sender;
    const path = '/fixture/media/inbound/bound.png';
    deliveryRuns.start({ runId, sessionKey, origin: 'external_user', channel: 'whatsapp' },
      { brief: { group: 'fixture@g.us', sender, messageId: 'edit', request: '修一下手',
        selection: { mode: 'edit', parent: 'first', path } } });
    const params = { prompt: '上下分镜', referenceMode: 'none', image: '', images: [] };
    const result = before({ toolName: 'image_generate', params, runId }, { sessionKey }).params;
    assert.equal(result.image, path);
    assert.equal(result.referenceMode, 'edit');
    assert.match(String(result.prompt), /编辑范围约束/);
    assert.equal(before({ toolName: 'image_generate', params, runId: 'other' }, { sessionKey }).params.image, '');
  }
});
