import { readFileSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const REQUIRED_MODEL_ID = 'gpt-6.1-terra';

export function verifyOpenClawFixedModelProfile(config, options = {}) {
  const violations = [];
  if (!config || typeof config !== 'object' || Array.isArray(config)) {
    return { valid: false, violations: ['config_shape_invalid'] };
  }
  if (options.egressProxyBaseUrl !== undefined) {
    let broker;
    try { broker = new URL(options.egressProxyBaseUrl); } catch { /* reject below */ }
    if (!broker || broker.protocol !== 'http:' || broker.hostname !== '127.0.0.1' || !broker.port
      || broker.pathname !== '/v1/' || broker.username || broker.password || broker.search || broker.hash) {
      violations.push('egress_proxy_option_invalid');
    }
  }

  const providers = config.models?.providers;
  const inferredProviderIds = providers && typeof providers === 'object' && !Array.isArray(providers)
    ? Object.keys(providers) : [];
  const providerId = options.providerId ?? (inferredProviderIds.length === 1 ? inferredProviderIds[0] : 'openai');
  const providerApi = options.providerApi ?? providers?.[providerId]?.api
    ?? 'openai-responses';
  const requiredModelRef = `${providerId}/${REQUIRED_MODEL_ID}`;
  const supportedProviderRoute = providerId === 'openai'
    && ['openai-responses', 'openai-completions'].includes(providerApi);
  if (!supportedProviderRoute) violations.push('model_provider_route_not_fixed');

  const defaults = config.agents?.defaults ?? {};
  const model = defaults.model;
  const primary = typeof model === 'string' ? model : model?.primary;
  if (primary !== requiredModelRef) violations.push('default_model_mismatch');
  if (!model || typeof model !== 'object' || !Array.isArray(model.fallbacks) || model.fallbacks.length !== 0) {
    violations.push('model_fallback_policy_not_explicit');
  }
  if (defaults.thinkingDefault !== 'low') violations.push('reasoning_level_mismatch');
  if (defaults.heartbeat?.every !== '0m') violations.push('heartbeat_not_disabled');
  if (defaults.utilityModel !== '') violations.push('utility_model_not_disabled');
  if (defaults.imageModel !== '') violations.push('image_model_not_disabled');
  if (defaults.pdfModel !== '') violations.push('pdf_model_not_disabled');
  if (defaults.voiceModel !== undefined && defaults.voiceModel !== '') violations.push('voice_model_not_disabled');
  const modelPolicy = defaults.modelPolicy?.allow;
  if (!Array.isArray(modelPolicy) || modelPolicy.length !== 1 || modelPolicy[0] !== requiredModelRef) {
    violations.push('model_override_policy_not_isolated');
  }
  const configuredModels = defaults.models;
  if (configuredModels && typeof configuredModels === 'object' && !Array.isArray(configuredModels)
    && Object.keys(configuredModels).some(modelRef => modelRef !== requiredModelRef)) {
    violations.push('agent_model_catalog_contains_other_models');
  }
  const subagentModel = defaults.subagents?.model;
  if (defaults.subagents?.maxSpawnDepth !== 1) violations.push('subagents_not_isolated');
  const deniedTools = new Set(Array.isArray(config.tools?.deny) ? config.tools.deny : []);
  if (!deniedTools.has('sessions_spawn')) {
    violations.push('subagent_tool_not_denied');
  }
  if (!deniedTools.has('session_status')) violations.push('auxiliary_tool_not_denied');
  if (subagentModel !== undefined && subagentModel !== null) {
    const subagentPrimary = typeof subagentModel === 'string' ? subagentModel : subagentModel?.primary;
    if (subagentPrimary !== requiredModelRef) violations.push('subagent_model_route_mismatch');
    if (subagentModel && typeof subagentModel === 'object'
      && (!Array.isArray(subagentModel) && (!Array.isArray(subagentModel.fallbacks) || subagentModel.fallbacks.length !== 0))) {
      violations.push('subagent_model_fallback_policy_not_explicit');
    }
  }

  const compaction = defaults.compaction ?? {};
  if (compaction.enabled !== false) violations.push('proactive_compaction_not_disabled');
  if (compaction.model !== undefined && compaction.model !== null) violations.push('compaction_model_route_present');
  const memoryFlush = compaction.memoryFlush ?? {};
  if (memoryFlush.enabled !== false) violations.push('compaction_memory_flush_not_disabled');
  if (memoryFlush.model !== undefined && memoryFlush.model !== null) {
    violations.push('compaction_memory_flush_model_route_present');
  }

  const mediaModels = defaults.mediaModels;
  if (mediaModels !== undefined && mediaModels !== null
    && (typeof mediaModels !== 'object' || Array.isArray(mediaModels) || Object.keys(mediaModels).length > 0)) {
    violations.push('agent_media_model_routes_present');
  }

  const memorySearch = config.memory?.search ?? {};
  if (memorySearch.enabled !== false) violations.push('memory_search_not_disabled');
  if (config.plugins?.entries?.['memory-core']?.enabled !== false) {
    violations.push('memory_core_plugin_not_disabled');
  }
  if (config.plugins?.enabled !== true) violations.push('plugin_system_not_explicitly_enabled');
  const allowedPlugins = new Set(['amadeus']);
  const pluginAllowlist = config.plugins?.allow;
  if (!Array.isArray(pluginAllowlist) || pluginAllowlist.length !== 1 || pluginAllowlist[0] !== 'amadeus') {
    violations.push('plugin_allowlist_not_isolated');
  }
  const pluginEntries = config.plugins?.entries;
  if (!pluginEntries || typeof pluginEntries !== 'object' || Array.isArray(pluginEntries)) {
    violations.push('plugin_entries_not_explicit');
  } else {
    for (const [pluginId, entry] of Object.entries(pluginEntries)) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
        violations.push('plugin_entry_invalid');
      } else if (entry.enabled !== false && !allowedPlugins.has(pluginId)) {
        violations.push('background_plugin_enabled');
      }
    }
    if (pluginEntries.amadeus?.enabled !== true) violations.push('performance_plugin_not_enabled');
  }

  const internalHooks = config.hooks?.internal?.entries;
  if (internalHooks && typeof internalHooks === 'object' && !Array.isArray(internalHooks)
    && Object.values(internalHooks).some(entry => entry && typeof entry === 'object' && entry.enabled !== false)) {
    violations.push('internal_background_hook_enabled');
  }

  const media = config.tools?.media ?? {};
  if (media.models !== undefined && (!Array.isArray(media.models) || media.models.length > 0)) {
    violations.push('tool_media_model_routes_present');
  }
  if (media.audio?.enabled !== false) violations.push('tool_audio_not_disabled');

  if (options.egressProxyBaseUrl) {
    if (config.models?.mode !== 'replace') violations.push('model_catalog_not_replaced');
    if (config.models?.catalogRefresh?.enabled !== false) violations.push('model_catalog_refresh_not_disabled');
    if (!providers || typeof providers !== 'object' || Array.isArray(providers)
      || Object.keys(providers).length !== 1 || !providers[providerId]) {
      violations.push('model_provider_catalog_not_isolated');
    }
  }
  if (providers && typeof providers === 'object' && !Array.isArray(providers)) {
    if (Object.keys(providers).some(configuredProviderId => configuredProviderId !== providerId)) {
      violations.push('additional_model_providers_present');
    }
    const fixedProvider = providers[providerId];
    if (options.egressProxyBaseUrl
      && (!Array.isArray(fixedProvider?.models) || fixedProvider.models.length !== 1
        || fixedProvider.models[0]?.id !== REQUIRED_MODEL_ID
        || fixedProvider.models[0]?.api !== providerApi
        || fixedProvider.api !== providerApi)) {
      violations.push('model_provider_model_not_isolated');
    }
    if (fixedProvider?.baseUrl !== undefined) {
      let endpoint;
      try { endpoint = new URL(fixedProvider.baseUrl); } catch { endpoint = undefined; }
      let expectedProxy;
      try { expectedProxy = options.egressProxyBaseUrl ? new URL(options.egressProxyBaseUrl) : undefined; } catch { /* reject below */ }
      const matchesExpectedProxy = endpoint && expectedProxy
        && expectedProxy.protocol === 'http:' && expectedProxy.hostname === '127.0.0.1'
        && Boolean(expectedProxy.port) && expectedProxy.pathname === '/v1/'
        && endpoint.href === expectedProxy.href;
      const matchesOfficialOpenAi = endpoint?.protocol === 'https:' && endpoint.hostname === 'api.openai.com'
        && (endpoint.port === '' || endpoint.port === '443') && ['/v1', '/v1/'].includes(endpoint.pathname);
      if ((!matchesOfficialOpenAi && !matchesExpectedProxy) || endpoint?.username || endpoint?.password
        || endpoint?.search || endpoint?.hash) {
        violations.push('model_provider_endpoint_not_fixed');
      }
    }
    for (const provider of Object.values(providers)) {
      if (provider && typeof provider === 'object' && !Array.isArray(provider)
        && provider.models !== undefined && !Array.isArray(provider.models)) {
        violations.push('provider_model_catalog_invalid');
      }
      const models = provider && typeof provider === 'object' && Array.isArray(provider.models)
        ? provider.models : [];
      if (models.some(model => !model || typeof model !== 'object' || model.id !== REQUIRED_MODEL_ID)) {
        violations.push('provider_model_catalog_contains_other_models');
      }
    }
  }

  const agents = Array.isArray(config.agents?.list) ? config.agents.list : [];
  if (config.agents?.list !== undefined && !Array.isArray(config.agents.list)) {
    violations.push('agent_list_invalid');
  }
  if (agents.length > 0) violations.push('additional_agents_present');
  if (agents.some(agent => agent && typeof agent === 'object' && agent.model !== undefined)) {
    violations.push('agent_model_override_present');
  }
  if (config.cron !== undefined && (!config.cron || typeof config.cron !== 'object'
    || Array.isArray(config.cron) || config.cron.enabled !== false)) {
    violations.push('cron_not_disabled');
  }
  if (Array.isArray(config.cron?.jobs) && config.cron.jobs.length > 0) {
    violations.push('cron_jobs_present');
  }

  const channels = config.channels;
  if (channels !== undefined) {
    if (!channels || typeof channels !== 'object' || Array.isArray(channels)) {
      violations.push('channel_config_invalid');
    } else if (Object.values(channels).some(channel => !channel || typeof channel !== 'object'
      || Array.isArray(channel) || channel.enabled !== false)) {
      violations.push('channel_enabled');
    }
  }

  return { valid: violations.length === 0, violations: [...new Set(violations)].sort() };
}

function main() {
  const args = process.argv.slice(2);
  const configPath = args.find(value => !value.startsWith('--'));
  const proxyIndex = args.indexOf('--egress-proxy-base-url');
  const egressProxyBaseUrl = proxyIndex >= 0 ? args[proxyIndex + 1] : undefined;
  if (!configPath || !isAbsolute(configPath) || (proxyIndex >= 0 && !egressProxyBaseUrl)) {
    process.stderr.write('usage: node scripts/performance/verify-openclaw-fixed-model-profile.mjs /absolute/openclaw.json [--egress-proxy-base-url http://127.0.0.1:PORT/v1/]\n');
    process.exitCode = 2;
    return;
  }

  let config;
  try {
    config = JSON.parse(readFileSync(resolve(configPath), 'utf8'));
  } catch {
    process.stdout.write(JSON.stringify({ valid: false, violations: ['config_unreadable'] }) + '\n');
    process.exitCode = 2;
    return;
  }

  const result = verifyOpenClawFixedModelProfile(config, { egressProxyBaseUrl });
  process.stdout.write(JSON.stringify(result) + '\n');
  if (!result.valid) process.exitCode = 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
