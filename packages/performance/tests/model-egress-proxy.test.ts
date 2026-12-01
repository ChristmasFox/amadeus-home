import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { mkdtempSync, readFileSync, rmSync, chmodSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { startModelEgressProxy } from '../src/model-egress-proxy.js';
import { verifyModelLockEvidence } from '../src/model-lock.js';

const CLIENT_TOKEN = 'test-client-token-that-is-long-enough-0001';
const UPSTREAM_TOKEN = 'test-upstream-secret-not-for-artifacts';
const REQUEST_BODY = JSON.stringify({
  model: 'gpt-6.1-terra',
  reasoning: { effort: 'low' },
  input: 'PRIVATE_MODEL_PROMPT',
});

async function collectBody(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  return Buffer.concat(chunks).toString('utf8');
}

async function listen(handler: (request: IncomingMessage, response: ServerResponse) => void) {
  const server: Server = createServer(handler);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  return { server, baseUrl: `http://127.0.0.1:${address.port}/v1/` };
}

async function close(server: Server) {
  await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
}

function auditDirectory() {
  const directory = mkdtempSync(join(tmpdir(), 'amadeus-model-egress-'));
  chmodSync(directory, 0o700);
  return { directory, auditPath: join(directory, 'audit.jsonl') };
}

test('model egress proxy forwards only fixed-model requests and records safe request/response evidence', async () => {
  let upstreamCalls = 0;
  let observedBody = '';
  let observedAuthorization = '';
  const upstream = await listen((request, response) => {
    void collectBody(request).then(body => {
      upstreamCalls += 1;
      observedBody = body;
      observedAuthorization = request.headers.authorization ?? '';
      const result = JSON.stringify({ model: 'gpt-6.1-terra', choices: [{ message: { content: 'PRIVATE_MODEL_ANSWER' } }] });
      response.writeHead(200, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(result) });
      response.end(result);
    });
  });
  const audit = auditDirectory();
  const proxy = await startModelEgressProxy({
    upstreamBaseUrl: upstream.baseUrl,
    upstreamApiKey: UPSTREAM_TOKEN,
    clientToken: CLIENT_TOKEN,
    auditPath: audit.auditPath,
    allowInsecureLoopbackForTests: true,
  });

  try {
    const response = await fetch(proxy.baseUrl + 'chat/completions', {
      method: 'POST',
      headers: { authorization: `Bearer ${proxy.clientToken}`, 'content-type': 'application/json' },
      body: REQUEST_BODY,
    });
    assert.equal(response.status, 200);
    assert.ok((await response.text()).includes('PRIVATE_MODEL_ANSWER'));
    assert.equal(upstreamCalls, 1);
    assert.equal(observedBody, REQUEST_BODY);
    assert.equal(observedAuthorization, `Bearer ${UPSTREAM_TOKEN}`);

    const evidence = await proxy.stopAndCollectEvidence();
    assert.equal(verifyModelLockEvidence(evidence).valid, true);
    assert.equal(evidence.length, 2);
    const responseEvidence = evidence.find(event => event.event === 'model_response');
    assert.ok(responseEvidence && typeof responseEvidence.upstreamDurationMs === 'number');
    assert.ok(responseEvidence.upstreamDurationMs >= 0);
    const artifact = readFileSync(audit.auditPath, 'utf8');
    assert.ok(!artifact.includes('PRIVATE_MODEL_PROMPT'));
    assert.ok(!artifact.includes('PRIVATE_MODEL_ANSWER'));
    assert.ok(!artifact.includes(UPSTREAM_TOKEN));
    assert.ok(!artifact.includes(CLIENT_TOKEN));
    assert.equal(statSync(audit.directory).mode & 0o077, 0);
    assert.equal(statSync(audit.auditPath).mode & 0o077, 0);
  } finally {
    await proxy.stopAndCollectEvidence();
    await close(upstream.server);
    rmSync(audit.directory, { recursive: true, force: true });
  }
});

test('model egress proxy records and rejects auxiliary model paths before upstream access', async () => {
  let upstreamCalls = 0;
  const upstream = await listen((_request, response) => {
    upstreamCalls += 1;
    response.writeHead(500).end();
  });
  const audit = auditDirectory();
  const proxy = await startModelEgressProxy({
    upstreamBaseUrl: upstream.baseUrl,
    upstreamApiKey: UPSTREAM_TOKEN,
    clientToken: CLIENT_TOKEN,
    auditPath: audit.auditPath,
    allowInsecureLoopbackForTests: true,
  });

  try {
    const response = await fetch(proxy.baseUrl + 'embeddings', {
      method: 'POST',
      headers: { authorization: `Bearer ${proxy.clientToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'Qwen/qwen3.7-text-embedding-flash', input: 'PRIVATE_EMBEDDING_INPUT' }),
    });
    assert.equal(response.status, 403);
    assert.equal(upstreamCalls, 0);
    const evidence = await proxy.stopAndCollectEvidence();
    const result = verifyModelLockEvidence(evidence);
    assert.equal(result.valid, false);
    assert.ok(result.violations.includes('auxiliary_model_call_detected'));
    assert.ok(result.violations.includes('model_id_mismatch'));
    const artifact = readFileSync(audit.auditPath, 'utf8');
    assert.ok(!artifact.includes('PRIVATE_EMBEDDING_INPUT'));
    assert.ok(artifact.includes('Qwen/qwen3.7-text-embedding-flash'));
  } finally {
    await proxy.stopAndCollectEvidence();
    await close(upstream.server);
    rmSync(audit.directory, { recursive: true, force: true });
  }
});

test('model egress proxy rejects a mismatched upstream response before returning its body', async () => {
  let upstreamCalls = 0;
  const upstream = await listen((_request, response) => {
    upstreamCalls += 1;
    const result = JSON.stringify({ model: 'provider-fallback-model', choices: [{ message: { content: 'PRIVATE_FALLBACK_ANSWER' } }] });
    response.writeHead(200, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(result) });
    response.end(result);
  });
  const audit = auditDirectory();
  const proxy = await startModelEgressProxy({
    upstreamBaseUrl: upstream.baseUrl,
    upstreamApiKey: UPSTREAM_TOKEN,
    clientToken: CLIENT_TOKEN,
    auditPath: audit.auditPath,
    allowInsecureLoopbackForTests: true,
  });

  try {
    const response = await fetch(proxy.baseUrl + 'responses', {
      method: 'POST',
      headers: { authorization: `Bearer ${proxy.clientToken}`, 'content-type': 'application/json' },
      body: REQUEST_BODY,
    });
    assert.equal(response.status, 502);
    assert.ok(!(await response.text()).includes('PRIVATE_FALLBACK_ANSWER'));
    assert.equal(upstreamCalls, 1);
    const result = verifyModelLockEvidence(await proxy.stopAndCollectEvidence());
    assert.equal(result.valid, false);
    assert.ok(result.violations.includes('model_id_mismatch'));
    assert.equal(result.responseCount, 1);
  } finally {
    await proxy.stopAndCollectEvidence();
    await close(upstream.server);
    rmSync(audit.directory, { recursive: true, force: true });
  }
});

test('model egress proxy validates the first streaming response frame before exposing output', async () => {
  const upstream = await listen((_request, response) => {
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    response.write(`data: ${JSON.stringify({ type: 'response.created', response: { model: 'gpt-6.1-terra' } })}\n\n`);
    setTimeout(() => {
      response.write('data: {"type":"response.output_text.delta","delta":"PRIVATE_STREAMED_ANSWER"}\n\n');
      response.end('data: [DONE]\n\n');
    }, 5);
  });
  const audit = auditDirectory();
  const proxy = await startModelEgressProxy({
    upstreamBaseUrl: upstream.baseUrl,
    upstreamApiKey: UPSTREAM_TOKEN,
    clientToken: CLIENT_TOKEN,
    auditPath: audit.auditPath,
    allowInsecureLoopbackForTests: true,
  });

  try {
    const response = await fetch(proxy.baseUrl + 'responses', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${proxy.clientToken}`,
        'content-type': 'application/json',
        accept: 'text/event-stream',
      },
      body: JSON.stringify({ ...JSON.parse(REQUEST_BODY), stream: true }),
    });
    assert.equal(response.status, 200);
    assert.ok((await response.text()).includes('PRIVATE_STREAMED_ANSWER'));
    const evidence = await proxy.stopAndCollectEvidence();
    assert.equal(verifyModelLockEvidence(evidence).valid, true);
    assert.equal(evidence.length, 2);
    const artifact = readFileSync(audit.auditPath, 'utf8');
    assert.ok(!artifact.includes('PRIVATE_STREAMED_ANSWER'));
  } finally {
    await proxy.stopAndCollectEvidence();
    await close(upstream.server);
    rmSync(audit.directory, { recursive: true, force: true });
  }
});

test('model egress proxy validates upstream transport and local test exemption', async () => {
  const audit = auditDirectory();
  try {
    await assert.rejects(startModelEgressProxy({
      upstreamBaseUrl: 'http://model.example/v1/',
      upstreamApiKey: UPSTREAM_TOKEN,
      clientToken: CLIENT_TOKEN,
      auditPath: audit.auditPath,
      allowInsecureLoopbackForTests: true,
    }), /performance_egress_upstream_transport_invalid/u);
    await assert.rejects(startModelEgressProxy({
      upstreamBaseUrl: 'https://provider.example/v1/',
      upstreamApiKey: UPSTREAM_TOKEN,
      clientToken: CLIENT_TOKEN,
      auditPath: audit.auditPath,
    }), /performance_egress_provider_not_fixed/u);
    await assert.rejects(startModelEgressProxy({
      upstreamBaseUrl: 'https://api.openai.com/proxy/v1/',
      upstreamApiKey: UPSTREAM_TOKEN,
      clientToken: CLIENT_TOKEN,
      auditPath: audit.auditPath,
    }), /performance_egress_upstream_url_invalid/u);
  } finally {
    rmSync(audit.directory, { recursive: true, force: true });
  }
});

test('model egress proxy accepts only the fixed local 9Router endpoint', async () => {
  const audit = auditDirectory();
  let proxy: Awaited<ReturnType<typeof startModelEgressProxy>> | undefined;
  try {
    proxy = await startModelEgressProxy({
      upstreamBaseUrl: 'http://127.0.0.1:20128/v1/',
      upstreamApiKey: UPSTREAM_TOKEN,
      clientToken: CLIENT_TOKEN,
      auditPath: audit.auditPath,
      allowNineRouterUpstream: true,
    });
    assert.match(proxy.baseUrl, /^http:\/\/127\.0\.0\.1:\d+\/v1\/$/u);
    await assert.rejects(startModelEgressProxy({
      upstreamBaseUrl: 'http://127.0.0.1:20129/v1/',
      upstreamApiKey: UPSTREAM_TOKEN,
      clientToken: CLIENT_TOKEN,
      auditPath: join(audit.directory, 'invalid.jsonl'),
      allowNineRouterUpstream: true,
    }), /performance_egress_nine_router_endpoint_not_fixed/u);
  } finally {
    if (proxy) await proxy.stopAndCollectEvidence();
    rmSync(audit.directory, { recursive: true, force: true });
  }
});
