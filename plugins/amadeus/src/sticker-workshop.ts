import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { dirname, join } from 'node:path';
import type { OpenClawPluginApi } from 'openclaw/plugin-sdk/core';
import { getChannelRuntimeContext } from 'openclaw/plugin-sdk/channel-runtime-context';
import { configFor, ownerRouting } from './config.js';
import { ownerDigits } from './dm-digest.js';
import { mainLabGroup } from './lab-events.js';
import { StickerAlbum, discoverStickerAlbums } from './sticker-album.js';
import { preparePack, type StickerPack } from './sticker-pack.js';
import {
  mainPublication,
  publishSingleSticker,
  publishStickers,
  type PublishCaptionMode,
} from './sticker-publication.js';

export const INTERNAL_PUBLISH_PATH = '/amadeus/internal/sticker-publish';
const MAX_PACK_SIZE = 30;
const MAX_BODY_BYTES = 128 * 1024;

type OwnerPackSender = {
  assertSendReady(to: string): Promise<void>;
  sendOwnerStickerPack?(to: string, pack: StickerPack, messageId: string): Promise<{ messageId: string; providerAccepted: boolean; delivered: boolean }>;
  sendOwnerSingleSticker?(to: string, bytes: Buffer, options: { messageId: string }): Promise<{ messageId?: string; providerAccepted?: boolean }>;
};

function sha256(value: string): Buffer {
  return createHash('sha256').update(value).digest();
}

function safeEqual(a: string, b: string): boolean {
  return timingSafeEqual(sha256(a), sha256(b));
}

export function ensureTokenFile(path: string, bytes = 24): string {
  if (existsSync(path)) {
    const existing = readFileSync(path, 'utf8').trim();
    if (existing.length >= 24) return existing;
  }
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const token = randomBytes(bytes).toString('hex');
  writeFileSync(path, token + '\n', { mode: 0o600 });
  return token;
}

export function readOptionalToken(path: string): string | undefined {
  if (!existsSync(path)) return undefined;
  const val = readFileSync(path, 'utf8').trim();
  return val.length >= 16 ? val : undefined;
}

export function setOptionalToken(path: string, token?: string): string {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const value = token && token.trim().length >= 16 ? token.trim() : randomBytes(16).toString('hex');
  writeFileSync(path, value + '\n', { mode: 0o600 });
  return value;
}

function isPrivateOrLoopback(remoteAddress: string | undefined): boolean {
  if (!remoteAddress) return false;
  const addr = remoteAddress.startsWith('::ffff:') ? remoteAddress.slice(7) : remoteAddress;
  if (addr === '::1' || addr === '127.0.0.1') return true;
  if (addr.startsWith('10.') || addr.startsWith('192.168.')) return true;
  const m = /^172\.(\d+)\./u.exec(addr);
  if (m) {
    const second = Number(m[1]);
    return second >= 16 && second <= 31;
  }
  return false;
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > MAX_BODY_BYTES) throw Error('payload_too_large');
    chunks.push(buf);
  }
  const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw Error('invalid_json');
  return parsed as Record<string, unknown>;
}

function sendJson(res: ServerResponse, status: number, body: unknown) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.end(JSON.stringify(body));
}

export type InternalBridgeDeps = {
  lifeFile: () => string;
  mainGroup: () => string | undefined;
  ownerDigits: () => Promise<string | undefined>;
  ownerSender: () => OwnerPackSender | undefined;
  publishToMain: (input: {
    key: string;
    cards: { bytes: Buffer; description: string }[];
    name: string;
    captionMode: PublishCaptionMode;
    customCaption?: string;
  }) => Promise<{ name: string; caption: string; messageId: string; delivered: boolean } | undefined>;
  publishSingleToMain: (input: {
    key: string;
    bytes: Buffer;
  }) => Promise<{ messageId: string; providerAccepted: boolean } | undefined>;
  prepare?: typeof preparePack;
};

export function createInternalPublishHandler(deps: InternalBridgeDeps) {
  const prepare = deps.prepare ?? preparePack;

  return async function handleInternalPublish(req: IncomingMessage, res: ServerResponse): Promise<boolean> {
    if (req.url !== INTERNAL_PUBLISH_PATH) return false;
    if (!isPrivateOrLoopback(req.socket.remoteAddress)) {
      sendJson(res, 403, { error: 'internal_only' });
      return true;
    }
    if ((req.method ?? 'GET').toUpperCase() !== 'POST') {
      sendJson(res, 405, { error: 'method_not_allowed' });
      return true;
    }
    const bridgeToken = ensureTokenFile(join(dirname(deps.lifeFile()), 'sticker-workshop-bridge.token'), 32);
    const auth = req.headers.authorization;
    if (typeof auth !== 'string' || !safeEqual(auth, `Bearer ${bridgeToken}`)) {
      sendJson(res, 401, { error: 'unauthorized' });
      return true;
    }

    let body: Record<string, unknown>;
    try { body = await readJson(req); }
    catch { sendJson(res, 400, { error: 'invalid_json' }); return true; }

    const target = body.target === 'owner_preview' ? 'owner_preview' : body.target === 'main_group' ? 'main_group' : undefined;
    const albumKey = typeof body.albumKey === 'string' && /^[0-9a-f]{16}$/u.test(body.albumKey) ? body.albumKey : undefined;
    const ids = Array.isArray(body.ids)
      ? [...new Set(body.ids.filter((x): x is string => typeof x === 'string' && /^[0-9a-f]{8}$/u.test(x)))]
      : [];
    const name = typeof body.name === 'string' ? body.name.trim() : '';
    const captionMode: PublishCaptionMode = body.captionMode === 'custom'
      ? 'custom' : body.captionMode === 'none' ? 'none' : 'mayuri';
    const customCaption = typeof body.caption === 'string' ? body.caption.trim() : undefined;

    if (!target || !albumKey || ids.length < 1 || ids.length > MAX_PACK_SIZE) {
      sendJson(res, 400, { error: 'invalid_request' });
      return true;
    }
    if (ids.length >= 2 && ([...name].length < 2 || [...name].length > 20)) {
      sendJson(res, 400, { error: 'invalid_pack_name' });
      return true;
    }

    const main = deps.mainGroup();
    const albums = discoverStickerAlbums(deps.lifeFile(), main ? [{ scope: main, label: '主群', isMain: true }] : []);
    const summary = albums.find((a) => a.key === albumKey);
    if (!summary) { sendJson(res, 404, { error: 'album_not_found' }); return true; }

    const album = StickerAlbum.fromFile(summary.file);
    const metaMap = new Map(album.listDetailed().map((item) => [item.id, item]));
    const cards: { bytes: Buffer; description: string }[] = [];
    for (const id of ids) {
      const bytes = album.take(id);
      const meta = metaMap.get(id);
      if (!bytes || !meta) { sendJson(res, 404, { error: 'sticker_not_found' }); return true; }
      cards.push({ bytes, description: meta.description });
    }

    // Fresh UUID per publish guarantees a brand-new stickerPackId every time.
    const uniqueKey = 'ws-' + randomUUID().replace(/-/g, '');
    try {
      if (target === 'owner_preview') {
        const digits = await deps.ownerDigits();
        const sender = deps.ownerSender();
        if (!digits || !sender) { sendJson(res, 503, { error: 'owner_unavailable' }); return true; }
        const jid = digits + '@s.whatsapp.net';
        await sender.assertSendReady(jid);
        if (cards.length === 1) {
          if (!sender.sendOwnerSingleSticker) { sendJson(res, 503, { error: 'owner_unavailable' }); return true; }
          const msgId = createHash('sha256').update('ws-single:' + uniqueKey).digest('hex').slice(0, 32).toUpperCase();
          const receipt = await sender.sendOwnerSingleSticker(jid, cards[0]!.bytes, { messageId: msgId });
          if (receipt?.providerAccepted !== true) { sendJson(res, 502, { error: 'missing_receipt' }); return true; }
          sendJson(res, 200, { target, count: 1, messageId: msgId, delivered: true });
          return true;
        }
        if (!sender.sendOwnerStickerPack) { sendJson(res, 503, { error: 'owner_unavailable' }); return true; }
        const packId = createHash('sha256').update('ws-pack:' + uniqueKey).digest('hex').slice(0, 32).toUpperCase();
        const pack = await prepare(name, packId, cards.map((c) => c.bytes.toString('base64')));
        const receipt = await sender.sendOwnerStickerPack(jid, pack, packId);
        if (receipt?.providerAccepted !== true) { sendJson(res, 502, { error: 'missing_receipt' }); return true; }
        sendJson(res, 200, { target, name, count: cards.length, messageId: packId, stickerPackId: packId, delivered: receipt.delivered === true });
        return true;
      }

      if (cards.length === 1) {
        const sent = await deps.publishSingleToMain({ key: uniqueKey, bytes: cards[0]!.bytes });
        if (!sent) { sendJson(res, 503, { error: 'publisher_unavailable' }); return true; }
        sendJson(res, 200, { target, count: 1, messageId: sent.messageId, delivered: true });
        return true;
      }

      const result = await deps.publishToMain({
        key: uniqueKey,
        cards,
        name,
        captionMode,
        ...(customCaption !== undefined ? { customCaption } : {}),
      });
      if (!result) { sendJson(res, 503, { error: 'publisher_unavailable' }); return true; }
      sendJson(res, 200, {
        target,
        name: result.name,
        caption: result.caption,
        count: cards.length,
        messageId: result.messageId,
        stickerPackId: result.messageId,
        delivered: result.delivered,
      });
    } catch (err) {
      const reason = err instanceof Error ? err.message : 'publish_failed';
      sendJson(res, /^(invalid_|empty_)/.test(reason) ? 400 : 502, { error: reason });
    }
    return true;
  };
}

export function registerStickerWorkshop(api: OpenClawPluginApi) {
  const owner = async () => ownerRouting(api).ownerWhatsappAccountId === 'secondary' ? ownerDigits(api) : undefined;
  const ownerSender = () => (getChannelRuntimeContext({
    channelRuntime: api.runtime.channel, channelId: 'whatsapp', accountId: 'secondary', capability: 'connection-controller',
  }) as { getActiveListener(): OwnerPackSender | undefined } | undefined)?.getActiveListener();

  const handler = createInternalPublishHandler({
    lifeFile: () => configFor(api).labLifeStateFile,
    mainGroup: () => mainLabGroup(configFor(api).labChatterGroupTargetFile),
    ownerDigits: owner,
    ownerSender,
    publishToMain: async ({ key, cards, name, captionMode, customCaption }) => {
      const group = mainLabGroup(configFor(api).labChatterGroupTargetFile);
      if (!group) throw Error('publisher_unavailable');
      const job = mainPublication(api, group, key, () => true);
      return publishStickers(job, cards, name, {
        captionMode,
        ...(customCaption !== undefined ? { customCaption } : {}),
      });
    },
    publishSingleToMain: async ({ key, bytes }) => {
      const group = mainLabGroup(configFor(api).labChatterGroupTargetFile);
      if (!group) throw Error('publisher_unavailable');
      const job = mainPublication(api, group, key, () => true);
      return publishSingleSticker(job, bytes);
    },
  });

  if (typeof api.registerHttpRoute === 'function') {
    api.registerHttpRoute({
      path: INTERNAL_PUBLISH_PATH,
      match: 'exact',
      auth: 'plugin',
      handler,
    });
  }

  api.registerGatewayMethod('amadeus.sticker.workshop.status', async ({ params, respond }) => {
    try {
      const dir = dirname(configFor(api).labLifeStateFile);
      const adminToken = ensureTokenFile(join(dir, 'sticker-workshop-admin.token'), 24);
      ensureTokenFile(join(dir, 'sticker-workshop-bridge.token'), 32);
      const memberPath = join(dir, 'sticker-workshop-member.token');
      let memberToken = readOptionalToken(memberPath);
      if (params?.enableMember === true && !memberToken) {
        memberToken = setOptionalToken(memberPath);
      } else if (params?.rotateMember === true) {
        memberToken = setOptionalToken(memberPath);
      }
      respond(true, {
        adminToken,
        memberEnabled: Boolean(memberToken),
        ...(memberToken ? { memberToken } : {}),
      });
    } catch {
      respond(false, undefined, { code: 'UNAVAILABLE', message: 'workshop_status_failed' });
    }
  }, { scope: 'operator.admin' });
}
