import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { OpenClawPluginApi } from 'openclaw/plugin-sdk/core';
import { decodeAgentReply } from '../../delivery-decoder.js';
import { envelopePlainText } from '../../delivery-envelope.js';
import { readPrivateToken } from './protocol.js';

export const localPath = '/api/plugins/amadeus/habitat-local';
export const localSender = 'amadeus-habitat-local';
export const localAccount = 'habitat-local';
export const localChannel = 'webchat';
const localPolicyKey = `channel:${localChannel}:${localSender}`;
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/iu;
const maxInputBytes = 4096;
const maxReplyChars = 3000;
const cacheLifetimeMs = 5 * 60_000;
const maxCacheEntries = 128;
const maxConcurrent = 4;
const loopbackAddresses = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);

type LocalInput = { requestId: string; conversationId: string; text: string };
export type LocalTurn = { sessionKey: string; messageId: string; runId: string; text: string };
type LocalResult = { httpStatus: number; body: { status: 'ok'; text: string } | { status: 'error'; reason: string } };
type CacheEntry = { digest: string; expires: number; result: Promise<LocalResult> };
type Admit = (turn: LocalTurn) => Promise<{ tools: string[]; close: () => void }>;

function digest(value: string): Buffer {
  return createHash('sha256').update(value).digest();
}

function errorResponse(httpStatus: number, reason: string): LocalResult {
  return { httpStatus, body: { status: 'error', reason } };
}

function send(response: ServerResponse, { httpStatus, body }: LocalResult): void {
  if (response.destroyed) return;
  response.writeHead(httpStatus, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  response.end(JSON.stringify(body));
}

async function inputFrom(request: IncomingMessage): Promise<LocalInput | undefined> {
  if (!/^application\/json(?:\s*;|$)/iu.test(request.headers['content-type'] ?? '')
    || Number(request.headers['content-length']) > maxInputBytes) return;
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of request) {
    const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    bytes += data.length;
    if (bytes > maxInputBytes) return;
    chunks.push(data);
  }
  const value: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  if (!value || typeof value !== 'object' || Array.isArray(value)) return;
  const fields = value as Record<string, unknown>;
  if (Object.keys(fields).length !== 3 || typeof fields.requestId !== 'string' || !uuid.test(fields.requestId)
    || typeof fields.conversationId !== 'string' || !uuid.test(fields.conversationId) || typeof fields.text !== 'string') return;
  const text = fields.text.trim();
  if (!text || text.length > 2000 || text.startsWith('/') || /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/u.test(text)) return;
  return { requestId: fields.requestId.toLowerCase(), conversationId: fields.conversationId.toLowerCase(), text };
}

async function dispatch(api: OpenClawPluginApi, turn: LocalTurn, tools: string[]): Promise<LocalResult> {
  let reply: string | undefined;
  const channel = api.runtime.channel.reply;
  const cfg = {
    ...api.config,
    tools: {
      ...api.config.tools,
      toolsBySender: { ...api.config.tools?.toolsBySender, [localPolicyKey]: { allow: tools } },
    },
  };
  await channel.dispatchReplyWithBufferedBlockDispatcher({
    cfg,
    ctx: {
      Body: turn.text,
      RawBody: turn.text,
      BodyForAgent: turn.text,
      CommandAuthorized: false,
      From: localSender,
      To: localSender,
      SenderId: localSender,
      SenderName: 'M204 Habitat',
      AccountId: localAccount,
      AgentId: 'main',
      ChatType: 'direct',
      SessionKey: turn.sessionKey,
      MessageSid: turn.messageId,
      MessageSidFull: turn.messageId,
      Provider: localChannel,
      Surface: localChannel,
      InputProvenance: { kind: 'external_user' },
    },
    toolsAllow: tools,
    replyOptions: {
      runId: turn.runId,
      abortSignal: AbortSignal.timeout(75_000),
      disableBlockStreaming: true,
      suppressToolProgressMessages: true,
      suppressDefaultToolProgressMessages: true,
      suppressTyping: true,
    },
    dispatcherOptions: {
      deliver: async (payload, info) => {
        if (info.kind !== 'final' || payload.isError || typeof payload.text !== 'string') return;
        const decoded = decodeAgentReply({
          runId: turn.runId, sessionKey: turn.sessionKey, channel: localChannel, origin: 'external_user',
        }, payload.text);
        reply = envelopePlainText(decoded.envelope)?.slice(0, maxReplyChars);
      },
    },
  });
  return reply ? { httpStatus: 200, body: { status: 'ok', text: reply } } : errorResponse(502, 'reply_unavailable');
}

export function registerHabitatLocalIngress(api: OpenClawPluginApi, localTokenFile: string, serviceTokenFile: string, admit: Admit): void {
  const requests = new Map<string, CacheEntry>();
  const active = new Set<string>();
  api.registerHttpRoute({
    path: localPath,
    match: 'exact',
    auth: 'plugin',
    handler: async (request, response) => {
      if (!request.socket.remoteAddress || !loopbackAddresses.has(request.socket.remoteAddress)) {
        send(response, errorResponse(403, 'loopback_required'));
        return;
      }
      if (request.method !== 'POST' || request.url !== localPath) {
        send(response, errorResponse(405, 'method_not_allowed'));
        return;
      }
      const authorization = request.headers.authorization;
      const [localToken, serviceToken] = await Promise.all([
        readPrivateToken(localTokenFile).catch(() => undefined),
        readPrivateToken(serviceTokenFile).catch(() => undefined),
      ]);
      if (!localToken || !serviceToken || timingSafeEqual(digest(localToken), digest(serviceToken))) {
        send(response, errorResponse(503, 'local_ingress_unavailable'));
        return;
      }
      if (typeof authorization !== 'string' || !timingSafeEqual(digest(`Bearer ${localToken}`), digest(authorization))) {
        send(response, errorResponse(401, 'unauthorized'));
        return;
      }

      const input = await inputFrom(request).catch(() => undefined);
      if (!input) {
        send(response, errorResponse(400, 'invalid_input'));
        return;
      }
      const sessionKey = `agent:main:${localChannel}:${localAccount}:direct:${digest(input.conversationId).toString('hex').slice(0, 24)}`;
      const bodyDigest = digest(JSON.stringify(input)).toString('hex');
      for (const [id, entry] of requests) if (entry.expires <= Date.now()) requests.delete(id);
      const existing = requests.get(input.requestId);
      if (existing) {
        const result = existing.digest === bodyDigest ? await existing.result : errorResponse(409, 'request_id_conflict');
        send(response, result);
        return;
      }
      if (active.size >= maxConcurrent || active.has(sessionKey)) {
        send(response, errorResponse(429, 'local_ingress_busy'));
        return;
      }
      active.add(sessionKey);
      const turn = { sessionKey, messageId: input.requestId, runId: randomUUID(), text: input.text };
      const result = admit(turn).then(async (admission) => {
        try {
          return await dispatch(api, turn, admission.tools);
        } finally {
          admission.close();
        }
      }).catch(() => errorResponse(502, 'reply_unavailable')).finally(() => {
        active.delete(sessionKey);
      });
      requests.set(input.requestId, { digest: bodyDigest, expires: Date.now() + cacheLifetimeMs, result });
      if (requests.size > maxCacheEntries) requests.delete(requests.keys().next().value!);
      send(response, await result);
    },
  });
}
