#!/usr/bin/env node
import { closeSync, lstatSync, mkdirSync, openSync, realpathSync, writeSync } from 'node:fs';
import { dirname, isAbsolute, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { verifyOpenClawFixedModelProfile } from './verify-openclaw-fixed-model-profile.mjs';

const MODEL_ID = 'gpt-6.1-terra';
const DEFAULT_PROVIDER_ID = 'openai';
const DEFAULT_PROVIDER_API = 'openai-responses';

function argument(name) {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

function requirePrivateDirectory(path, code) {
  if (!isAbsolute(path)) throw new Error(code + '_path_must_be_absolute');
  mkdirSync(path, { recursive: true, mode: 0o700 });
  const stat = lstatSync(path);
  if (!stat.isDirectory() || stat.isSymbolicLink() || (stat.mode & 0o077) !== 0
    || (typeof process.getuid === 'function' && stat.uid !== process.getuid())) {
    throw new Error(code + '_directory_permissions_invalid');
  }
  return realpathSync(path);
}

function loopbackProxyBaseUrl(value) {
  let url;
  try { url = new URL(value); } catch { throw new Error('performance_profile_proxy_url_invalid'); }
  if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || !url.port || url.pathname !== '/v1/'
    || url.username || url.password || url.search || url.hash) {
    throw new Error('performance_profile_proxy_url_invalid');
  }
  return url.href;
}

export function createOpenClawFixedModelProfile(input) {
  const proxyBaseUrl = loopbackProxyBaseUrl(input?.egressProxyBaseUrl);
  if (!input || !isAbsolute(input.pluginPath) || !isAbsolute(input.workspacePath)) {
    throw new Error('performance_profile_paths_must_be_absolute');
  }
  const pluginStat = lstatSync(input.pluginPath);
  const workspaceStat = lstatSync(input.workspacePath);
  if (pluginStat.isSymbolicLink() || (!pluginStat.isDirectory() && !pluginStat.isFile())) {
    throw new Error('performance_profile_plugin_path_invalid');
  }
  if (!workspaceStat.isDirectory() || workspaceStat.isSymbolicLink()) {
    throw new Error('performance_profile_workspace_path_invalid');
  }
  const providerId = input.providerId ?? DEFAULT_PROVIDER_ID;
  const providerApi = input.providerApi ?? DEFAULT_PROVIDER_API;
  const routeIsAllowed = providerId === 'openai'
    && ['openai-responses', 'openai-completions'].includes(providerApi);
  if (!routeIsAllowed) throw new Error('performance_profile_provider_route_invalid');
  const modelRef = `${providerId}/${MODEL_ID}`;
  const providerModel = {
    id: MODEL_ID,
    name: MODEL_ID,
    api: providerApi,
    reasoning: true,
    input: ['text'],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 200_000,
    maxTokens: 4096,
    ...(providerApi === 'openai-completions' ? {
      compat: { supportsReasoningEffort: true, supportedReasoningEfforts: ['low'] },
    } : {}),
  };

  const profile = {
    env: { shellEnv: { enabled: false } },
    models: {
      mode: 'replace',
      catalogRefresh: { enabled: false },
      providers: {
        [providerId]: {
          baseUrl: proxyBaseUrl,
          api: providerApi,
          auth: 'api-key',
          authHeader: true,
          models: [providerModel],
        },
      },
    },
    agents: {
      defaults: {
        workspace: realpathSync(input.workspacePath),
        cwd: realpathSync(input.workspacePath),
        skipBootstrap: true,
        model: { primary: modelRef, fallbacks: [] },
        modelPolicy: { allow: [modelRef] },
        thinkingDefault: 'low',
        utilityModel: '',
        imageModel: '',
        pdfModel: '',
        voiceModel: '',
        mediaModels: {},
        heartbeat: { every: '0m' },
        compaction: { enabled: false, memoryFlush: { enabled: false } },
        // OpenClaw's schema requires a positive depth. Tool policy below is
        // the hard stop for spawning any model-backed child sessions.
        subagents: { maxSpawnDepth: 1 },
      },
    },
    memory: { search: { enabled: false } },
    plugins: {
      enabled: true,
      allow: ['amadeus'],
      load: { paths: [realpathSync(input.pluginPath)] },
      slots: { memory: 'none', contextEngine: 'legacy' },
      entries: { amadeus: { enabled: true }, 'memory-core': { enabled: false } },
    },
    tools: {
      profile: 'minimal',
      allow: [],
      deny: ['sessions_spawn', 'session_status'],
      exec: { mode: 'deny' },
      web: { search: { enabled: false }, fetch: { enabled: false } },
      media: { models: [], audio: { enabled: false } },
    },
    cron: { enabled: false },
    update: { checkOnStart: false, auto: { enabled: false } },
    telemetry: { enabled: false },
  };
  const result = verifyOpenClawFixedModelProfile(profile, {
    egressProxyBaseUrl: proxyBaseUrl, providerId, providerApi,
  });
  if (!result.valid) throw new Error('performance_profile_invalid:' + result.violations.join(','));
  return profile;
}

function main() {
  const proxyBaseUrl = argument('--egress-proxy-base-url');
  const pluginPath = argument('--plugin-path');
  const workspacePath = argument('--workspace-path');
  const outputPath = argument('--output');
  if (!proxyBaseUrl || !pluginPath || !workspacePath || !outputPath || !isAbsolute(pluginPath)
    || !isAbsolute(workspacePath) || !isAbsolute(outputPath)) {
    process.stderr.write('usage: node scripts/performance/build-openclaw-fixed-model-profile.mjs --egress-proxy-base-url http://127.0.0.1:PORT/v1/ --plugin-path /absolute/plugins/amadeus --workspace-path /absolute/private/workspace --output /absolute/private/openclaw.json\n');
    process.exitCode = 2;
    return;
  }
  try {
    const outputDirectory = requirePrivateDirectory(dirname(outputPath), 'performance_profile_output');
    const destination = resolve(outputDirectory, outputPath.slice(dirname(outputPath).length + 1));
    const profile = createOpenClawFixedModelProfile({
      egressProxyBaseUrl: proxyBaseUrl,
      pluginPath,
      workspacePath,
    });
    const fd = openSync(destination, 'wx', 0o600);
    try { writeSync(fd, JSON.stringify(profile, null, 2) + '\n'); } finally { closeSync(fd); }
    process.stdout.write(JSON.stringify({ status: 'profile_created', path: destination,
      valid: verifyOpenClawFixedModelProfile(profile, { egressProxyBaseUrl: proxyBaseUrl }).valid }) + '\n');
  } catch (error) {
    const code = error instanceof Error && /^performance_[a-z0-9_:-]{1,96}$/u.test(error.message)
      ? error.message : 'performance_profile_creation_failed';
    process.stderr.write(code + '\n');
    process.exitCode = 1;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
