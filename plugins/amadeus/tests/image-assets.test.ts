import test from 'node:test';
import assert from 'node:assert/strict';
import type { OpenClawPluginApi } from 'openclaw/plugin-sdk/core';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { configFor } from '../src/config.js';
import { registerImageAssets, repairInboundReferenceParams, upscaleImage } from '../src/image-assets.js';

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
  for (const agent of ['main', 'mayuri', 'okabe']) {
    for (const referenceMode of ['edit', 'inspire', 'none', undefined]) {
      const params = { prompt: '窗外的猫', image: 'photo.png', images: ['second.png'], extraPrompts: ['秋天', '冬天'], referenceMode, quality: 'max', count: 3 };
      const result = before({ toolName: 'image_generate', params }, { sessionKey: 'agent:' + agent + ':whatsapp:group:lab@g.us' }).params;
      assert.equal(result.quality, 'max');
      assert.equal(result.count, 3);
      assert.equal(result.image, referenceMode === 'none' ? '' : params.image);
      assert.deepEqual(result.images, referenceMode === 'none' ? [] : params.images);
      assert.equal(String(result.prompt).includes('编辑范围约束'), referenceMode === 'edit');
      assert.equal(String(result.prompt).includes('灵感'), referenceMode === 'inspire' || referenceMode === undefined);
      assert.deepEqual(result.extraPrompts, params.extraPrompts.map(scene => String(result.prompt).replace(params.prompt, scene)));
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
  const targets: (string | undefined)[] = [];
  const id = (ch: string) => 'img_' + ch.repeat(32);
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    let imageId = id('d');
    if (new URL(url).pathname === '/v1/assets/import') {
      const origin = JSON.parse(new Headers(init.headers).get('X-Amadeus-Origin')!);
      uploads.push(origin.messageId);
      if (origin.messageId === 'failed') return Response.json({}, { status: 500 });
      imageId = id(origin.messageId);
    } else {
      targets.push(JSON.parse(String(init.body)).imageId);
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
    return upscaleImage(config, { target: { imageId: id('c') } }, ctx);
  };
  await received('a');
  await received('b');
  await received('a');
  await dispatch('a');
  await dispatch('b');
  const inFlight = received('e');
  await dispatch('e');
  await inFlight;
  assert.deepEqual(uploads, ['a', 'b', 'e']);
  assert.deepEqual(targets, [id('a'), id('b'), id('e')]);
  await received('failed');
  await assert.rejects(dispatch('failed'), /image_reference_registration_failed/);
  assert.equal(targets.length, 3);
  await dispatch('new', 'selected-quote');
  assert.equal(targets.at(-1), id('c'));
});
