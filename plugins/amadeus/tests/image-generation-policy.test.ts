import test from 'node:test';
import assert from 'node:assert/strict';
import type { OpenClawPluginApi } from 'openclaw/plugin-sdk/core';
import { artworkSize, clearImageGenerationModelOverride, normalizeAmadeusImageGeometry, imageGenerationPolicy } from '../src/image-generation-policy.js';

test('image generation clears model-authored overrides while preserving other options', () => {
  const params = {
    action: 'generate',
    model: 'openai/gpt-image-2',
    prompt: 'a test image prompt',
    aspectRatio: '9:19.5',
    resolution: '2K',
    quality: 'high',
  };
  const rewritten = clearImageGenerationModelOverride(params);
  assert.deepEqual(rewritten, {
    action: 'generate', model: '', prompt: 'a test image prompt', aspectRatio: '9:19.5', resolution: '2K', quality: 'high',
  });
  assert.equal({ ...params, ...rewritten }.model, '', 'empty override survives OpenClaw 2026.9.4 merge semantics');
  assert.deepEqual(params, {
    action: 'generate', model: 'openai/gpt-image-2', prompt: 'a test image prompt', aspectRatio: '9:19.5', resolution: '2K', quality: 'high',
  }, 'the hook rewrites a copy and does not mutate the host event');
});

test('Amadeus geometry maps unsupported aspect/resolution controls to bounded supported sizes', () => {
  assert.deepEqual(normalizeAmadeusImageGeometry({ aspectRatio: '9:19.5', resolution: '2K' }), {
    size: '944x2048', aspectRatio: '', resolution: '',
  });
  assert.deepEqual(normalizeAmadeusImageGeometry({ aspectRatio: '9:19.5', resolution: '4K' }), {
    size: '1728x3744', aspectRatio: '', resolution: '',
  });
  assert.equal(normalizeAmadeusImageGeometry({ aspectRatio: 'invalid', resolution: '2K' }), undefined);
  assert.equal(normalizeAmadeusImageGeometry({ aspectRatio: '1:1', resolution: '12K' }), undefined);
});

test('image provider/model discovery and task status actions retain their explicit model parameter', () => {
  const model = 'openai/gpt-image-2';
  assert.equal(clearImageGenerationModelOverride({ action: 'list', model }), undefined);
  assert.equal(clearImageGenerationModelOverride({ action: 'status', model }), undefined);
  assert.equal(clearImageGenerationModelOverride({ action: 'generate', prompt: 'no override' }), undefined);
});

test('image policy reports safe routing facts and clears model overrides', () => {
  const warnings: string[] = [];
  const diagnostics: string[] = [];
  const api = {
    config: { agents: { defaults: { mediaModels: { image: { primary: 'openai/amadeus-image' } } } } },
    logger: {
      warn(message: string) { warnings.push(message); },
      info(message: string) { diagnostics.push(message); },
    },
  } as unknown as OpenClawPluginApi;
  const rewritten = imageGenerationPolicy(api, {
    runId: 'run-safe-id',
    toolCallId: 'tool-safe-id',
    params: { model: 'openai/gpt-image-2', prompt: 'redacted fixture value' },
  });
  assert.deepEqual(rewritten, { model: '', prompt: 'redacted fixture value' });
  assert.equal(warnings.length, 1);
  const event = JSON.parse(diagnostics[0] ?? '{}');
  assert.deepEqual(event, {
    event: 'image_route_tool_override_observed',
    runId: 'run-safe-id',
    toolCallId: 'tool-safe-id',
    overridePresent: true,
    overrideIgnored: true,
    configuredLogicalModel: 'openai/amadeus-image',
  });
  assert.equal(diagnostics[0]?.includes('redacted fixture value'), false, 'routing diagnostics must never include prompts');
});

test('logical image geometry preserves flexible sizes and ratios inside the adapter budget', () => {
  for (const [aspectRatio, resolution, expected] of [
    ['9:16', '2K', '1152x2048'], ['16:9', '1K', '1536x864'], ['4:3', '2K', '2048x1536'],
    ['1:1', '4K', '2880x2880'], ['16:9', '4K', '3840x2160'], ['1:8', '4K', '1280x3840'],
  ]) assert.equal(normalizeAmadeusImageGeometry({ aspectRatio, resolution })?.size, expected);
  assert.equal(normalizeAmadeusImageGeometry({ size: '1600x1248' }), undefined);
  assert.equal(normalizeAmadeusImageGeometry({ size: '1600x1248', resolution: '2K' })?.size, '2048x1600');
  for (const resolution of ['1K', '2K', '4K']) {
    for (let i = 1; i <= 500; i++) {
      const size = normalizeAmadeusImageGeometry({ aspectRatio: i + ':100', resolution })!.size;
      const [w, h] = String(size).split('x').map(Number) as [number, number];
      assert.ok(w % 16 === 0 && h % 16 === 0 && Math.max(w, h) <= 3840);
      assert.ok(w * h >= 655360 && w * h <= 8294400 && Math.max(w, h) <= 3 * Math.min(w, h));
    }
  }
});

test('artwork dimensions retain exact normalized sizes and reject malformed geometry', () => {
  assert.equal(artworkSize({}), 'auto');
  assert.equal(artworkSize({ size: '1280x960' }), '1280x960');
  assert.equal(artworkSize({ aspectRatio: '9:16', resolution: '2K' }), '1152x2048');
  for (const bad of [{ size: 'wide' }, { aspectRatio: '0:1' }, { resolution: '9K' }])
    assert.throws(() => artworkSize(bad), /invalid_artwork_geometry/);
});
