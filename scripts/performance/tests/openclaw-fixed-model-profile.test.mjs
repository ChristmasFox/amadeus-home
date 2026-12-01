import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createOpenClawFixedModelProfile } from '../build-openclaw-fixed-model-profile.mjs';

test('isolated OpenClaw profile routes only through the explicit local broker', () => {
  const root = mkdtempSync(join(tmpdir(), 'amadeus-openclaw-profile-'));
  const pluginPath = join(root, 'amadeus-plugin');
  const workspacePath = join(root, 'workspace');
  mkdirSync(pluginPath, { mode: 0o700 });
  mkdirSync(workspacePath, { mode: 0o700 });
  try {
    const profile = createOpenClawFixedModelProfile({
      egressProxyBaseUrl: 'http://127.0.0.1:43127/v1/',
      pluginPath,
      workspacePath,
    });
    assert.equal(profile.agents.defaults.model.primary, 'openai/gpt-6.1-terra');
    assert.deepEqual(profile.agents.defaults.model.fallbacks, []);
    assert.equal(profile.agents.defaults.thinkingDefault, 'low');
    assert.equal(profile.agents.defaults.subagents.maxSpawnDepth, 1);
    assert.deepEqual(profile.tools.deny, ['sessions_spawn', 'session_status']);
    assert.equal(profile.models.mode, 'replace');
    assert.equal(profile.models.catalogRefresh.enabled, false);
    assert.equal(profile.models.providers.openai.baseUrl, 'http://127.0.0.1:43127/v1/');
    assert.equal(profile.models.providers.openai.auth, 'api-key');
    assert.equal(profile.models.providers.openai.apiKey, undefined);
    assert.deepEqual(profile.plugins.allow, ['amadeus']);
    assert.deepEqual(profile.plugins.load.paths, [realpathSync(pluginPath)]);
    assert.equal(profile.memory.search.enabled, false);
    assert.equal(profile.telemetry.enabled, false);
    assert.equal(profile.cron.enabled, false);
    assert.equal(JSON.stringify(profile).includes('OPENAI_API_KEY'), false);
    assert.equal(JSON.stringify(profile).includes('nine_router'), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('isolated OpenClaw profile rejects non-loopback and credential-bearing broker URLs', () => {
  const root = mkdtempSync(join(tmpdir(), 'amadeus-openclaw-profile-'));
  const pluginPath = join(root, 'amadeus-plugin');
  const workspacePath = join(root, 'workspace');
  mkdirSync(pluginPath, { mode: 0o700 });
  mkdirSync(workspacePath, { mode: 0o700 });
  try {
    for (const egressProxyBaseUrl of [
      'https://api.openai.com/v1/',
      'http://127.0.0.1:43127/v1/?token=secret',
      'http://127.0.0.1:43127/v1',
      'http://example.test:43127/v1/',
    ]) {
      assert.throws(() => createOpenClawFixedModelProfile({ egressProxyBaseUrl, pluginPath, workspacePath }),
        /performance_profile_proxy_url_invalid/u);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('isolated OpenClaw profile supports the completion API used by the 9Router route', () => {
  const root = mkdtempSync(join(tmpdir(), 'amadeus-openclaw-profile-nine-router-'));
  const pluginPath = join(root, 'amadeus-plugin');
  const workspacePath = join(root, 'workspace');
  mkdirSync(pluginPath, { mode: 0o700 });
  mkdirSync(workspacePath, { mode: 0o700 });
  try {
    const profile = createOpenClawFixedModelProfile({
      egressProxyBaseUrl: 'http://127.0.0.1:43127/v1/',
      pluginPath,
      workspacePath,
      providerId: 'openai',
      providerApi: 'openai-completions',
    });
    assert.equal(profile.agents.defaults.model.primary, 'openai/gpt-6.1-terra');
    assert.deepEqual(Object.keys(profile.models.providers), ['openai']);
    assert.equal(profile.models.providers.openai.api, 'openai-completions');
    assert.equal(profile.models.providers.openai.models[0].compat.supportsReasoningEffort, true);
    assert.deepEqual(profile.models.providers.openai.models[0].compat.supportedReasoningEfforts, ['low']);
    assert.throws(() => createOpenClawFixedModelProfile({
      egressProxyBaseUrl: 'http://127.0.0.1:43127/v1/',
      pluginPath,
      workspacePath,
      providerId: 'nine_router',
      providerApi: 'openai-responses',
    }), /performance_profile_provider_route_invalid/u);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
