#!/usr/bin/env node
import { randomBytes, randomUUID, createHash } from 'node:crypto';
import { closeSync, lstatSync, mkdirSync, openSync, realpathSync, writeFileSync, writeSync } from 'node:fs';
import { spawn, spawnSync } from 'node:child_process';
import { isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startModelEgressProxy, verifyModelLockEvidence } from '../../packages/performance/dist/src/index.js';
import { createOpenClawFixedModelProfile } from './build-openclaw-fixed-model-profile.mjs';

function argument(name) {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

const repositoryRoot = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const upstreamBaseUrl = argument('--upstream-base-url');
const suitePath = argument('--suite');
const outputPath = argument('--out-dir');
const allowInsecureLoopbackTestUpstream = process.argv.includes('--allow-insecure-loopback-test-upstream');
const useNineRouter = process.argv.includes('--use-nine-router');
const warmupIterations = Number(argument('--warmup-iterations') ?? '0');
const measurementIterations = Number(argument('--measurement-iterations') ?? '1');
const modelRequestsPerIteration = Number(argument('--model-requests-per-iteration') ?? '1');
const providerId = 'openai';
const providerApi = useNineRouter ? 'openai-completions' : 'openai-responses';
const modelRef = `${providerId}/gpt-6.1-terra`;

function reexecWithProxySupport() {
  if (process.execArgv.includes('--use-env-proxy') || process.env.AMADEUS_PERFORMANCE_PROXY_REEXEC === '1') return false;
  const result = spawnSync(process.execPath, [
    '--use-env-proxy', fileURLToPath(import.meta.url), ...process.argv.slice(2),
  ], {
    cwd: process.cwd(),
    env: { ...process.env, AMADEUS_PERFORMANCE_PROXY_REEXEC: '1' },
    stdio: 'inherit',
  });
  process.exit(result.status ?? 2);
}

function privateOutputDirectory(path) {
  if (!isAbsolute(path)) throw new Error('performance_output_path_must_be_absolute');
  mkdirSync(path, { recursive: true, mode: 0o700 });
  const stat = lstatSync(path);
  if (!stat.isDirectory() || stat.isSymbolicLink()
    || (stat.mode & 0o077) !== 0
    || (typeof process.getuid === 'function' && stat.uid !== process.getuid())) {
    throw new Error('performance_output_directory_permissions_invalid');
  }
  return realpathSync(path);
}

function privateWriteJson(path, value) {
  const fd = openSync(path, 'wx', 0o600);
  try { writeSync(fd, JSON.stringify(value, null, 2) + '\n'); } finally { closeSync(fd); }
}

function childEnvironment(proxy, temporaryHome, metadata, openClawProfile) {
  const env = {
    PATH: process.env.PATH ?? '/usr/bin:/bin',
    HOME: temporaryHome,
    TMPDIR: process.env.TMPDIR ?? '/tmp',
    LANG: process.env.LANG ?? 'en_US.UTF-8',
    OPENAI_API_KEY: proxy.clientToken,
    AMADEUS_PERFORMANCE_EGRESS_PROXY_BASE_URL: proxy.baseUrl,
    AMADEUS_PERFORMANCE_EGRESS_PROXY_TOKEN: proxy.clientToken,
    AMADEUS_PERFORMANCE_GIT_SHA: metadata.gitSha,
    AMADEUS_PERFORMANCE_SOURCE_STATE: metadata.sourceState,
    AMADEUS_PERFORMANCE_PNPM_VERSION: metadata.pnpmVersion,
    AMADEUS_PERFORMANCE_OPENCLAW_CONFIG_PATH: openClawProfile.configPath,
    AMADEUS_PERFORMANCE_OPENCLAW_STATE_DIR: openClawProfile.stateDir,
    AMADEUS_PERFORMANCE_OPENCLAW_WORKSPACE: openClawProfile.workspacePath,
    AMADEUS_PERFORMANCE_OPENCLAW_CLI: openClawProfile.cliPath,
    AMADEUS_PERFORMANCE_OPENCLAW_MODEL_REF: modelRef,
    AMADEUS_PERFORMANCE_WARMUP_ITERATIONS: String(warmupIterations),
    AMADEUS_PERFORMANCE_MEASUREMENT_ITERATIONS: String(measurementIterations),
    AMADEUS_PERFORMANCE_MODEL_REQUESTS_PER_ITERATION: String(modelRequestsPerIteration),
    AMADEUS_PERFORMANCE_TRACE_MODE: 'full',
    AMADEUS_PERFORMANCE_TRACE_PATH: openClawProfile.tracePath,
  };
  return env;
}

async function runChild(command, args, cwd, env) {
  const child = spawn(command, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
  const stdout = [];
  const stderr = [];
  let outputBytes = 0;
  let oversized = false;
  for (const [stream, sink] of [[child.stdout, stdout], [child.stderr, stderr]]) {
    stream.setEncoding('utf8');
    stream.on('data', chunk => {
      outputBytes += Buffer.byteLength(chunk);
      if (outputBytes <= 1024 * 1024) sink.push(chunk);
      else if (!oversized) {
        oversized = true;
        child.kill('SIGTERM');
      }
    });
  }
  const status = await new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code, signal) => resolve({ code, signal }));
  });
  return { ...status, stdout: stdout.join(''), stderr: stderr.join(''), oversized };
}

function lastJsonLine(stdout) {
  for (const line of stdout.split(/\r?\n/u).reverse()) {
    if (!line.startsWith('{')) continue;
    try { return JSON.parse(line); } catch { /* Ignore sandbox preflight status lines. */ }
  }
  return undefined;
}

if (!upstreamBaseUrl || !suitePath || !outputPath || !isAbsolute(suitePath) || !isAbsolute(outputPath)) {
  process.stderr.write('usage: AMADEUS_PERFORMANCE_UPSTREAM_API_KEY=... node scripts/performance/run-fixed-model-benchmark.mjs --upstream-base-url https://api.openai.com/v1/ --suite /absolute/scenario.mjs --out-dir /absolute/private/output [--warmup-iterations N] [--measurement-iterations N] [--model-requests-per-iteration N] [--use-nine-router | --allow-insecure-loopback-test-upstream]\n');
  process.exit(2);
}
if (!Number.isSafeInteger(warmupIterations) || warmupIterations < 0 || warmupIterations > 20
  || !Number.isSafeInteger(measurementIterations) || measurementIterations < 1 || measurementIterations > 100
  || !Number.isSafeInteger(modelRequestsPerIteration) || modelRequestsPerIteration < 1 || modelRequestsPerIteration > 100) {
  process.stderr.write('performance_benchmark_iterations_invalid\n');
  process.exit(2);
}

reexecWithProxySupport();

const upstreamApiKey = process.env.AMADEUS_PERFORMANCE_UPSTREAM_API_KEY;
if (!upstreamApiKey) {
  process.stderr.write('performance_egress_upstream_credential_missing\n');
  process.exit(2);
}

let parsedUpstreamUrl;
try { parsedUpstreamUrl = new URL(upstreamBaseUrl); } catch {
  process.stderr.write('performance_egress_upstream_url_invalid\n');
  process.exit(2);
}
const upstreamHost = parsedUpstreamUrl.hostname;
const loopbackUpstream = ['127.0.0.1', 'localhost', '[::1]'].includes(upstreamHost);
const allowedNineRouterUrl = useNineRouter && parsedUpstreamUrl.protocol === 'http:'
  && upstreamHost === '127.0.0.1' && parsedUpstreamUrl.port === '20128'
  && ['/v1', '/v1/'].includes(parsedUpstreamUrl.pathname)
  && !parsedUpstreamUrl.username && !parsedUpstreamUrl.password
  && !parsedUpstreamUrl.search && !parsedUpstreamUrl.hash;
function bypassesConfiguredProxy(hostname) {
  const rules = (process.env.NO_PROXY ?? process.env.no_proxy ?? '').split(',').map(value => value.trim().toLowerCase()).filter(Boolean);
  const host = hostname.toLowerCase();
  return rules.some(rule => {
    if (rule === '*') return true;
    const normalized = rule.replace(/^\./u, '').split(':')[0];
    return normalized && (host === normalized || host.endsWith('.' + normalized));
  });
}
if (useNineRouter && allowInsecureLoopbackTestUpstream) {
  process.stderr.write('performance_egress_upstream_route_ambiguous\n');
  process.exit(2);
}
if (useNineRouter && !allowedNineRouterUrl) {
  process.stderr.write('performance_egress_nine_router_endpoint_not_fixed\n');
  process.exit(2);
}
if (allowInsecureLoopbackTestUpstream
  && (!loopbackUpstream || parsedUpstreamUrl.protocol !== 'http:')) {
  process.stderr.write('performance_synthetic_upstream_must_be_http_loopback\n');
  process.exit(2);
}
if (!allowInsecureLoopbackTestUpstream && !useNineRouter && (parsedUpstreamUrl.protocol !== 'https:'
  || upstreamHost !== 'api.openai.com' || (parsedUpstreamUrl.port !== '' && parsedUpstreamUrl.port !== '443')
  || parsedUpstreamUrl.username || parsedUpstreamUrl.password || parsedUpstreamUrl.search || parsedUpstreamUrl.hash
  || !['/v1', '/v1/'].includes(parsedUpstreamUrl.pathname))) {
  process.stderr.write('performance_egress_provider_not_fixed\n');
  process.exit(2);
}
const proxyConfigured = Boolean(process.env.HTTPS_PROXY || process.env.https_proxy
  || process.env.ALL_PROXY || process.env.all_proxy);
if (!loopbackUpstream && !proxyConfigured) {
  process.stderr.write('performance_egress_network_proxy_required\n');
  process.exit(2);
}
if (!loopbackUpstream && bypassesConfiguredProxy(upstreamHost)) {
  process.stderr.write('performance_egress_upstream_bypasses_proxy\n');
  process.exit(2);
}

let outputDirectory;
let proxy;
let manifestPath;
let temporaryHome;
let runResult;
let evidence = [];
let modelLock = { valid: false, requestCount: 0, responseCount: 0, auxiliaryCallCount: 0,
  violations: ['model_audit_not_completed'] };
let summaryResult;
let openClawTraceStatus = 'not_applicable';
const auditFileName = 'model-audit-' + randomUUID() + '.jsonl';

function percentile(sorted, fraction) {
  if (!sorted.length) return null;
  return sorted[Math.max(0, Math.ceil(sorted.length * fraction) - 1)];
}

function summarizeUpstreamDurations(events) {
  const requests = events.filter(event => event.event === 'model_request');
  const responses = new Map(events.filter(event => event.event === 'model_response')
    .map(event => [event.requestId, event]));
  const warmupRequestCount = warmupIterations * modelRequestsPerIteration;
  const measuredRequestCount = measurementIterations * modelRequestsPerIteration;
  const warmupRequests = requests.slice(0, warmupRequestCount);
  const measuredRequests = requests.slice(warmupRequestCount, warmupRequestCount + measuredRequestCount);
  const measured = measuredRequests.map(request => responses.get(request.requestId)?.upstreamDurationMs)
    .filter(value => typeof value === 'number' && Number.isFinite(value) && value >= 0)
    .sort((left, right) => left - right);
  const warmupResponseCount = warmupRequests.filter(request => responses.has(request.requestId)).length;
  const missingCount = Math.max(0, measuredRequestCount - measured.length);
  return {
    sampleCount: measured.length,
    expectedSampleCount: measuredRequestCount,
    missingCount,
    warmupResponseCountExcluded: warmupResponseCount,
    warmupErrorCount: Math.max(0, warmupRequestCount - warmupResponseCount),
    minMs: measured.length ? measured[0] : null,
    p50Ms: percentile(measured, 0.5),
    p95Ms: percentile(measured, 0.95),
    p99Ms: percentile(measured, 0.99),
    maxMs: measured.length ? measured.at(-1) : null,
    errorRate: measuredRequestCount ? missingCount / measuredRequestCount : 1,
  };
}

function summarizeAgentExecDecomposition(summary, events) {
  const scenario = summary?.scenarios?.['openclaw.fixed_profile_agent_exec'];
  if (!scenario || modelRequestsPerIteration !== 1) return undefined;
  const measurements = (scenario.samples ?? []).filter(sample => sample.sampleType === 'measurement');
  const requests = events.filter(event => event.event === 'model_request');
  const responses = new Map(events.filter(event => event.event === 'model_response')
    .map(event => [event.requestId, event]));
  const measurementRequests = requests.slice(warmupIterations, warmupIterations + measurementIterations);
  const responseDurations = measurementRequests.map(request => responses.get(request.requestId)?.upstreamDurationMs);
  const paired = measurements.length === measurementIterations && measurementRequests.length === measurementIterations
    && responseDurations.length === measurements.length
    && responseDurations.every(value => typeof value === 'number' && Number.isFinite(value) && value >= 0)
    ? measurements.map((sample, index) => ({
      totalMs: sample.durationMs,
      upstreamMs: responseDurations[index],
      outsideUpstreamMs: sample.durationMs - responseDurations[index],
    })) : [];
  const distribution = key => {
    const values = paired.map(sample => sample[key]).sort((left, right) => left - right);
    return {
      sampleCount: values.length,
      minMs: values.length ? values[0] : null,
      p50Ms: percentile(values, 0.5),
      p95Ms: percentile(values, 0.95),
      p99Ms: percentile(values, 0.99),
      maxMs: values.length ? values.at(-1) : null,
    };
  };
  const noNegativeResidual = paired.every(sample => sample.outsideUpstreamMs >= 0);
  return {
    distributionValid: paired.length === measurementIterations && noNegativeResidual,
    sampleCount: paired.length,
    modelRequestsPerSample: 1,
    agentExecElapsed: distribution('totalMs'),
    upstreamModelRoundTrip: distribution('upstreamMs'),
    outsideUpstreamElapsed: distribution('outsideUpstreamMs'),
    definition: 'paired agent exec duration minus its single broker upstream response duration; includes CLI startup and response processing and is not Gateway ingress-to-delivery latency',
  };
}

try {
  outputDirectory = privateOutputDirectory(outputPath);
  manifestPath = join(outputDirectory, 'model-audit-manifest-' + randomUUID() + '.json');
  temporaryHome = join(outputDirectory, '.fixed-model-home-' + randomUUID());
  mkdirSync(temporaryHome, { mode: 0o700 });
  const openClawStateDir = join(temporaryHome, 'openclaw-state');
  const openClawWorkspace = join(temporaryHome, 'openclaw-workspace');
  mkdirSync(openClawStateDir, { mode: 0o700 });
  mkdirSync(openClawWorkspace, { mode: 0o700 });
  const openClawConfigPath = join(temporaryHome, 'openclaw-fixed-model.json');
  const openClawTracePath = join(temporaryHome, 'openclaw-traces.jsonl');
  const amadeusPluginPath = join(repositoryRoot, 'plugins/amadeus');
  const openClawCliPath = join(repositoryRoot, 'plugins/amadeus/node_modules/.bin/openclaw');
  const auditPath = join(outputDirectory, auditFileName);
  proxy = await startModelEgressProxy({
    upstreamBaseUrl,
    upstreamApiKey,
    clientToken: randomBytes(32).toString('base64url'),
    auditPath,
    ...(allowInsecureLoopbackTestUpstream ? { allowInsecureLoopbackForTests: true } : {}),
    ...(useNineRouter ? { allowNineRouterUpstream: true } : {}),
  });
  const openClawConfig = createOpenClawFixedModelProfile({
    egressProxyBaseUrl: proxy.baseUrl,
    pluginPath: amadeusPluginPath,
    workspacePath: openClawWorkspace,
    providerId,
    providerApi,
  });
  const openClawConfigFd = openSync(openClawConfigPath, 'wx', 0o600);
  try { writeSync(openClawConfigFd, JSON.stringify(openClawConfig, null, 2) + '\n'); }
  finally { closeSync(openClawConfigFd); }
  const openClawProfile = {
    configPath: openClawConfigPath,
    stateDir: openClawStateDir,
    workspacePath: openClawWorkspace,
    cliPath: openClawCliPath,
    tracePath: openClawTracePath,
  };
  const gitSha = spawnSync('git', ['-C', repositoryRoot, 'rev-parse', 'HEAD'], { encoding: 'utf8' });
  const gitStatus = spawnSync('git', ['-C', repositoryRoot, 'status', '--porcelain'], { encoding: 'utf8' });
  const pnpmVersion = spawnSync('pnpm', ['--version'], { encoding: 'utf8' });
  if (gitSha.status !== 0 || pnpmVersion.status !== 0) throw new Error('performance_runner_metadata_unavailable');
  const metadata = {
    gitSha: gitSha.stdout.trim(),
    sourceState: gitStatus.stdout.trim() ? 'dirty' : 'clean',
    pnpmVersion: pnpmVersion.stdout.trim(),
  };
  const proxyPort = Number(new URL(proxy.baseUrl).port);
  const launcher = join(repositoryRoot, 'scripts/performance/run-fixed-model-benchmark-sandboxed.sh');
  const runner = join(repositoryRoot, 'scripts/performance/run-benchmark.mjs');
  runResult = await runChild('bash', [launcher, '--proxy-port', String(proxyPort), '--', process.execPath,
    runner, '--profile', 'fixed-model', '--suite', suitePath, '--out-dir', outputDirectory],
  repositoryRoot, childEnvironment(proxy, temporaryHome, metadata, openClawProfile));
  evidence = [...await proxy.stopAndCollectEvidence()];
  modelLock = verifyModelLockEvidence(evidence);
  summaryResult = lastJsonLine(runResult.stdout);

  let summary;
  if (summaryResult?.status === 'completed' && typeof summaryResult.runDirectory === 'string') {
    try {
      summary = JSON.parse(await (await import('node:fs/promises')).readFile(join(summaryResult.runDirectory, 'summary.json'), 'utf8'));
    } catch { /* The manifest records the missing summary as a failed audit. */ }
  }
  const openClawScenario = Boolean(summary?.scenarios
    && Object.hasOwn(summary.scenarios, 'openclaw.fixed_profile_agent_exec'));
  if (openClawScenario) openClawTraceStatus = 'unavailable';
  const openClawTraceStat = lstatSync(openClawTracePath, { throwIfNoEntry: false });
  if (summary && openClawTraceStat) {
    if (!openClawTraceStat.isFile() || openClawTraceStat.isSymbolicLink()
      || (openClawTraceStat.mode & 0o077) !== 0
      || (typeof process.getuid === 'function' && openClawTraceStat.uid !== process.getuid())) {
      throw new Error('performance_openclaw_trace_permissions_invalid');
    }
    const traceContent = await (await import('node:fs/promises')).readFile(openClawTracePath);
    const traceLines = traceContent.toString('utf8').split(/\r?\n/u).filter(Boolean);
    if (traceLines.length === 0) {
      if (openClawScenario) openClawTraceStatus = 'empty';
    } else {
      const traceEvents = traceLines.map(line => JSON.parse(line));
      if (traceEvents.some(event => !event || event.schema !== 'amadeus-performance-span/v1'
        || typeof event.traceId !== 'string' || !/^[a-f0-9]{32}$/u.test(event.traceId))) {
        throw new Error('performance_openclaw_trace_invalid');
      }
      const traceDestination = join(summaryResult.runDirectory, 'openclaw-traces.jsonl');
      writeFileSync(traceDestination, traceContent, { mode: 0o600, flag: 'wx' });
      summary.openClawTraceArtifact = 'openclaw-traces.jsonl';
      if (openClawScenario) openClawTraceStatus = 'captured';
    }
  }
  if (summary && openClawScenario) {
    summary.openClawTraceStatus = openClawTraceStatus;
    writeFileSync(join(summaryResult.runDirectory, 'summary.json'), JSON.stringify(summary, null, 2) + '\n', { mode: 0o600, flag: 'w' });
  }
  const childSummaryValid = summary?.profile === 'fixed-model' && summary?.modelLock?.valid === true
    && summary.modelLock.requestCount === modelLock.requestCount
    && summary.modelLock.responseCount === modelLock.responseCount
    && summary.expectedModelRequestCount === modelLock.requestCount;
  const upstreamTiming = summarizeUpstreamDurations(evidence);
  upstreamTiming.distributionValid = modelLock.valid && childSummaryValid
    && upstreamTiming.sampleCount === upstreamTiming.expectedSampleCount
    && upstreamTiming.missingCount === 0 && upstreamTiming.warmupErrorCount === 0
    && modelLock.requestCount === (warmupIterations + measurementIterations) * modelRequestsPerIteration;
  const agentExecDecomposition = summarizeAgentExecDecomposition(summary, evidence);
  if (agentExecDecomposition) {
    agentExecDecomposition.distributionValid = agentExecDecomposition.distributionValid
      && modelLock.valid && childSummaryValid && upstreamTiming.distributionValid;
  }
  const completed = runResult.code === 0 && !runResult.oversized && modelLock.valid && childSummaryValid;
  const status = completed ? (allowInsecureLoopbackTestUpstream ? 'synthetic_only' : 'completed') : 'failed';
  const auditArtifact = await (await import('node:fs/promises')).readFile(auditPath);
  const manifest = {
    schema: 'amadeus-model-egress-audit-manifest/v1',
    status,
    ...(summary?.runId ? { runId: summary.runId } : {}),
    profile: 'fixed-model',
    warmupIterations,
    measurementIterations,
    modelRequestsPerIteration,
    syntheticOnly: allowInsecureLoopbackTestUpstream,
    scenario: summaryResult?.scenarios ?? [],
    networkProfile: 'darwin-seatbelt-proxy-only',
    allowedUpstreamHost: upstreamHost,
    upstreamRoute: useNineRouter ? 'nine-router' : 'openai',
    ...(useNineRouter ? { upstreamModelAlias: 'cx/gpt-6.1-terra' } : {}),
    auditArtifact: auditFileName,
    auditArtifactSha256: createHash('sha256').update(auditArtifact).digest('hex'),
    modelLock,
    upstreamTiming,
    ...(agentExecDecomposition ? { agentExecDecomposition } : {}),
    openClawTraceStatus,
    childSummaryValid,
    sandboxExitCode: runResult.code,
  };
  privateWriteJson(manifestPath, manifest);
  if (status === 'failed') {
    process.stderr.write(JSON.stringify({ status, violations: modelLock.violations,
      childSummaryValid, manifestPath }) + '\n');
    process.exitCode = 1;
  } else {
    process.stdout.write(JSON.stringify({ status, syntheticOnly: allowInsecureLoopbackTestUpstream,
      runDirectory: summaryResult.runDirectory,
      manifestPath, modelLock, upstreamTiming,
      ...(agentExecDecomposition ? { agentExecDecomposition } : {}) }) + '\n');
  }
} catch (error) {
  if (proxy) {
    try {
      evidence = [...await proxy.stopAndCollectEvidence()];
      modelLock = verifyModelLockEvidence(evidence);
    } catch { /* Preserve only a generic failure category. */ }
  }
  if (outputDirectory && manifestPath) {
    try {
      privateWriteJson(manifestPath, {
        schema: 'amadeus-model-egress-audit-manifest/v1',
        status: 'failed',
        profile: 'fixed-model',
        auditArtifact: auditFileName,
        modelLock,
        errorCategory: error instanceof Error && /^performance_[a-z0-9_:-]{1,96}$/u.test(error.message)
          ? error.message : 'performance_fixed_model_runner_failed',
      });
    } catch { /* Keep stdout/stderr free of sensitive exception text. */ }
  }
  process.stderr.write(JSON.stringify({
    errorCategory: error instanceof Error && /^performance_[a-z0-9_:-]{1,96}$/u.test(error.message)
      ? error.message : 'performance_fixed_model_runner_failed',
    ...(manifestPath ? { manifestPath } : {}),
    violations: modelLock.violations,
  }) + '\n');
  process.exitCode = 1;
} finally {
  if (proxy) {
    try { await proxy.stopAndCollectEvidence(); } catch { process.exitCode = 1; }
  }
  if (temporaryHome) {
    try { await (await import('node:fs/promises')).rm(temporaryHome, { recursive: true, force: true }); } catch { /* Preserve primary result. */ }
  }
}
