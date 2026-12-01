#!/usr/bin/env node
import { createHash, randomUUID } from 'node:crypto';
import { closeSync, fstatSync, mkdirSync, openSync, readFileSync, writeFileSync, writeSync, lstatSync, realpathSync } from 'node:fs';
import { cpus, totalmem } from 'node:os';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import { runBenchmarkSuite } from '../../packages/performance/dist/src/index.js';
import { verifyModelEgressPolicy } from './assert-model-egress-policy.mjs';

function argument(name) {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

const repositoryRoot = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const require = createRequire(import.meta.url);
const http = require('node:http');
const http2 = require('node:http2');
const https = require('node:https');
const net = require('node:net');
const dgram = require('node:dgram');
const childProcess = require('node:child_process');
const workerThreads = require('node:worker_threads');
const suitePath = argument('--suite');
const outputPath = argument('--out-dir');
const profile = argument('--profile');
if (!suitePath || !outputPath || !isAbsolute(suitePath) || !isAbsolute(outputPath)
  || !['engineering', 'fixed-model'].includes(profile)) {
  process.stderr.write('usage: node scripts/performance/run-benchmark.mjs --profile engineering|fixed-model --suite /absolute/scenario.mjs --out-dir /absolute/private/output\n');
  process.exit(2);
}

let gitSha;
let sourceState;
let pnpmVersionString;
if (profile === 'fixed-model') {
  gitSha = process.env.AMADEUS_PERFORMANCE_GIT_SHA;
  sourceState = process.env.AMADEUS_PERFORMANCE_SOURCE_STATE;
  pnpmVersionString = process.env.AMADEUS_PERFORMANCE_PNPM_VERSION;
  if (!/^[a-f0-9]{40}$/u.test(gitSha ?? '') || !['clean', 'dirty'].includes(sourceState ?? '')
    || !/^\d+\.\d+\.\d+$/u.test(pnpmVersionString ?? '')) {
    process.stderr.write('performance_runner_metadata_unavailable\n');
    process.exit(2);
  }
} else {
  const git = childProcess.spawnSync('git', ['-C', repositoryRoot, 'rev-parse', 'HEAD'], { encoding: 'utf8' });
  if (git.status !== 0) {
    process.stderr.write('performance_git_sha_unavailable\n');
    process.exit(2);
  }
  gitSha = git.stdout.trim();
  const gitStatus = childProcess.spawnSync('git', ['-C', repositoryRoot, 'status', '--porcelain'], { encoding: 'utf8' });
  sourceState = gitStatus.stdout.trim() ? 'dirty' : 'clean';
  const pnpmVersion = childProcess.spawnSync('pnpm', ['--version'], { encoding: 'utf8' });
  pnpmVersionString = pnpmVersion.status === 0 ? pnpmVersion.stdout.trim() : '';
}

function installEngineeringIsolation() {
  const denyNetwork = () => { throw new Error('performance_engineering_network_disabled'); };
  const denyProcess = () => { throw new Error('performance_engineering_subprocess_disabled'); };
  globalThis.fetch = async () => { throw new Error('performance_engineering_network_disabled'); };
  globalThis.WebSocket = class { constructor() { denyNetwork(); } };
  http.request = denyNetwork;
  http.get = denyNetwork;
  https.request = denyNetwork;
  https.get = denyNetwork;
  http2.connect = denyNetwork;
  net.connect = denyNetwork;
  net.createConnection = denyNetwork;
  net.Socket.prototype.connect = denyNetwork;
  dgram.createSocket = denyNetwork;
  for (const name of ['spawn', 'exec', 'execFile', 'fork', 'spawnSync', 'execSync', 'execFileSync']) {
    childProcess[name] = denyProcess;
  }
  workerThreads.Worker = class { constructor() { denyProcess(); } };
  syncBuiltinESMExports();
}

if (profile === 'engineering') installEngineeringIsolation();

function isInside(parent, child) {
  const path = relative(parent, child);
  return path === '' || (path !== '..' && !path.startsWith('..' + sep) && !isAbsolute(path));
}

function ensureDirectory(path) {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  const stat = lstatSync(path);
  if (!stat.isDirectory() || stat.isSymbolicLink()
    || (typeof process.getuid === 'function' && stat.uid !== process.getuid())) {
    throw new Error('performance_output_directory_invalid');
  }
}

function privateDirectory(path) {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  const stat = lstatSync(path);
  if (!stat.isDirectory() || stat.isSymbolicLink() || (stat.mode & 0o077) !== 0
    || (typeof process.getuid === 'function' && stat.uid !== process.getuid())) {
    throw new Error('performance_output_directory_permissions_invalid');
  }
}

function privateFile(path) {
  const fd = openSync(path, 'wx', 0o600);
  const stat = fstatSync(fd);
  if (!stat.isFile() || (stat.mode & 0o077) !== 0
    || (typeof process.getuid === 'function' && stat.uid !== process.getuid())) {
    closeSync(fd);
    throw new Error('performance_output_file_permissions_invalid');
  }
  return fd;
}

const environmentKeys = new Set([
  'platform', 'release', 'architecture', 'cpuModel', 'cpuCount', 'memoryBytes',
  'nodeVersion', 'pnpmVersion', 'containerImage', 'databaseSnapshot',
  'databaseVersion', 'networkProfile', 'concurrency', 'coldWarm',
  'cacheState', 'databaseEngine', 'serviceVersion', 'fixtureId',
]);

function safeEnvironment(input) {
  if (input === undefined) return {};
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('performance_environment_invalid');
  const safe = {};
  for (const [key, value] of Object.entries(input)) {
    if (!environmentKeys.has(key)) throw new Error('performance_environment_key_forbidden');
    if (typeof value === 'string') {
      if (value.length > 160 || /[\r\n\u0000-\u001f\u007f]/u.test(value)) throw new Error('performance_environment_value_invalid');
    } else if (typeof value === 'number') {
      if (!Number.isFinite(value) || value < 0) throw new Error('performance_environment_value_invalid');
    } else if (typeof value !== 'boolean') {
      throw new Error('performance_environment_value_invalid');
    }
    safe[key] = value;
  }
  return safe;
}

function safeFailureCategory(error) {
  const candidate = error && typeof error === 'object' ? error : {};
  const code = typeof candidate.code === 'string' ? candidate.code : '';
  if (/^performance_[a-z0-9_:-]{1,96}$/u.test(code)) return code;
  const name = typeof candidate.name === 'string' ? candidate.name : '';
  return ['TypeError', 'RangeError', 'SyntaxError', 'ReferenceError'].includes(name) ? name : 'performance_run_failed';
}

const actualSuitePath = resolve(suitePath);
let actualOutputPath = resolve(outputPath);
if (!isAbsolute(actualSuitePath) || isInside(repositoryRoot, actualOutputPath)) {
  process.stderr.write('performance_output_must_be_outside_repository\n');
  process.exit(2);
}

let runDirectory;
let samplesFd;
let tracesFd;
try {
  const suiteSource = readFileSync(actualSuitePath);
  ensureDirectory(actualOutputPath);
  actualOutputPath = realpathSync(actualOutputPath);
  if (isInside(repositoryRoot, actualOutputPath)) throw new Error('performance_output_must_be_outside_repository');
  const runDirectoryCandidate = join(actualOutputPath, 'run-' + new Date().toISOString().replaceAll(':', '-') + '-' + randomUUID());
  mkdirSync(runDirectoryCandidate, { mode: 0o700 });
  runDirectory = resolve(runDirectoryCandidate);
  privateDirectory(runDirectory);

  const suiteModule = await import(pathToFileURL(actualSuitePath).href);
  const suite = suiteModule.default ?? suiteModule.suite;
  if (!suite || !Array.isArray(suite.scenarios)) throw new Error('performance_suite_invalid');
  if ((suite.profile ?? 'engineering') !== profile) throw new Error('performance_profile_mismatch');
  if (suite.sourceFiles !== undefined && !Array.isArray(suite.sourceFiles)) throw new Error('performance_source_files_invalid');
  let startModelAudit;
  let fixedModelNetworkProfile;
  if (profile === 'fixed-model') {
    const proxyBaseUrl = process.env.AMADEUS_PERFORMANCE_EGRESS_PROXY_BASE_URL;
    const proxyToken = process.env.AMADEUS_PERFORMANCE_EGRESS_PROXY_TOKEN;
    let proxyUrl;
    try { proxyUrl = new URL(proxyBaseUrl); } catch { throw new Error('performance_egress_proxy_unavailable'); }
    if (proxyUrl.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]'].includes(proxyUrl.hostname)
      || !proxyUrl.port || !proxyToken) {
      throw new Error('performance_egress_proxy_unavailable');
    }
    const policy = await verifyModelEgressPolicy(Number(proxyUrl.port));
    fixedModelNetworkProfile = 'darwin-seatbelt-proxy-only';
    startModelAudit = async () => {
      const headers = { authorization: `Bearer ${proxyToken}` };
      const ready = await fetch(new URL('/__audit/ready', proxyUrl), { headers });
      if (!ready.ok) throw new Error('performance_egress_proxy_unavailable');
      const readyBody = await ready.json();
      if (readyBody?.ready !== true || readyBody?.modelId !== 'gpt-6.1-terra'
        || readyBody?.reasoningLevel !== 'low') throw new Error('performance_egress_proxy_contract_invalid');
      return {
        coverage: 'complete-process-egress',
        stopAndCollectEvidence: async () => {
          const response = await fetch(new URL('/__audit/evidence', proxyUrl), { headers });
          if (!response.ok) throw new Error('performance_egress_evidence_unavailable');
          const evidenceBody = await response.json();
          if (!Array.isArray(evidenceBody?.evidence)) throw new Error('performance_egress_evidence_invalid');
          return evidenceBody.evidence;
        },
      };
    };
  }
  samplesFd = privateFile(join(runDirectory, 'samples.jsonl'));
  tracesFd = privateFile(join(runDirectory, 'traces.jsonl'));
  const traceEvents = [];
  const cpu = cpus()[0];
  const environment = {
    platform: process.platform,
    release: process.release.name + '-' + process.version,
    architecture: process.arch,
    cpuModel: (cpu?.model ?? 'unknown').slice(0, 120),
    cpuCount: cpus().length,
    memoryBytes: totalmem(),
    ...(pnpmVersionString ? { pnpmVersion: pnpmVersionString.slice(0, 40) } : {}),
    ...safeEnvironment(suite.environment),
    ...(fixedModelNetworkProfile ? { networkProfile: fixedModelNetworkProfile } : {}),
  };
  const fingerprintFiles = [
    'scripts/performance/assert-network-denied.mjs',
    'scripts/performance/assert-model-egress-policy.mjs',
    'scripts/performance/run-engineering-benchmark-sandboxed.sh',
    'scripts/performance/run-fixed-model-benchmark.mjs',
    'scripts/performance/run-fixed-model-benchmark-sandboxed.sh',
    'scripts/performance/build-openclaw-fixed-model-profile.mjs',
    'scripts/performance/verify-openclaw-fixed-model-profile.mjs',
    'scripts/performance/run-benchmark.mjs',
    'packages/performance/src/benchmark.ts',
    'packages/performance/src/trace.ts',
    'packages/performance/src/model-lock.ts',
    'packages/performance/src/model-egress-proxy.ts',
    'packages/performance/src/index.ts',
    'packages/performance/dist/src/benchmark.js',
    'packages/performance/dist/src/trace.js',
    'packages/performance/dist/src/model-lock.js',
    'packages/performance/dist/src/model-egress-proxy.js',
    'packages/performance/dist/src/index.js',
    'plugins/amadeus/package.json',
    'plugins/amadeus/openclaw.plugin.json',
    'plugins/amadeus/src/index.ts',
    'plugins/amadeus/src/media.ts',
    'plugins/amadeus/src/performance-observability.ts',
    'plugins/amadeus/dist/index.js',
    'plugins/amadeus/dist/src/media.js',
    ...(suite.sourceFiles ?? []),
  ];
  const sourceFingerprints = fingerprintFiles.map(path => {
    if (typeof path !== 'string' || isAbsolute(path) || path.split(/[\\/]/u).includes('..')) {
      throw new Error('performance_source_file_path_invalid');
    }
    const actual = resolve(repositoryRoot, path);
    const stat = lstatSync(actual);
    if (!isInside(repositoryRoot, actual) || !stat.isFile() || stat.isSymbolicLink()) {
      throw new Error('performance_source_file_invalid');
    }
    return { path, sha256: createHash('sha256').update(readFileSync(actual)).digest('hex') };
  });
  const configMaterial = JSON.stringify({
    suiteSha256: createHash('sha256').update(suiteSource).digest('hex'),
    sourceFingerprints,
    warmupIterations: suite.warmupIterations ?? 5,
    measurementIterations: suite.measurementIterations ?? 20,
    profile: suite.profile ?? 'engineering',
  });
  const configFingerprint = createHash('sha256').update(configMaterial).digest('hex');
  const environmentFingerprint = createHash('sha256').update(JSON.stringify(environment)).digest('hex');

  const summary = await runBenchmarkSuite({
    profile,
    scenarios: suite.scenarios,
    warmupIterations: suite.warmupIterations ?? 5,
    measurementIterations: suite.measurementIterations ?? 20,
    metadata: {
      gitSha,
      sourceState,
      configFingerprint,
      environmentFingerprint,
      environment,
    },
    writeSample: sample => writeSync(samplesFd, JSON.stringify(sample) + '\n'),
    traceSink: event => traceEvents.push(event),
    ...(startModelAudit ? { startModelAudit } : {}),
  });
  for (const event of traceEvents) writeSync(tracesFd, JSON.stringify(event) + '\n');
  writeFileSync(join(runDirectory, 'summary.json'), JSON.stringify(summary, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
  process.stdout.write(JSON.stringify({ status: 'completed', runDirectory, runId: summary.runId,
    profile: summary.profile, scenarios: Object.keys(summary.scenarios) }) + '\n');
} catch (error) {
  if (process.env.AMADEUS_PERFORMANCE_DEBUG === '1' && error instanceof Error) {
    process.stderr.write(error.stack + '\n');
  }
  if (runDirectory) {
    const errorCategory = safeFailureCategory(error);
    try {
      writeFileSync(join(runDirectory, 'run-error.json'), JSON.stringify({
        schema: 'amadeus-performance-error/v1', errorCategory,
      }) + '\n', { mode: 0o600, flag: 'wx' });
    } catch { /* Preserve the original runner failure. */ }
  }
  process.stderr.write(safeFailureCategory(error) + '\n');
  process.exitCode = 1;
} finally {
  if (tracesFd !== undefined) closeSync(tracesFd);
  if (samplesFd !== undefined) closeSync(samplesFd);
}
