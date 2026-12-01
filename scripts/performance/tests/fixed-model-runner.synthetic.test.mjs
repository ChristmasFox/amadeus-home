import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

const repositoryRoot = resolve(fileURLToPath(new URL('../../..', import.meta.url)));
const runnerPath = fileURLToPath(new URL('../run-fixed-model-benchmark.mjs', import.meta.url));

async function listen(handler) {
  const server = createServer(handler);
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  return { server, url: `http://127.0.0.1:${address.port}/v1/` };
}

async function close(server) {
  await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
}

async function run(command, args, options) {
  const child = spawn(command, args, options);
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
  const timer = setTimeout(() => child.kill('SIGTERM'), 60_000);
  try {
    const result = await new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('close', (code, signal) => resolve({ code, signal }));
    });
    return { ...result, stdout, stderr };
  } finally {
    clearTimeout(timer);
  }
}

test('fixed-model runner audits a synthetic request through a proxy-only process sandbox', {
  skip: process.platform !== 'darwin',
}, async () => {
  const directory = mkdtempSync(join(tmpdir(), 'amadeus-fixed-model-runner-'));
  chmodSync(directory, 0o700);
  const outputDirectory = join(directory, 'output');
  const suitePath = join(directory, 'synthetic-suite.mjs');
  const fakePrompt = 'PRIVATE_SYNTHETIC_PROMPT';
  const fakeAnswer = 'PRIVATE_SYNTHETIC_ANSWER';
  const fakeApiKey = 'FAKE_UPSTREAM_CREDENTIAL_DO_NOT_PERSIST';
  let upstreamRequests = 0;
  let upstreamAuthorization = '';
  let upstreamPath = '';

  const upstream = await listen(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const body = Buffer.concat(chunks).toString('utf8');
    if (body.includes(fakePrompt)) upstreamRequests += 1;
    upstreamAuthorization = request.headers.authorization ?? '';
    upstreamPath = request.url ?? '';
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    response.end([
      `data: ${JSON.stringify({ type: 'response.created', response: { model: 'gpt-6.1-terra' } })}`,
      '',
      `data: ${JSON.stringify({ type: 'response.output_text.delta', delta: fakeAnswer })}`,
      '',
      'data: [DONE]',
      '',
    ].join('\n'));
  });

  writeFileSync(suitePath, `export default {
    profile: 'fixed-model', warmupIterations: 0, measurementIterations: 1,
    environment: { fixtureId: 'synthetic-egress-proxy-test', concurrency: 1, coldWarm: 'warm' },
    scenarios: [{ name: 'model.synthetic', expectedModelRequests: 1, run: async () => {
      const response = await fetch(new URL('responses', process.env.AMADEUS_PERFORMANCE_EGRESS_PROXY_BASE_URL), {
        method: 'POST',
        headers: { authorization: 'Bearer ' + process.env.AMADEUS_PERFORMANCE_EGRESS_PROXY_TOKEN,
          'content-type': 'application/json', accept: 'text/event-stream' },
        body: JSON.stringify({ model: 'gpt-6.1-terra', reasoning: { effort: 'low' }, stream: true,
          input: [{ role: 'user', content: [{ type: 'input_text', text: '${fakePrompt}' }] }] }),
      });
      if (!response.ok || !response.body) throw new Error('performance_synthetic_response_failed');
      let resultBytes = 0;
      for await (const chunk of response.body) resultBytes += chunk.byteLength;
      return { resultBytes };
    } }],
  };\n`);

  try {
    const env = {
      PATH: process.env.PATH ?? '/usr/bin:/bin',
      HOME: process.env.HOME ?? tmpdir(),
      TMPDIR: process.env.TMPDIR ?? tmpdir(),
      LANG: process.env.LANG ?? 'en_US.UTF-8',
      AMADEUS_PERFORMANCE_UPSTREAM_API_KEY: fakeApiKey,
      no_proxy: '127.0.0.1,localhost,::1',
      NO_PROXY: '127.0.0.1,localhost,::1',
    };
    const result = await run(process.execPath, [runnerPath, '--upstream-base-url', upstream.url,
      '--suite', suitePath, '--out-dir', outputDirectory, '--allow-insecure-loopback-test-upstream'], { cwd: repositoryRoot, env });
    assert.equal(result.code, 0, `synthetic fixed-model runner should complete: ${result.stderr.trim()}`);

    const output = JSON.parse(result.stdout.trim().split(/\r?\n/u).at(-1));
    assert.equal(output.status, 'synthetic_only');
    assert.equal(output.syntheticOnly, true);
    assert.equal(output.modelLock.valid, true);
    assert.equal(output.modelLock.requestCount, 1);
    assert.equal(output.modelLock.responseCount, 1);
    assert.equal(upstreamRequests, 1);
    assert.equal(upstreamAuthorization, `Bearer ${fakeApiKey}`);
    assert.equal(upstreamPath, '/v1/responses');

    const manifest = JSON.parse(readFileSync(output.manifestPath, 'utf8'));
    const auditPath = join(outputDirectory, manifest.auditArtifact);
    const audit = readFileSync(auditPath, 'utf8');
    assert.equal(manifest.status, 'synthetic_only');
    assert.equal(manifest.syntheticOnly, true);
    assert.equal(manifest.networkProfile, 'darwin-seatbelt-proxy-only');
    assert.equal(manifest.auditArtifactSha256, createHash('sha256').update(audit).digest('hex'));
    assert.ok(!audit.includes(fakePrompt));
    assert.ok(!audit.includes(fakeAnswer));
    assert.ok(!audit.includes(fakeApiKey));
    assert.ok(!readFileSync(output.manifestPath, 'utf8').includes(fakeApiKey));
    assert.equal(statSync(auditPath).mode & 0o077, 0);
    const summary = JSON.parse(readFileSync(join(output.runDirectory, 'summary.json'), 'utf8'));
    assert.equal(summary.profile, 'fixed-model');
    assert.equal(summary.modelLock.valid, true);
    assert.equal(summary.metadata.environment.networkProfile, 'darwin-seatbelt-proxy-only');
  } finally {
    await close(upstream.server);
    rmSync(directory, { recursive: true, force: true });
  }
});

test('OpenClaw agent exec uses the isolated profile and audits its synthetic model request', {
  skip: process.platform !== 'darwin',
}, async () => {
  const directory = mkdtempSync(join(tmpdir(), 'amadeus-openclaw-fixed-model-'));
  chmodSync(directory, 0o700);
  const outputDirectory = join(directory, 'output');
  const fakeApiKey = 'FAKE_UPSTREAM_CREDENTIAL_DO_NOT_PERSIST';
  let upstreamRequests = 0;
  let upstreamAuthorization = '';
  let upstreamPath = '';
  let modelId = '';
  let reasoningLevel = '';
  let toolCount = 0;

  const upstream = await listen(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    upstreamRequests += 1;
    upstreamAuthorization = request.headers.authorization ?? '';
    upstreamPath = request.url ?? '';
    modelId = body.model ?? '';
    reasoningLevel = body.reasoning?.effort ?? '';
    toolCount = Array.isArray(body.tools) ? body.tools.length : 0;
    const createdAt = Math.floor(Date.now() / 1000);
    const responseBody = {
      id: 'resp_synthetic_openclaw',
      object: 'response',
      created_at: createdAt,
      output_text: '',
      model: 'gpt-6.1-terra',
      output: [{
        id: 'msg_synthetic_openclaw',
        type: 'message',
        role: 'assistant',
        status: 'in_progress',
        content: [{ type: 'output_text', text: '', annotations: [] }],
      }],
    };
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    response.end([
      `data: ${JSON.stringify({ type: 'response.created', sequence_number: 0, response: responseBody })}`,
      '',
      `data: ${JSON.stringify({ type: 'response.output_text.delta', sequence_number: 1,
        item_id: 'msg_synthetic_openclaw', output_index: 0, content_index: 0, delta: 'OK' })}`,
      '',
      `data: ${JSON.stringify({ type: 'response.completed', sequence_number: 2,
        response: { ...responseBody, status: 'completed', output_text: 'OK',
          output: [{ ...responseBody.output[0], status: 'completed',
            content: [{ type: 'output_text', text: 'OK', annotations: [] }] }] } })}`,
      '',
      'data: [DONE]',
      '',
    ].join('\n'));
  });

  try {
    const env = {
      PATH: process.env.PATH ?? '/usr/bin:/bin',
      HOME: process.env.HOME ?? tmpdir(),
      TMPDIR: process.env.TMPDIR ?? tmpdir(),
      LANG: process.env.LANG ?? 'en_US.UTF-8',
      AMADEUS_PERFORMANCE_UPSTREAM_API_KEY: fakeApiKey,
      no_proxy: '127.0.0.1,localhost,::1',
      NO_PROXY: '127.0.0.1,localhost,::1',
    };
    const suitePath = fileURLToPath(new URL('../scenarios/openclaw-agent-exec.mjs', import.meta.url));
    const result = await run(process.execPath, [runnerPath, '--upstream-base-url', upstream.url,
      '--suite', suitePath, '--out-dir', outputDirectory, '--warmup-iterations', '1',
      '--measurement-iterations', '2', '--allow-insecure-loopback-test-upstream'], { cwd: repositoryRoot, env });
    assert.equal(result.code, 0, `OpenClaw synthetic run should complete: ${result.stderr.trim()}`);

    const output = JSON.parse(result.stdout.trim().split(/\r?\n/u).at(-1));
    assert.equal(output.status, 'synthetic_only');
    assert.equal(output.modelLock.valid, true);
    assert.equal(output.modelLock.requestCount, 3);
    assert.equal(upstreamRequests, 3);
    assert.equal(upstreamAuthorization, `Bearer ${fakeApiKey}`);
    assert.equal(upstreamPath, '/v1/responses');
    assert.equal(modelId, 'gpt-6.1-terra');
    assert.equal(reasoningLevel, 'low');
    assert.equal(toolCount, 0);

    const manifest = JSON.parse(readFileSync(output.manifestPath, 'utf8'));
    assert.equal(manifest.status, 'synthetic_only');
    assert.equal(manifest.syntheticOnly, true);
    assert.equal(manifest.allowedUpstreamHost, '127.0.0.1');
    assert.equal(manifest.warmupIterations, 1);
    assert.equal(manifest.measurementIterations, 2);
    assert.equal(manifest.upstreamTiming.sampleCount, 2);
    assert.equal(manifest.upstreamTiming.warmupResponseCountExcluded, 1);
    assert.equal(manifest.upstreamTiming.distributionValid, true);
    assert.equal(manifest.agentExecDecomposition.sampleCount, 2);
    assert.equal(manifest.agentExecDecomposition.distributionValid, true);
    const summary = JSON.parse(readFileSync(join(output.runDirectory, 'summary.json'), 'utf8'));
    assert.equal(summary.profile, 'fixed-model');
    assert.equal(summary.expectedModelRequestCount, 3);
    assert.equal(summary.modelLock.valid, true);
    assert.equal(summary.openClawTraceStatus, 'empty',
      'OpenClaw 2026.9.4 agent exec does not emit plugin hook spans in this embedded execution mode');
    assert.equal(manifest.openClawTraceStatus, summary.openClawTraceStatus);
    if (summary.openClawTraceStatus === 'captured') {
      const tracePath = join(output.runDirectory, 'openclaw-traces.jsonl');
      const traces = readFileSync(tracePath, 'utf8').trim().split(/\r?\n/u).map(line => JSON.parse(line));
      assert.ok(traces.length > 0);
      assert.ok(traces.every(trace => trace.schema === 'amadeus-performance-span/v1'));
      assert.equal(statSync(tracePath).mode & 0o077, 0);
    } else {
      assert.equal(summary.openClawTraceArtifact, undefined);
    }
    const audit = readFileSync(join(outputDirectory, manifest.auditArtifact), 'utf8');
    assert.ok(!audit.includes(fakeApiKey));
    assert.ok(!readFileSync(output.manifestPath, 'utf8').includes(fakeApiKey));
  } finally {
    await close(upstream.server);
    rmSync(directory, { recursive: true, force: true });
  }
});
