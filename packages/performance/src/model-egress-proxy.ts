import { randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { createPrivateJsonlWriter } from './private-jsonl.js';
import { performance } from 'node:perf_hooks';
import {
  extractModelId,
  extractReasoningLevel,
  REQUIRED_MODEL_ID,
  REQUIRED_REASONING_LEVEL,
  type ModelLockEvidence,
} from './model-lock.js';

const MAX_REQUEST_BYTES = 2 * 1024 * 1024;
const MAX_SSE_PREFACE_BYTES = 64 * 1024;
const MODEL_ROUTES = new Set(['/v1/chat/completions', '/v1/responses']);
const NINE_ROUTER_MODEL_ALIAS = 'cx/gpt-6.1-terra';

export interface ModelEgressProxyOptions {
  upstreamBaseUrl: string;
  upstreamApiKey: string;
  clientToken: string;
  auditPath: string;
  /** Only for local synthetic upstream tests. Never enable this for a model run. */
  allowInsecureLoopbackForTests?: boolean;
  /** Allows only the operator's local 9Router at 127.0.0.1:20128. */
  allowNineRouterUpstream?: boolean;
}

export interface ModelEgressProxy {
  baseUrl: string;
  clientToken: string;
  stopAndCollectEvidence: () => Promise<readonly ModelLockEvidence[]>;
}

function isLoopback(hostname: string): boolean {
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]';
}

function validateOptions(options: ModelEgressProxyOptions): URL {
  if (!options.upstreamApiKey || options.upstreamApiKey.length > 4096) {
    throw new Error('performance_egress_upstream_credential_invalid');
  }
  if (options.clientToken.length < 32 || options.clientToken.length > 256) {
    throw new Error('performance_egress_client_token_invalid');
  }
  let upstream: URL;
  try { upstream = new URL(options.upstreamBaseUrl); } catch {
    throw new Error('performance_egress_upstream_url_invalid');
  }
  const insecureTestUpstream = options.allowInsecureLoopbackForTests === true
    && upstream.protocol === 'http:' && isLoopback(upstream.hostname);
  const nineRouterUpstream = options.allowNineRouterUpstream === true;
  if (insecureTestUpstream && nineRouterUpstream) {
    throw new Error('performance_egress_upstream_route_ambiguous');
  }
  if (nineRouterUpstream && (upstream.protocol !== 'http:' || upstream.hostname !== '127.0.0.1'
    || upstream.port !== '20128' || !['/v1', '/v1/'].includes(upstream.pathname))) {
    throw new Error('performance_egress_nine_router_endpoint_not_fixed');
  }
  if (upstream.protocol !== 'https:' && !insecureTestUpstream) {
    if (!nineRouterUpstream) throw new Error('performance_egress_upstream_transport_invalid');
  }
  if (!insecureTestUpstream && !nineRouterUpstream && (upstream.hostname !== 'api.openai.com'
    || (upstream.port !== '' && upstream.port !== '443'))) {
    throw new Error('performance_egress_provider_not_fixed');
  }
  if (upstream.username || upstream.password || upstream.search || upstream.hash) {
    throw new Error('performance_egress_upstream_url_invalid');
  }
  if (upstream.pathname === '/v1') upstream.pathname = '/v1/';
  if (upstream.pathname !== '/v1/') throw new Error('performance_egress_upstream_url_invalid');
  return upstream;
}

function callKindForPath(path: string): ModelLockEvidence['callKind'] {
  const normalized = path.toLowerCase();
  if (normalized.includes('embedding')) return 'embedding';
  if (normalized.includes('rerank')) return 'reranker';
  if (normalized.includes('summary') || normalized.includes('summar')) return 'summary';
  if (normalized.includes('compact')) return 'compaction';
  if (MODEL_ROUTES.has(path)) return 'primary';
  return 'other';
}

function writeJson(response: ServerResponse, status: number, value: unknown): void {
  if (response.headersSent) {
    response.destroy();
    return;
  }
  const body = JSON.stringify(value);
  response.writeHead(status, {
    'content-type': 'application/json',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
  });
  response.end(body);
}

function readRequestBody(request: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let bytes = 0;
    request.on('data', (chunk: Buffer | string) => {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      bytes += buffer.length;
      if (bytes > MAX_REQUEST_BYTES) {
        reject(new Error('performance_egress_request_too_large'));
        request.destroy();
        return;
      }
      chunks.push(buffer);
    });
    request.once('end', () => resolve(Buffer.concat(chunks)));
    request.once('error', reject);
  });
}

function responseModelId(body: Uint8Array): string {
  try { return extractModelId(JSON.parse(Buffer.from(body).toString('utf8')) as unknown); } catch { return ''; }
}

function sseModelId(text: string): string {
  for (const line of text.split(/\r?\n/u)) {
    if (!line.startsWith('data:')) continue;
    const data = line.slice(5).trim();
    if (!data || data === '[DONE]') continue;
    try {
      const model = extractModelId(JSON.parse(data) as unknown);
      if (model) return model;
    } catch { /* An incomplete/non-JSON event cannot provide model evidence. */ }
  }
  return '';
}

async function proxySseResponse(
  upstreamResponse: Response,
  clientResponse: ServerResponse,
  onComplete: (modelId: string) => void,
): Promise<void> {
  const reader = upstreamResponse.body?.getReader();
  if (!reader) throw new Error('performance_egress_upstream_body_missing');

  const preface: Uint8Array[] = [];
  let prefaceBytes = 0;
  let pendingText = '';
  let actualModel = '';
  while (!actualModel && prefaceBytes <= MAX_SSE_PREFACE_BYTES) {
    const item = await reader.read();
    if (item.done) break;
    const chunk = item.value;
    preface.push(chunk);
    prefaceBytes += chunk.byteLength;
    pendingText += Buffer.from(chunk).toString('utf8');
    actualModel = sseModelId(pendingText);
  }

  if (actualModel !== REQUIRED_MODEL_ID) {
    onComplete(actualModel);
    await reader.cancel().catch(() => undefined);
    throw new Error(actualModel ? 'performance_egress_upstream_model_mismatch'
      : 'performance_egress_upstream_model_evidence_missing');
  }

  clientResponse.writeHead(upstreamResponse.status, {
    'content-type': upstreamResponse.headers.get('content-type') ?? 'text/event-stream',
    'cache-control': 'no-cache, no-transform',
    connection: 'keep-alive',
  });
  for (const chunk of preface) clientResponse.write(Buffer.from(chunk));

  try {
    while (true) {
      const item = await reader.read();
      if (item.done) break;
      if (!clientResponse.write(Buffer.from(item.value))) {
        await new Promise<void>(resolve => clientResponse.once('drain', resolve));
      }
    }
  } catch {
    clientResponse.destroy();
    throw new Error('performance_egress_upstream_stream_failed');
  }
  clientResponse.end();
  onComplete(actualModel);
}

async function proxyJsonResponse(
  upstreamResponse: Response,
  clientResponse: ServerResponse,
  onComplete: (modelId: string) => void,
): Promise<void> {
  const body = new Uint8Array(await upstreamResponse.arrayBuffer());
  const actualModel = responseModelId(body);
  onComplete(actualModel);
  if (actualModel !== REQUIRED_MODEL_ID) {
    throw new Error(actualModel ? 'performance_egress_upstream_model_mismatch'
      : 'performance_egress_upstream_model_evidence_missing');
  }
  clientResponse.writeHead(upstreamResponse.status, {
    'content-type': upstreamResponse.headers.get('content-type') ?? 'application/json',
    'content-length': body.byteLength,
    'cache-control': 'no-store',
  });
  clientResponse.end(Buffer.from(body));
}

async function handleRequest(
  request: IncomingMessage,
  response: ServerResponse,
  options: ModelEgressProxyOptions,
  upstreamBase: URL,
  writeEvidence: ((event: ModelLockEvidence) => void) & { snapshot: () => readonly ModelLockEvidence[] },
): Promise<void> {
  if (request.socket.remoteAddress !== '127.0.0.1' && request.socket.remoteAddress !== '::1'
    && request.socket.remoteAddress !== '::ffff:127.0.0.1') {
    writeJson(response, 403, { error: 'egress_client_not_loopback' });
    return;
  }
  if (request.headers.authorization !== `Bearer ${options.clientToken}`) {
    writeJson(response, 401, { error: 'egress_client_unauthorized' });
    return;
  }

  if (request.method === 'GET' && request.url === '/__audit/ready') {
    writeJson(response, 200, { ready: true, modelId: REQUIRED_MODEL_ID, reasoningLevel: REQUIRED_REASONING_LEVEL });
    return;
  }
  if (request.method === 'GET' && request.url === '/__audit/evidence') {
    writeJson(response, 200, { evidence: writeEvidence.snapshot() });
    return;
  }

  let body: Buffer;
  try { body = await readRequestBody(request); } catch {
    if (!response.headersSent && !response.destroyed) writeJson(response, 413, { error: 'egress_request_rejected' });
    return;
  }

  let parsed: unknown;
  try { parsed = JSON.parse(body.toString('utf8')) as unknown; } catch { parsed = undefined; }
  const path = request.url ?? '';
  const requestId = randomUUID();
  const modelId = extractModelId(parsed);
  const reasoningLevel = extractReasoningLevel(parsed);
  const callKind = callKindForPath(path);
  const requestEvidence: ModelLockEvidence = {
    schema: 'amadeus-model-lock-evidence/v1',
    event: 'model_request',
    source: 'outbound_request',
    requestId,
    modelId,
    ...(options.allowNineRouterUpstream ? { routedModelId: NINE_ROUTER_MODEL_ALIAS } : {}),
    reasoningLevel,
    callKind,
    fallback: false,
  };
  writeEvidence(requestEvidence);

  if (request.method !== 'POST' || !MODEL_ROUTES.has(path) || callKind !== 'primary'
    || modelId !== REQUIRED_MODEL_ID || reasoningLevel !== REQUIRED_REASONING_LEVEL) {
    writeJson(response, 403, { error: 'egress_model_request_rejected' });
    return;
  }

  const upstreamUrl = new URL(path.slice('/v1/'.length), upstreamBase);
  let upstreamBody = body;
  if (options.allowNineRouterUpstream) {
    try {
      const routed = JSON.parse(body.toString('utf8')) as Record<string, unknown>;
      upstreamBody = Buffer.from(JSON.stringify({ ...routed, model: NINE_ROUTER_MODEL_ALIAS }));
    } catch {
      writeJson(response, 400, { error: 'egress_request_rejected' });
      return;
    }
  }
  let upstreamResponse: Response;
  const upstreamStartedAt = performance.now();
  try {
    upstreamResponse = await fetch(upstreamUrl, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${options.upstreamApiKey}`,
        'content-type': 'application/json',
        accept: request.headers.accept === 'text/event-stream' ? 'text/event-stream' : 'application/json',
      },
      body: new Uint8Array(upstreamBody),
      redirect: 'error',
      signal: AbortSignal.timeout(300_000),
    });
  } catch {
    writeJson(response, 502, { error: 'egress_upstream_request_failed' });
    return;
  }

  const complete = (actualModelId: string) => writeEvidence({
    ...requestEvidence,
    event: 'model_response',
    source: 'upstream_response',
    modelId: actualModelId,
    upstreamDurationMs: Math.max(0, performance.now() - upstreamStartedAt),
  });
  try {
    if ((upstreamResponse.headers.get('content-type') ?? '').toLowerCase().includes('text/event-stream')) {
      await proxySseResponse(upstreamResponse, response, complete);
    } else {
      await proxyJsonResponse(upstreamResponse, response, complete);
    }
  } catch (error) {
    if (!response.headersSent && !response.destroyed) {
      const category = error instanceof Error && error.message === 'performance_egress_upstream_model_mismatch'
        ? 'egress_upstream_model_mismatch' : 'egress_upstream_model_evidence_invalid';
      writeJson(response, 502, { error: category });
    } else {
      response.destroy();
    }
  }
}

export async function startModelEgressProxy(options: ModelEgressProxyOptions): Promise<ModelEgressProxy> {
  const upstreamBase = validateOptions(options);
  const auditWriter = createPrivateJsonlWriter<ModelLockEvidence>(options.auditPath, 'model_audit');
  const evidence: ModelLockEvidence[] = [];
  const writeEvidence = Object.assign((event: ModelLockEvidence) => {
    evidence.push(event);
    auditWriter.write(event);
  }, { snapshot: () => [...evidence] });
  let closed = false;
  const server: Server = createServer((request, response) => {
    void handleRequest(request, response, options, upstreamBase, writeEvidence).catch(() => {
      if (!response.headersSent && !response.destroyed) {
        writeJson(response, 502, { error: 'egress_audit_failed' });
      } else {
        response.destroy();
      }
    });
  });

  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => {
        server.removeListener('error', reject);
        resolve();
      });
    });
  } catch (error) {
    auditWriter.close();
    throw error;
  }
  const address = server.address();
  if (!address || typeof address === 'string') {
    auditWriter.close();
    throw new Error('performance_egress_listen_failed');
  }
  const baseUrl = `http://127.0.0.1:${address.port}/v1/`;

  return {
    baseUrl,
    clientToken: options.clientToken,
    stopAndCollectEvidence: async () => {
      if (closed) return evidence;
      closed = true;
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
      auditWriter.close();
      return evidence;
    },
  };
}
