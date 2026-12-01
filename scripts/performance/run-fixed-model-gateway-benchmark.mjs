import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { closeSync, mkdirSync, openSync, writeSync, readFileSync, existsSync, lstatSync } from 'node:fs';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { createServer as createHttpServer } from 'node:http';
import { createServer, connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startModelEgressProxy, verifyModelLockEvidence } from '../../packages/performance/dist/src/index.js';
import { createOpenClawFixedModelProfile } from './build-openclaw-fixed-model-profile.mjs';
import { startOtlpTraceReceiver } from './otlp-trace-receiver.mjs';

const repo = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const apiKey = process.env.AMADEUS_PERFORMANCE_UPSTREAM_API_KEY;
if (!apiKey) throw new Error('performance_egress_upstream_credential_missing');
function argument(name) {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : undefined;
}
const scenarioName = argument('--scenario') ?? 'gateway-agent';
const mediaScanFixtureMode = scenarioName === 'media-scan-fixture';
const officialOtelMode = process.argv.includes('--otel');
if (!['gateway-agent', 'media-scan-fixture'].includes(scenarioName)) {
  throw new Error('performance_scenario_invalid');
}
function sampleCount(name, fallback) {
  const raw = argument(name);
  const value = raw === undefined ? fallback : Number(raw);
  if (!Number.isInteger(value) || value < 0 || value > 100) throw new Error('performance_sample_count_invalid');
  return value;
}
const warmupIterations = sampleCount('--warmups', 5);
const measurementIterations = sampleCount('--measurements', 20);
if (measurementIterations < 1) throw new Error('performance_measurement_count_invalid');
const totalIterations = warmupIterations + measurementIterations;
const requestsPerAgent = mediaScanFixtureMode ? 2 : 1;
const expectedModelRequestCount = totalIterations * requestsPerAgent;
const nonce = randomUUID();
const root = join(tmpdir(), 'amadeus-p0-gateway-' + nonce);
mkdirSync(root, { mode: 0o700 });
const rootStat = lstatSync(root);
if (!rootStat.isDirectory() || rootStat.isSymbolicLink() || (rootStat.mode & 0o077) !== 0
  || (typeof process.getuid === 'function' && rootStat.uid !== process.getuid())) {
  throw new Error('performance_output_directory_permissions_invalid');
}
const stateDir = join(root, 'state');
const workspace = join(root, 'workspace');
mkdirSync(stateDir, { mode: 0o700 });
mkdirSync(workspace, { mode: 0o700 });
const configPath = join(root, 'openclaw.json');
const tracePath = join(root, 'trace.jsonl');
const otelTracePath = join(root, 'otel-spans.jsonl');
const gatewayLogPath = join(root, 'gateway-log.txt');
const auditPath = join(root, 'broker-audit.jsonl');
const pluginAuditPath = join(root, 'plugin-audit.jsonl');
const diagnosticPath = join(root, 'runner-diagnostic.log');
const cliPath = join(repo, 'plugins/amadeus/node_modules/openclaw/dist/index.js');
const openClawPackage = JSON.parse(readFileSync(join(repo, 'plugins/amadeus/node_modules/openclaw/package.json'), 'utf8'));
const officialOtelPackageSpec = `@openclaw/diagnostics-otel@${openClawPackage.version}`;
const token = randomBytes(32).toString('base64url');

async function freePort() {
  const server = createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = server.address().port;
  await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  return port;
}
async function startMediaScanFixtureServer(expectedRequestCount) {
  let scanRequestCount = 0;
  let unexpectedRequestCount = 0;
  const server = createHttpServer((request, response) => {
    if (request.method === 'POST' && request.url === '/scan') {
      scanRequestCount += 1;
      request.resume();
      response.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      response.end(JSON.stringify({ success: true, candidates: [{ candidate_index: 1 }],
        message: 'Synthetic scan fixture: one candidate.' }));
      return;
    }
    unexpectedRequestCount += 1;
    request.resume();
    response.writeHead(404, { 'content-type': 'application/json', 'cache-control': 'no-store' });
    response.end(JSON.stringify({ success: false, message: 'Synthetic fixture accepts scan only.' }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return {
    port: server.address().port,
    snapshot() {
      return { scanRequestCount, unexpectedRequestCount,
        valid: scanRequestCount === expectedRequestCount && unexpectedRequestCount === 0 };
    },
    close() {
      return new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    },
  };
}
function privateJson(path, value) {
  const fd = openSync(path, 'wx', 0o600);
  try { writeSync(fd, JSON.stringify(value, null, 2) + '\n'); } finally { closeSync(fd); }
}
function run(command, args, env, timeoutMs = 120000) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd: workspace, env, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
    let output = '';
    let stderr = '';
    let ended = false;
    const stopProcessTree = (signal) => {
      if (!child.pid) return;
      try { process.kill(-child.pid, signal); } catch { child.kill(signal); }
    };
    const timer = setTimeout(() => {
      stopProcessTree('SIGTERM');
      finish(new Error('process_timeout'));
    }, timeoutMs);
    const finish = (error, result) => {
      if (ended) return;
      ended = true;
      clearTimeout(timer);
      if (error) reject(error); else resolve(result);
    };
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', chunk => {
      output += chunk;
      if (output.length > 1024 * 1024) {
        stopProcessTree('SIGTERM');
        finish(new Error('process_output_limit'));
      }
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', chunk => {
      if (stderr.length < 1024 * 1024) stderr += chunk.slice(0, 1024 * 1024 - stderr.length);
    });
    child.once('error', () => finish(new Error('process_spawn_failed')));
    child.once('close', (code, signal) => finish(undefined, { code, signal, output, stderr }));
  });
}
async function waitPort(port, timeoutMs = 30000) {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    try {
      await new Promise((resolve, reject) => {
        const socket = connect({ host: '127.0.0.1', port });
        socket.setTimeout(1000);
        socket.once('connect', () => { socket.destroy(); resolve(); });
        socket.once('error', reject);
        socket.once('timeout', () => { socket.destroy(); reject(new Error('probe_timeout')); });
      });
      return;
    } catch { await new Promise(resolve => setTimeout(resolve, 200)); }
  }
  throw new Error('gateway_start_timeout');
}
const gatewayPort = await freePort();
let mediaFixtureServer;
let proxy;
let evidence = [];
let gatewayStatus = 'not_started';
let gatewaySamples = [];
let gatewayTraceRows = [];
let agentStatus = 'not_started';
let stageSummary = [];
let mediaFixtureEvidence;
let runnerFailureCategory;
let otelReceiver;
let officialOtelEvidence;
let officialOtelInstallValid = !officialOtelMode;
let officialOtelInstallVersion;
try {
  if (officialOtelMode) otelReceiver = await startOtlpTraceReceiver();
  if (mediaScanFixtureMode) mediaFixtureServer = await startMediaScanFixtureServer(totalIterations);
  proxy = await startModelEgressProxy({
    upstreamBaseUrl: 'http://127.0.0.1:20128/v1/',
    upstreamApiKey: apiKey,
    clientToken: randomBytes(32).toString('base64url'),
    auditPath,
    allowNineRouterUpstream: true,
  });
  const profile = createOpenClawFixedModelProfile({
    egressProxyBaseUrl: proxy.baseUrl,
    pluginPath: join(repo, 'plugins/amadeus'),
    workspacePath: workspace,
    providerApi: 'openai-completions',
  });
  if (mediaScanFixtureMode) {
    delete profile.tools.allow;
    profile.tools.alsoAllow = ['amadeus_media_organize'];
    profile.plugins.entries.amadeus.config = {
      mediaAdapterBaseUrl: `http://127.0.0.1:${mediaFixtureServer.port}`,
    };
  }
  if (officialOtelMode) {
    profile.plugins.allow = [...new Set([...profile.plugins.allow, 'diagnostics-otel'])];
    profile.plugins.entries['diagnostics-otel'] = { enabled: true };
    profile.diagnostics = {
      enabled: true,
      otel: {
        enabled: true,
        traces: true,
        metrics: false,
        logs: false,
        tracesEndpoint: `http://127.0.0.1:${otelReceiver.port}/v1/traces`,
        protocol: 'http/protobuf',
        serviceName: 'amadeus-p0-isolated-gateway',
        sampleRate: 1,
        captureContent: false,
      },
    };
    officialOtelInstallVersion = openClawPackage.version;
  }
  profile.gateway = { mode: 'local', port: gatewayPort, bind: 'loopback', auth: { mode: 'token', token } };
  const profileHome = root;
  privateJson(configPath, profile);
  if (officialOtelMode) {
    const proxyEnvironment = Object.fromEntries([
      'http_proxy', 'https_proxy', 'all_proxy', 'no_proxy',
      'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY',
    ].flatMap(name => process.env[name] === undefined ? [] : [[name, process.env[name]]]));
    const installEnv = {
      PATH: process.env.PATH ?? '/usr/bin:/bin',
      HOME: profileHome,
      TMPDIR: process.env.TMPDIR ?? '/tmp',
      LANG: process.env.LANG ?? 'en_US.UTF-8',
      OPENCLAW_CONFIG_PATH: configPath,
      OPENCLAW_STATE_DIR: stateDir,
      OPENCLAW_WORKSPACE_DIR: workspace,
      ...proxyEnvironment,
    };
    try {
      const installation = await run(process.execPath,
        [cliPath, 'plugins', 'install', officialOtelPackageSpec, '--pin'], installEnv, 300000);
      if (installation.code !== 0) throw new Error('otel_plugin_install_failed');
      const listing = await run(process.execPath,
        [cliPath, 'plugins', 'list', '--json'], installEnv, 60000);
      if (listing.code !== 0) throw new Error('otel_plugin_status_failed');
      const registry = JSON.parse(listing.output.trim());
      const plugin = registry?.plugins?.find?.(entry => entry.id === 'diagnostics-otel');
      officialOtelInstallValid = plugin?.enabled === true && plugin?.status === 'loaded'
        && plugin?.trustedOfficialInstall === true;
      if (!officialOtelInstallValid) throw new Error('otel_plugin_trust_not_verified');
    } catch {
      officialOtelInstallValid = false;
      runnerFailureCategory = 'otel_official_install_unverified';
    }
  }
  const baseEnv = {
    PATH: process.env.PATH ?? '/usr/bin:/bin',
    HOME: profileHome,
    TMPDIR: process.env.TMPDIR ?? '/tmp',
    LANG: process.env.LANG ?? 'en_US.UTF-8',
    OPENAI_API_KEY: proxy.clientToken,
    OPENCLAW_GATEWAY_TOKEN: token,
    OPENCLAW_CONFIG_PATH: configPath,
    OPENCLAW_STATE_DIR: stateDir,
    OPENCLAW_WORKSPACE_DIR: workspace,
    AMADEUS_PERFORMANCE_TRACE_MODE: 'full',
    AMADEUS_PERFORMANCE_TRACE_PATH: tracePath,
    ...(mediaScanFixtureMode ? {} : { AMADEUS_PERFORMANCE_MODEL_LOCK: '1',
      AMADEUS_PERFORMANCE_MODEL_AUDIT_PATH: pluginAuditPath }),
  };
  const policyPort = Number(new URL(proxy.baseUrl).port);
  const mediaFixtureNetwork = mediaFixtureServer
    ? `(allow network-outbound (remote tcp "localhost:${mediaFixtureServer.port}"))` : '';
  const otelReceiverNetwork = otelReceiver
    ? `(allow network-outbound (remote tcp "localhost:${otelReceiver.port}"))` : '';
  const sandboxProfile = `(version 1)(allow default)(deny network-outbound)(allow network-outbound (remote tcp "localhost:${policyPort}"))(allow network-outbound (remote tcp "localhost:${gatewayPort}"))${mediaFixtureNetwork}${otelReceiverNetwork}(deny network-inbound)(allow network-inbound (local tcp "localhost:${gatewayPort}"))(deny network-bind)(allow network-bind (local tcp "localhost:${gatewayPort}"))(deny network-outbound (remote unix-socket))(deny network-bind (local unix-socket))(deny system-socket (socket-domain AF_UNIX))(deny appleevent-send)(deny mach-lookup)`;
  const driverPath = join(root, 'gateway-driver.mjs');
  const prompt = mediaScanFixtureMode
    ? 'Call amadeus_media_organize exactly once with action=scan. Do not call preview, execute, or cancel. After the tool returns, reply only with the candidate count.'
    : 'Reply with the single word OK.';
  const driverSource = [
    "import { spawn } from 'node:child_process';",
    "import { createWriteStream } from 'node:fs';",
    "import { connect } from 'node:net';",
    "import { once } from 'node:events';",
    `const cli=${JSON.stringify(cliPath)};`,
    `const port=${gatewayPort};`,
    `const message=${JSON.stringify(prompt)};`,
    'const env={...process.env};',
    `const gateway=spawn(process.execPath,[cli,'gateway','run','--allow-unconfigured','--port',String(port),'--bind','loopback','--auth','token','--ws-log','compact'],{env,stdio:${officialOtelMode ? "['ignore','pipe','pipe']" : "'ignore'"}});`,
    ...(officialOtelMode ? [
      `const gatewayLog=createWriteStream(${JSON.stringify(gatewayLogPath)},{flags:'wx',mode:0o600});gateway.stdout.pipe(gatewayLog);gateway.stderr.pipe(gatewayLog);gatewayLog.on('error',()=>{});`,
    ] : []),
    "gateway.on('error',()=>{});",
    'let closed=false;',
    "const stop=async()=>{if(closed)return;closed=true;if(gateway.exitCode===null&&gateway.signalCode===null){gateway.kill('SIGTERM');let killTimer;await Promise.race([once(gateway,'close'),new Promise(r=>{killTimer=setTimeout(r,10000)})]);clearTimeout(killTimer)}};",
    "try { let ready=false; const deadline=Date.now()+30000; while(Date.now()<deadline){ if(gateway.exitCode!==null||gateway.signalCode!==null)throw new Error('gateway_exited'); try{await new Promise((resolve,reject)=>{const s=connect({host:'127.0.0.1',port});s.setTimeout(800);s.once('connect',()=>{s.destroy();resolve()});s.once('error',reject);s.once('timeout',()=>{s.destroy();reject(new Error('timeout'))})});ready=true;break}catch{await new Promise(r=>setTimeout(r,150))}} if(!ready)throw new Error('gateway_start_timeout');",
    `const samples=[];const warmups=${warmupIterations};const measurements=${measurementIterations};`,
    "for(let i=0;i<warmups+measurements;i++){const started=process.hrtime.bigint();const session='agent:main:p0-gateway-" + nonce + "-'+i;const args=[cli,'agent','--agent','main','--session-key',session,'--model','openai/gpt-6.1-terra','--thinking','low','--timeout','90','--json','--message',message];const child=spawn(process.execPath,args,{env,stdio:['ignore','pipe','pipe']});let data='';let agentStderr='';child.stdout.setEncoding('utf8');child.stderr.setEncoding('utf8');child.stdout.on('data',x=>{data+=x;if(data.length>1048576)child.kill('SIGTERM')});child.stderr.on('data',x=>{if(agentStderr.length<65536)agentStderr+=x.slice(0,65536-agentStderr.length)});let agentTimer;const [code]=await Promise.race([once(child,'close'),new Promise((_,reject)=>{agentTimer=setTimeout(()=>{child.kill('SIGTERM');reject(new Error('agent_timeout'))},100000)})]).finally(()=>clearTimeout(agentTimer));if(code!==0){process.stderr.write(agentStderr);throw new Error('agent_failed')}let envelope;try{envelope=JSON.parse(data)}catch{throw new Error('agent_result_invalid')}if(envelope?.status!=='ok')throw new Error('agent_result_invalid');const elapsedMs=Number(process.hrtime.bigint()-started)/1e6;const rawPayloads=Array.isArray(envelope?.result?.payloads)?envelope.result.payloads:Array.isArray(envelope?.payloads)?envelope.payloads:[];const visible=rawPayloads.filter(p=>p&&p.isError!==true&&p.isReasoning!==true&&typeof p.text==='string'&&p.text.trim());samples.push({sampleType:i<warmups?'warmup':'measurement',iteration:i<warmups?i:i-warmups,elapsedMs,agentStatus:envelope.status,payloadCount:rawPayloads.length,resultBytes:visible.reduce((n,p)=>n+Buffer.byteLength(p.text),0)})}",
    "process.stdout.write(JSON.stringify({status:'probe_ok',warmupIterations:warmups,measurementIterations:measurements,samples})+String.fromCharCode(10));",
    `} catch(e){process.stdout.write(JSON.stringify({status:'probe_failed',category:/^[a-z_]{1,80}$/.test(e.message)?e.message:'probe_failed'})+String.fromCharCode(10));process.exitCode=1;} finally {await stop();${officialOtelMode ? 'gatewayLog.end();' : ''}}`,
  ].join('\n') + '\n';
  const sourceFd = openSync(driverPath, 'wx', 0o600);
  try { writeSync(sourceFd, driverSource); } finally { closeSync(sourceFd); }
  const nodeBin = process.execPath;
  let sandbox = { code: null, signal: null, output: '', stderr: '' };
  if (officialOtelInstallValid) {
    try {
      sandbox = await run('sandbox-exec', ['-p', sandboxProfile, nodeBin, driverPath], baseEnv, 1200000);
    } catch (error) {
      runnerFailureCategory = error instanceof Error && error.message === 'process_timeout'
        ? 'sandbox_process_timeout' : 'sandbox_runner_failed';
    }
  } else {
    sandbox = { code: 1, signal: null, output: '', stderr: '' };
  }
  if (sandbox.stderr) {
    const diagnosticFd = openSync(diagnosticPath, 'wx', 0o600);
    try { writeSync(diagnosticFd, sandbox.stderr); } finally { closeSync(diagnosticFd); }
  }
  let childSummary;
  try { childSummary = JSON.parse(sandbox.output.trim().split(/\r?\n/u).at(-1)); } catch { childSummary = undefined; }
  gatewayStatus = childSummary?.status === 'probe_ok' ? 'started' : childSummary?.category ?? 'failed';
  agentStatus = childSummary?.status ?? 'failed';
  gatewaySamples = Array.isArray(childSummary?.samples) ? childSummary.samples : [];
  if (mediaFixtureServer) {
    mediaFixtureEvidence = mediaFixtureServer.snapshot();
    await mediaFixtureServer.close();
    mediaFixtureServer = undefined;
  }
  evidence = [...await proxy.stopAndCollectEvidence()];
  const lock = verifyModelLockEvidence(evidence);
  let auditValid = lock.valid && lock.requestCount === expectedModelRequestCount
    && lock.responseCount === expectedModelRequestCount
    && lock.auxiliaryCallCount === 0 && lock.violations.length === 0
    && evidence.every(event => event.modelId === 'gpt-6.1-terra' && event.reasoningLevel === 'low'
      && event.routedModelId === 'cx/gpt-6.1-terra' && event.callKind === 'primary' && event.fallback === false);
  const pluginEvidence = existsSync(pluginAuditPath) ? readFileSync(pluginAuditPath, 'utf8').split(/\r?\n/u).filter(Boolean).map(x => JSON.parse(x)) : [];
  if (existsSync(tracePath)) {
    const lines = readFileSync(tracePath, 'utf8').split(/\r?\n/u).filter(Boolean).map(x => JSON.parse(x));
    gatewayTraceRows = lines;
    stageSummary = [...new Set(lines.map(x => x.name))].sort();
  }
  if (otelReceiver) {
    officialOtelEvidence = otelReceiver.snapshot();
    await otelReceiver.close();
    otelReceiver = undefined;
    const otelFd = openSync(otelTracePath, 'wx', 0o600);
    try {
      writeSync(otelFd, officialOtelEvidence.spans.map(span => JSON.stringify(span)).join('\n')
        + (officialOtelEvidence.spans.length ? '\n' : ''));
    } finally { closeSync(otelFd); }
  }
  const modelRequests = evidence.filter(event => event.event === 'model_request');
  const modelResponses = new Map(evidence.filter(event => event.event === 'model_response')
    .map(event => [event.requestId, event]));
  const measuredSamples = gatewaySamples.filter(sample => sample.sampleType === 'measurement');
  const modelWaitRows = gatewayTraceRows.filter(event => event.name === 'model.wait');
  const traceIdsInOrder = [...new Set(modelWaitRows.map(event => event.traceId))];
  const measuredTraceIds = traceIdsInOrder.slice(warmupIterations, totalIterations);
  const measuredTraceIdSet = new Set(measuredTraceIds);
  const traceRowsById = new Map();
  for (const event of gatewayTraceRows) {
    const rows = traceRowsById.get(event.traceId) ?? [];
    rows.push(event);
    traceRowsById.set(event.traceId, rows);
  }
  const requestGroups = Array.from({ length: totalIterations }, (_, index) =>
    modelRequests.slice(index * requestsPerAgent, (index + 1) * requestsPerAgent));
  const upstreamBySample = requestGroups.map(group => {
    const durations = group.map(request => modelResponses.get(request.requestId)?.upstreamDurationMs);
    return group.length === requestsPerAgent && durations.every(Number.isFinite)
      ? durations.reduce((total, duration) => total + duration, 0) : null;
  });
  const measuredRequests = requestGroups.slice(warmupIterations).flat();
  const measuredUpstreamPerCall = measuredRequests
    .map(request => modelResponses.get(request.requestId)?.upstreamDurationMs).filter(Number.isFinite);
  const measuredModelWaitRows = modelWaitRows.filter(event => measuredTraceIdSet.has(event.traceId));
  const pairedSamples = gatewaySamples.map((sample, index) => {
    const traceId = traceIdsInOrder[index];
    const modelWaits = (traceRowsById.get(traceId) ?? []).filter(event => event.name === 'model.wait');
    const modelWaitMs = modelWaits.length === requestsPerAgent
      && modelWaits.every(event => Number.isFinite(event.durationMs))
      ? modelWaits.reduce((total, event) => total + event.durationMs, 0) : null;
    const upstreamMs = upstreamBySample[index];
    return {
      sampleType: sample.sampleType,
      iteration: sample.iteration,
      gatewayAgentCliElapsedMs: sample.elapsedMs,
      modelRequestCount: requestGroups[index]?.length ?? 0,
      ...(Number.isFinite(upstreamMs) ? { upstreamModelRoundTripMs: upstreamMs,
        outsideUpstreamElapsedMs: sample.elapsedMs - upstreamMs } : {}),
      ...(Number.isFinite(modelWaitMs) ? { gatewayModelWaitTotalMs: modelWaitMs } : {}),
      ...(typeof modelWaits[0]?.attributes?.timeToFirstByteMs === 'number'
        ? { firstModelTimeToFirstByteMs: modelWaits[0].attributes.timeToFirstByteMs } : {}),
    };
  });
  const warmupSamples = pairedSamples.filter(sample => sample.sampleType === 'warmup');
  const measuredPairedSamples = pairedSamples.filter(sample => sample.sampleType === 'measurement');
  const outsideUpstreamDurations = measuredPairedSamples.map(sample => sample.outsideUpstreamElapsedMs);
  const requiredMediaStages = ['amadeus.tool_handler', 'media.organize.scan', 'media.adapter.scan'];
  const mediaToolExecutionRows = gatewayTraceRows.filter(event => event.name === 'tool.execution');
  const mediaHandlerRows = gatewayTraceRows.filter(event => event.name === 'amadeus.tool_handler');
  const toolExecutionIds = mediaToolExecutionRows.map(event => event.attributes?.toolExecutionId);
  const handlerExecutionIds = mediaHandlerRows.map(event => event.attributes?.toolExecutionId);
  const mediaTraceValid = !mediaScanFixtureMode || (traceIdsInOrder.length === totalIterations
    && requiredMediaStages.every(name => gatewayTraceRows.filter(event => event.name === name).length === totalIterations)
    && traceIdsInOrder.every(traceId => requiredMediaStages.every(name =>
      (traceRowsById.get(traceId) ?? []).filter(event => event.name === name).length === 1))
    && mediaToolExecutionRows.length === totalIterations
    && toolExecutionIds.every(id => typeof id === 'string' && id.length === 16)
    && new Set(toolExecutionIds).size === totalIterations
    && [...toolExecutionIds].sort().every((id, index) => id === [...handlerExecutionIds].sort()[index])
    && mediaFixtureEvidence?.valid === true);
  const traceCorrelationValid = traceIdsInOrder.length === totalIterations
    && modelWaitRows.length === expectedModelRequestCount
    && modelWaitRows.every(event => event.attributes?.traceCorrelation === 'correlated')
    && (mediaScanFixtureMode || (gatewayTraceRows.length === totalIterations
      && gatewayTraceRows.every(event => event.attributes?.traceCorrelation === 'correlated')))
    && mediaTraceValid;
  const finiteMeasurements = values => values.length === measurementIterations
    && values.every(value => typeof value === 'number' && Number.isFinite(value) && value >= 0);
  const pairedMeasurementsValid = finiteMeasurements(measuredSamples.map(sample => sample.elapsedMs))
    && finiteMeasurements(measuredPairedSamples.map(sample => sample.upstreamModelRoundTripMs))
    && measuredModelWaitRows.length === measurementIterations * requestsPerAgent
    && measuredModelWaitRows.every(event => Number.isFinite(event.durationMs) && event.durationMs >= 0)
    && outsideUpstreamDurations.length === measurementIterations
    && outsideUpstreamDurations.every(value => Number.isFinite(value) && value >= 0);
  const percentile = (sorted, fraction) => sorted.length
    ? sorted[Math.max(0, Math.ceil(sorted.length * fraction) - 1)] : null;
  const distribution = values => {
    const sorted = [...values].sort((left, right) => left - right);
    return {
      sampleCount: sorted.length,
      minMs: sorted.length ? sorted[0] : null,
      p50Ms: percentile(sorted, 0.5),
      p95Ms: percentile(sorted, 0.95),
      p99Ms: percentile(sorted, 0.99),
      maxMs: sorted.length ? sorted.at(-1) : null,
    };
  };
  const otelSpans = officialOtelEvidence?.spans ?? [];
  const otelStageNames = [...new Set(otelSpans.map(span => span.name))].sort();
  const otelStageDurationsMs = Object.fromEntries(otelStageNames.map(name => {
    const spans = otelSpans.filter(span => span.name === name);
    return [name, { ...distribution(spans.map(span => span.durationMs)),
      errorCount: spans.filter(span => span.status === 'error').length }];
  }));
  const otelSpanIds = new Set(otelSpans.map(span => span.spanId));
  const otelParentLinksResolved = otelSpans.filter(span => span.parentSpanId && otelSpanIds.has(span.parentSpanId)).length;
  const officialOtelValid = !officialOtelMode || (
    officialOtelInstallValid
    &&
    officialOtelEvidence?.requestCount > 0
    && officialOtelEvidence.rejectedRequestCount === 0
    && otelSpans.length > 0
    && otelSpans.some(span => span.name === 'openclaw.model.call')
    && otelSpans.some(span => span.name === 'openclaw.context.assembled')
    && (!mediaScanFixtureMode || otelSpans.some(span => span.name === 'openclaw.tool.execution'))
  );
  const officialOtelSummary = officialOtelMode ? {
    enabled: true,
    pluginVersion: officialOtelInstallVersion,
    officialInstallVerified: officialOtelInstallValid,
    endpointScope: '127.0.0.1 loopback only',
    contentCapture: false,
    tracesOnly: true,
    exportRequestCount: officialOtelEvidence?.requestCount ?? 0,
    rejectedRequestCount: officialOtelEvidence?.rejectedRequestCount ?? 0,
    spanCount: otelSpans.length,
    traceCount: new Set(otelSpans.map(span => span.traceId)).size,
    stageCounts: Object.fromEntries(otelStageNames.map(name => [name,
      otelSpans.filter(span => span.name === name).length])),
    stageDurationsMs: otelStageDurationsMs,
    resolvedParentLinkCount: otelParentLinksResolved,
    requiredStagesObserved: officialOtelValid,
    privateSpanArtifact: otelTracePath,
  } : undefined;
  const median = values => {
    const sorted = [...values].sort((left, right) => left - right);
    if (!sorted.length) return null;
    const middle = Math.floor(sorted.length / 2);
    return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
  };
  const upstreamShareMedian = measuredSamples.length === measurementIterations && pairedMeasurementsValid
    ? median(measuredPairedSamples.map(sample =>
      sample.upstreamModelRoundTripMs / sample.gatewayAgentCliElapsedMs * 100)) : null;
  const measuredToolExecutionIds = new Set(gatewayTraceRows.filter(event =>
    event.name === 'amadeus.tool_handler' && measuredTraceIdSet.has(event.traceId))
    .map(event => event.attributes?.toolExecutionId));
  const measuredStageRows = gatewayTraceRows.filter(event => measuredTraceIdSet.has(event.traceId)
    || event.name === 'tool.execution' && measuredToolExecutionIds.has(event.attributes?.toolExecutionId));
  const measuredTraceStageDurationsMs = Object.fromEntries([...new Set(measuredStageRows.map(event => event.name))]
    .sort().map(name => {
      const spans = measuredStageRows.filter(event => event.name === name);
      return [name, { ...distribution(spans.map(event => event.durationMs)),
        errorCount: spans.filter(event => event.status === 'error').length,
        errorRate: spans.length ? spans.filter(event => event.status === 'error').length / spans.length : 0 }];
    }));
  const measurementSummary = {
    sampleCount: measuredSamples.length,
    errorCount: Math.max(0, measurementIterations - measuredSamples.length),
    errorRate: Math.max(0, measurementIterations - measuredSamples.length) / measurementIterations,
    percentileMethod: 'nearest rank',
    p99Stability: measurementIterations < 100
      ? `unstable at n=${measurementIterations}; p99 is the maximum observation`
      : 'nearest-rank p99',
    gatewayAgentCliElapsedMs: distribution(measuredSamples.map(sample => sample.elapsedMs)),
    upstreamModelRoundTripMs: distribution(measuredPairedSamples
      .map(sample => sample.upstreamModelRoundTripMs).filter(Number.isFinite)),
    upstreamRoundTripPerModelCallMs: distribution(measuredUpstreamPerCall),
    outsideUpstreamElapsedMs: distribution(outsideUpstreamDurations.filter(Number.isFinite)),
    gatewayModelWaitHookMs: distribution(measuredModelWaitRows.map(event => event.durationMs)),
    gatewayModelWaitTotalPerAgentMs: distribution(measuredPairedSamples
      .map(sample => sample.gatewayModelWaitTotalMs).filter(Number.isFinite)),
    firstModelTimeToFirstByteMs: distribution(measuredPairedSamples
      .map(sample => sample.firstModelTimeToFirstByteMs).filter(Number.isFinite)),
    measuredTraceStageDurationsMs,
    medianOfPairedUpstreamSharePercent: upstreamShareMedian,
    pairedMeasurementsValid,
    warmupSampleCount: warmupSamples.length,
    warmupSamples,
    pairedSamples: pairedSamples.filter(sample => sample.sampleType === 'measurement'),
  };
  const metadata = {
    gitSha: spawnSync('git', ['-C', repo, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).stdout.trim(),
    sourceState: spawnSync('git', ['-C', repo, 'status', '--porcelain'], { encoding: 'utf8' }).stdout.trim()
      ? 'dirty' : 'clean',
    openClawConfigSha256: createHash('sha256').update(readFileSync(configPath)).digest('hex'),
  };
  const validationPassed = agentStatus === 'probe_ok' && gatewaySamples.length === totalIterations && auditValid
    && traceCorrelationValid && pairedMeasurementsValid && officialOtelValid && sandbox.code === 0;
  const complete = validationPassed && warmupIterations === 5 && measurementIterations === 20;
  const summary = {
    schema: 'amadeus-performance-fixed-model-gateway-baseline/v1',
    status: complete ? 'verified' : validationPassed ? 'probe_passed' : 'failed',
    gateway: gatewayStatus,
    agent: agentStatus,
    capturedAt: new Date().toISOString(),
    source: metadata,
    scenario: {
      runtime: 'OpenClaw 2026.9.4 isolated Gateway',
      name: mediaScanFixtureMode ? 'gateway-agent-media-scan-fixture' : 'gateway-agent-synthetic',
      fixtureId: mediaScanFixtureMode
        ? 'openclaw-2026.9.4-amadeus-media-scan-loopback-fixture-v1'
        : 'openclaw-2026.9.4-gateway-agent-synthetic-v1',
      warmupIterations,
      measurementIterations,
      concurrency: 1,
      toolDefinitions: mediaScanFixtureMode ? 1 : 0,
      toolActions: mediaScanFixtureMode ? ['scan'] : [],
      configuredChannels: false,
      deliveryRequested: false,
      newSessionPerIteration: true,
      cliProcessPerIteration: 'new process',
      gatewayProcessPerSuite: 'one warm temporary process',
    },
    networkProfile: mediaScanFixtureMode
      ? officialOtelMode
        ? 'darwin-seatbelt-proxy-gateway-scan-fixture-and-loopback-otlp-receiver'
        : 'darwin-seatbelt-proxy-gateway-and-one-loopback-scan-fixture'
      : officialOtelMode
        ? 'darwin-seatbelt-proxy-gateway-and-loopback-otlp-receiver'
        : 'darwin-seatbelt-proxy-and-one-loopback-gateway-port',
    modelContract: {
      valid: auditValid,
      expectedRequests: expectedModelRequestCount,
      observedRequests: lock.requestCount,
      observedResponses: lock.responseCount,
      modelId: 'gpt-6.1-terra',
      reasoningEffort: 'low',
      routeAlias: 'cx/gpt-6.1-terra',
      auxiliaryModelCallCount: lock.auxiliaryCallCount,
      fallbackCount: evidence.filter(event => event.event === 'model_request' && event.fallback).length,
      brokerEgressAuditValid: auditValid,
      pluginFetchAuditRecords: pluginEvidence.length,
    },
    measurement: measurementSummary,
    traceStages: stageSummary,
    traceStageCounts: Object.fromEntries(stageSummary.map(name => [
      name, gatewayTraceRows.filter(event => event.name === name).length,
    ])),
    traceCorrelationValid,
    ...(mediaScanFixtureMode ? { mediaFixture: {
      actualMediaAdapterUsed: false,
      filesystemMutationPermitted: false,
      ...mediaFixtureEvidence,
    } } : {}),
    traceEventCount: gatewayTraceRows.length,
    correlatedTraceEvents: gatewayTraceRows.filter(event => event.attributes?.traceCorrelation === 'correlated').length,
    traceArtifact: tracePath,
    egressAuditArtifact: auditPath,
    gatewayPluginAuditArtifact: pluginAuditPath,
    ...(officialOtelSummary ? { officialOtel: officialOtelSummary } : {}),
    labImpact: {
      labConfigurationChanged: false,
      labRestarted: false,
      labMessageSent: false,
      gateState: 'not inspected or started',
    },
    sandboxExitCode: sandbox.code,
    artifactsDirectory: root,
    ...(runnerFailureCategory ? { runnerFailureCategory } : {}),
  };
  privateJson(join(root, 'summary.json'), summary);
  process.stdout.write(JSON.stringify(summary) + '\n');
  if (!validationPassed) process.exitCode = 1;
} finally {
  if (otelReceiver) {
    try { await otelReceiver.close(); } catch {}
  }
  if (proxy) {
    try { await proxy.stopAndCollectEvidence(); } catch {}
  }
}
