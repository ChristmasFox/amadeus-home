import assert from 'node:assert/strict';
import { test } from 'node:test';
import { verifyOpenClawFixedModelProfile } from '../verify-openclaw-fixed-model-profile.mjs';

function validProfile() {
  return {
    agents: {
      defaults: {
        model: { primary: 'openai/gpt-6.1-terra', fallbacks: [] },
        modelPolicy: { allow: ['openai/gpt-6.1-terra'] },
        thinkingDefault: 'low',
        heartbeat: { every: '0m' },
        utilityModel: '',
        imageModel: '',
        pdfModel: '',
        subagents: { maxSpawnDepth: 1 },
        compaction: { enabled: false, memoryFlush: { enabled: false } },
      },
      list: [],
    },
    memory: { search: { enabled: false } },
    plugins: {
      enabled: true,
      allow: ['amadeus'],
      entries: { amadeus: { enabled: true }, 'memory-core': { enabled: false } },
    },
    tools: { deny: ['sessions_spawn', 'session_status'], media: { models: [], audio: { enabled: false } } },
    cron: { enabled: false },
  };
}

test('fixed-model profile accepts explicit model and auxiliary-task isolation', () => {
  assert.deepEqual(verifyOpenClawFixedModelProfile(validProfile()), { valid: true, violations: [] });
});

test('fixed-model profile accepts only the exact declared loopback egress broker endpoint', () => {
  const config = validProfile();
  const proxyBaseUrl = 'http://127.0.0.1:43127/v1/';
  config.models = { mode: 'replace', catalogRefresh: { enabled: false }, providers: { openai: {
    baseUrl: proxyBaseUrl,
    api: 'openai-responses',
    models: [{ id: 'gpt-6.1-terra', api: 'openai-responses' }],
  } } };
  assert.deepEqual(verifyOpenClawFixedModelProfile(config, { egressProxyBaseUrl: proxyBaseUrl }),
    { valid: true, violations: [] });
  assert.ok(verifyOpenClawFixedModelProfile(config).violations.includes('model_provider_endpoint_not_fixed'));
  assert.ok(verifyOpenClawFixedModelProfile(config, { egressProxyBaseUrl: 'http://127.0.0.1:43128/v1/' })
    .violations.includes('model_provider_endpoint_not_fixed'));
});

test('fixed-model profile requires a replaced one-model catalog and the local broker endpoint', () => {
  const config = validProfile();
  const result = verifyOpenClawFixedModelProfile(config, { egressProxyBaseUrl: 'http://127.0.0.1:43127/v1/' });
  assert.ok(result.violations.includes('model_catalog_not_replaced'));
  assert.ok(result.violations.includes('model_catalog_refresh_not_disabled'));
  assert.ok(result.violations.includes('model_provider_catalog_not_isolated'));
});

test('fixed-model profile rejects an invalid expected broker URL', () => {
  const result = verifyOpenClawFixedModelProfile(validProfile(), {
    egressProxyBaseUrl: 'https://api.openai.com/v1/',
  });
  assert.ok(result.violations.includes('egress_proxy_option_invalid'));
});

test('fixed-model profile rejects Lab combo and auxiliary model routes without echoing config', () => {
  const config = validProfile();
  config.agents.defaults.model = { primary: 'nine_router/arthur-combo', fallbacks: ['fallback/model'] };
  config.agents.defaults.utilityModel = 'openai/gpt-6.1-terra';
  config.agents.defaults.voiceModel = 'another/model';
  config.agents.defaults.imageModel = 'another/image-model';
  config.agents.defaults.pdfModel = 'another/pdf-model';
  config.agents.defaults.modelPolicy.allow = ['openai/gpt-6.1-terra', 'another/model'];
  config.agents.defaults.subagents = { model: 'another/model', maxSpawnDepth: 2 };
  config.tools.deny = [];
  config.cron.enabled = true;
  config.agents.defaults.compaction = { enabled: true, model: 'nine_router/Qwen/qwen-plus' };
  config.agents.defaults.compaction.memoryFlush = { enabled: true, model: 'another/model' };
  config.memory.search = { enabled: true, model: 'Qwen/qwen3.7-text-embedding-flash' };
  config.plugins.entries['memory-core'].enabled = true;
  config.plugins.entries.openai = { enabled: true, config: { model: 'another/model' } };
  config.plugins.entries.unlisted = {};
  config.plugins.allow = ['amadeus', 'openai'];
  config.hooks = { internal: { entries: { 'session-memory': { enabled: true } } } };
  config.tools.media = { models: [{ provider: 'openai', model: 'image-model' }], audio: { enabled: true } };
  config.models = { providers: { openai: { baseUrl: 'https://nine-router.example/v1/', models: [{ id: 'another/model' }] } } };
  config.agents.list = [{ id: 'fixture', model: { primary: 'another/model' } }];
  config.cron.jobs = [{ name: 'PRIVATE_JOB_NAME', prompt: 'PRIVATE_JOB_PROMPT' }];
  config.channels = { telegram: 'PRIVATE_CHANNEL_CONFIG' };

  const result = verifyOpenClawFixedModelProfile(config);
  assert.equal(result.valid, false);
  for (const violation of ['default_model_mismatch', 'model_fallback_policy_not_explicit',
    'utility_model_not_disabled', 'voice_model_not_disabled', 'image_model_not_disabled',
    'pdf_model_not_disabled', 'model_override_policy_not_isolated',
    'subagent_model_route_mismatch', 'subagents_not_isolated', 'subagent_tool_not_denied',
    'auxiliary_tool_not_denied', 'cron_not_disabled',
    'proactive_compaction_not_disabled', 'compaction_model_route_present',
    'compaction_memory_flush_not_disabled', 'compaction_memory_flush_model_route_present',
    'memory_search_not_disabled', 'memory_core_plugin_not_disabled', 'plugin_allowlist_not_isolated',
    'background_plugin_enabled', 'internal_background_hook_enabled', 'tool_media_model_routes_present',
    'tool_audio_not_disabled', 'model_provider_endpoint_not_fixed', 'provider_model_catalog_contains_other_models',
    'agent_model_override_present']) {
    assert.ok(result.violations.includes(violation), violation);
  }
  assert.equal(JSON.stringify(result).includes('PRIVATE_JOB'), false);
  assert.equal(JSON.stringify(result).includes('Qwen'), false);
});
