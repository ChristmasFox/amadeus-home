import test from 'node:test';
import assert from 'node:assert/strict';
import type { OpenClawPluginApi } from 'openclaw/plugin-sdk/core';
import { registerImageAssets, repairInboundReferenceParams } from '../src/image-assets.js';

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
