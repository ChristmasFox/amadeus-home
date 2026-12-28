import { execFile } from 'node:child_process';
import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { dirname, join } from 'node:path';
import type { OpenClawPluginApi } from 'openclaw/plugin-sdk/core';
import { getChannelRuntimeContext } from 'openclaw/plugin-sdk/channel-runtime-context';
import { configFor, ownerRouting } from './config.js';
import { ownerDigits } from './dm-digest.js';
import { mainLabGroup } from './lab-events.js';
import {
  StickerAlbum,
  discoverStickerAlbums,
  type AlbumSummary,
  type StickerSource,
} from './sticker-album.js';
import { preparePack, type StickerPack } from './sticker-pack.js';
import {
  mainPublication,
  publishSingleSticker,
  publishStickers,
  type PublishCaptionMode,
} from './sticker-publication.js';
import { renderSticker } from './sticker-render.js';
import { validateAnimatedSticker, validateStaticSticker } from './animated-sticker.js';
import { renderWorkshopHtml } from './sticker-workshop-ui.js';

export const WORKSHOP_PREFIX = '/amadeus/sticker-workshop';
const COOKIE_NAME = 'amadeus_sw_session';
const MAX_JSON_BODY = 24 * 1024 * 1024;
const MAX_UPLOAD_BYTES = 16 * 1024 * 1024;
const MAX_PACK_SIZE = 30;
const SESSION_TTL_MS = 30 * 24 * 3_600_000;
const LOGIN_WINDOW_MS = 15 * 60_000;
const LOGIN_MAX_FAILS = 10;
const MEMBER_PUBLISH_WINDOW_MS = 10 * 60_000;
const MEMBER_PUBLISH_MAX = 3;

export type WorkshopRole = 'admin' | 'member';

type OwnerPackSender = {
  assertSendReady(to: string): Promise<void>;
  sendOwnerStickerPack?(to: string, pack: StickerPack, messageId: string): Promise<{ messageId: string; providerAccepted: boolean; delivered: boolean }>;
  sendOwnerSingleSticker?(to: string, bytes: Buffer, options: { messageId: string }): Promise<{ messageId?: string; providerAccepted?: boolean }>;
};

const convertScript = String.raw`
import io, json, sys
from PIL import Image, ImageSequence

raw = sys.stdin.buffer.read()
im = Image.open(io.BytesIO(raw))
n_frames = getattr(im, "n_frames", 1)

def fit_frame(frame):
    rgba = frame.convert("RGBA")
    w, h = rgba.size
    if w <= 0 or h <= 0:
        raise ValueError("empty_image")
    scale = min(512 / w, 512 / h)
    nw = max(1, min(512, round(w * scale)))
    nh = max(1, min(512, round(h * scale)))
    resized = rgba.resize((nw, nh), Image.Resampling.LANCZOS)
    canvas = Image.new("RGBA", (512, 512), (0, 0, 0, 0))
    canvas.alpha_composite(resized, ((512 - nw) // 2, (512 - nh) // 2))
    return canvas

if n_frames <= 1:
    canvas = fit_frame(im)
    for quality in (100, 90, 80, 70, 55, 40, 28):
        out = io.BytesIO()
        canvas.save(out, format="WEBP", lossless=(quality == 100), quality=quality, method=6)
        data = out.getvalue()
        if len(data) <= 100000:
            sys.stdout.buffer.write(b"S" + data)
            sys.exit(0)
    raise ValueError("static_too_large")

frames = []
durations = []
step = max(1, (n_frames + 149) // 150)
total = 0
for idx, frame in enumerate(ImageSequence.Iterator(im)):
    if idx % step != 0:
        continue
    dur = int(frame.info.get("duration", im.info.get("duration", 80)) or 80) * step
    dur = max(20, min(1000, dur))
    if total + dur > 10000 and len(frames) >= 2:
        break
    frames.append(fit_frame(frame))
    durations.append(dur)
    total += dur

if len(frames) < 2:
    canvas = frames[0] if frames else fit_frame(im)
    for quality in (100, 90, 80, 70, 55, 40, 28):
        out = io.BytesIO()
        canvas.save(out, format="WEBP", lossless=(quality == 100), quality=quality, method=6)
        data = out.getvalue()
        if len(data) <= 100000:
            sys.stdout.buffer.write(b"S" + data)
            sys.exit(0)
    raise ValueError("static_too_large")

for quality in (80, 65, 50, 38, 28, 20):
    out = io.BytesIO()
    frames[0].save(
        out,
        format="WEBP",
        save_all=True,
        append_images=frames[1:],
        duration=durations,
        loop=0,
        quality=quality,
        method=4,
    )
    data = out.getvalue()
    if len(data) <= 500000:
        sys.stdout.buffer.write(b"A" + data)
        sys.exit(0)
raise ValueError("animated_too_large")
`;

export async function convertUploadToSticker(
  raw: Buffer,
  options: { removeBackground?: boolean; render?: typeof renderSticker } = {},
  signal: AbortSignal = AbortSignal.timeout(45_000),
): Promise<{ bytes: Buffer; animated: boolean }> {
  if (!raw.length || raw.length > MAX_UPLOAD_BYTES) throw Error('invalid_upload_size');
  const isWebp = raw.length >= 12 && raw.toString('latin1', 0, 4) === 'RIFF' && raw.toString('latin1', 8, 12) === 'WEBP';
  if (isWebp && !options.removeBackground) {
    try {
      await validateStaticSticker(raw);
      return { bytes: raw, animated: false };
    } catch {
      try {
        await validateAnimatedSticker(raw);
        return { bytes: raw, animated: true };
      } catch {
        // Fall through to normalize dimensions / compression.
      }
    }
  }
  if (options.removeBackground) {
    const rendered = await (options.render ?? renderSticker)(raw, { keepBackground: false }, signal);
    await validateStaticSticker(rendered);
    return { bytes: rendered, animated: false };
  }
  const converted = await new Promise<{ bytes: Buffer; animated: boolean }>((resolve, reject) => {
    const child = execFile('/usr/bin/python3', ['-I', '-c', convertScript], {
      timeout: 30_000,
      maxBuffer: 2 * 1024 * 1024,
      encoding: 'buffer',
      env: { PATH: '/usr/bin:/bin' },
    }, (error, stdout) => {
      if (error || !Buffer.isBuffer(stdout) || stdout.length < 2) return reject(Error('convert_failed'));
      const tag = stdout.toString('ascii', 0, 1);
      const bytes = stdout.subarray(1);
      if (tag === 'S') resolve({ bytes, animated: false });
      else if (tag === 'A') resolve({ bytes, animated: true });
      else reject(Error('convert_failed'));
    });
    child.stdin!.on('error', () => reject(Error('convert_failed')));
    child.stdin!.end(raw);
  });
  if (converted.animated) await validateAnimatedSticker(converted.bytes);
  else await validateStaticSticker(converted.bytes);
  return converted;
}

function sha256(value: string): Buffer {
  return createHash('sha256').update(value).digest();
}

function safeEqual(a: string, b: string): boolean {
  return timingSafeEqual(sha256(a), sha256(b));
}

export function ensureWorkshopAdminToken(lifeFile: string): string {
  const dir = dirname(lifeFile);
  const path = join(dir, 'sticker-workshop-admin.token');
  if (existsSync(path)) {
    const existing = readFileSync(path, 'utf8').trim();
    if (existing.length >= 24) return existing;
  }
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const token = randomBytes(24).toString('hex');
  writeFileSync(path, token + '\n', { mode: 0o600 });
  return token;
}

export function readWorkshopMemberToken(lifeFile: string): string | undefined {
  const path = join(dirname(lifeFile), 'sticker-workshop-member.token');
  if (!existsSync(path)) return undefined;
  const value = readFileSync(path, 'utf8').trim();
  return value.length >= 16 ? value : undefined;
}

export function setWorkshopMemberToken(lifeFile: string, token?: string): string {
  const dir = dirname(lifeFile);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const value = token && token.trim().length >= 16 ? token.trim() : randomBytes(16).toString('hex');
  writeFileSync(join(dir, 'sticker-workshop-member.token'), value + '\n', { mode: 0o600 });
  return value;
}

function signSession(role: WorkshopRole, exp: number, secret: string): string {
  const payload = `${role}.${exp}`;
  const sig = createHmac('sha256', secret).update(payload).digest('base64url');
  return `${payload}.${sig}`;
}

function verifySession(cookieValue: string | undefined, secret: string, now = Date.now()): WorkshopRole | null {
  if (!cookieValue) return null;
  const parts = cookieValue.split('.');
  if (parts.length !== 3) return null;
  const [role, expRaw, sig] = parts;
  if (role !== 'admin' && role !== 'member') return null;
  const exp = Number(expRaw);
  if (!Number.isFinite(exp) || exp <= now) return null;
  const expected = createHmac('sha256', secret).update(`${role}.${exp}`).digest('base64url');
  if (!safeEqual(sig!, expected)) return null;
  return role;
}

function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) return out;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (key) out[key] = decodeURIComponent(val);
  }
  return out;
}

function clientIp(req: IncomingMessage): string {
  const cf = req.headers['cf-connecting-ip'];
  if (typeof cf === 'string' && cf.trim()) return cf.trim();
  const xff = req.headers['x-forwarded-for'];
  if (typeof xff === 'string' && xff.trim()) return xff.split(',')[0]!.trim();
  return req.socket.remoteAddress || 'unknown';
}

function isHttps(req: IncomingMessage): boolean {
  const proto = req.headers['x-forwarded-proto'];
  if (typeof proto === 'string') return proto.split(',')[0]!.trim().toLowerCase() === 'https';
  return Boolean((req.socket as { encrypted?: boolean }).encrypted);
}

function sameOriginOk(req: IncomingMessage): boolean {
  const host = String(req.headers['x-forwarded-host'] ?? req.headers.host ?? '').split(',')[0]!.trim().toLowerCase();
  if (!host) return false;
  const origin = req.headers.origin;
  if (typeof origin === 'string' && origin.trim()) {
    try {
      return new URL(origin).host.toLowerCase() === host;
    } catch {
      return false;
    }
  }
  const referer = req.headers.referer;
  if (typeof referer === 'string' && referer.trim()) {
    try {
      return new URL(referer).host.toLowerCase() === host;
    } catch {
      return false;
    }
  }
  return true;
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > MAX_JSON_BODY) throw Error('payload_too_large');
    chunks.push(buf);
  }
  if (!total) return {};
  const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw Error('invalid_json');
  return parsed as Record<string, unknown>;
}

function applySecurityHeaders(res: ServerResponse) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'same-origin');
}

function sendJson(res: ServerResponse, status: number, body: unknown, extraHeaders?: Record<string, string>) {
  applySecurityHeaders(res);
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  if (extraHeaders) {
    for (const [k, v] of Object.entries(extraHeaders)) res.setHeader(k, v);
  }
  res.end(JSON.stringify(body));
}

export type WorkshopDeps = {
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
  convert?: typeof convertUploadToSticker;
  prepare?: typeof preparePack;
  now?: () => number;
};

export function createWorkshopHandler(deps: WorkshopDeps) {
  const loginFailures = new Map<string, number[]>();
  const memberPublishes = new Map<string, number[]>();
  const now = () => (deps.now ? deps.now() : Date.now());
  const convert = deps.convert ?? convertUploadToSticker;
  const prepare = deps.prepare ?? preparePack;

  function pruneWindow(map: Map<string, number[]>, key: string, windowMs: number): number[] {
    const cutoff = now() - windowMs;
    const list = (map.get(key) ?? []).filter((ts) => ts > cutoff);
    if (list.length) map.set(key, list);
    else map.delete(key);
    return list;
  }

  async function listAlbums(role: WorkshopRole): Promise<AlbumSummary[]> {
    const known: { scope: string; label: string; isMain?: boolean }[] = [];
    const main = deps.mainGroup();
    if (main) known.push({ scope: main, label: '主群贴纸库', isMain: true });
    if (role === 'admin') {
      const digits = await deps.ownerDigits().catch(() => undefined);
      if (digits) {
        known.push({ scope: `agent:main:whatsapp:secondary:direct:+${digits}`, label: '主人私聊 (Kurisu)' });
        known.push({ scope: `agent:mayuri:whatsapp:mayuri:direct:+${digits}`, label: '主人私聊 (Mayuri)' });
        known.push({ scope: `agent:okabe:whatsapp:okabe:direct:+${digits}`, label: '主人私聊 (Okabe)' });
      }
    }
    const all = discoverStickerAlbums(deps.lifeFile(), known);
    return role === 'admin' ? all : all.filter((item) => item.isMain);
  }

  async function resolveAlbum(role: WorkshopRole, requestedKey?: string): Promise<AlbumSummary | undefined> {
    const albums = await listAlbums(role);
    if (!requestedKey) return albums.find((a) => a.isMain) ?? albums[0];
    if (!/^[0-9a-f]{16}$/u.test(requestedKey)) return undefined;
    return albums.find((a) => a.key === requestedKey);
  }

  function authenticate(req: IncomingMessage): { role: WorkshopRole | null; adminToken: string; memberToken: string | undefined } {
    const lifeFile = deps.lifeFile();
    const adminToken = ensureWorkshopAdminToken(lifeFile);
    const memberToken = readWorkshopMemberToken(lifeFile);
    const cookies = parseCookies(req.headers.cookie);
    const role = verifySession(cookies[COOKIE_NAME], adminToken, now());
    if (role === 'member' && !memberToken) return { role: null, adminToken, memberToken };
    return { role, adminToken, memberToken };
  }

  return async function handleWorkshopRequest(req: IncomingMessage, res: ServerResponse): Promise<boolean> {
    const rawUrl = req.url ?? '/';
    const parsed = new URL(rawUrl, 'http://localhost');
    const pathname = parsed.pathname;
    if (pathname !== WORKSHOP_PREFIX && !pathname.startsWith(WORKSHOP_PREFIX + '/')) return false;
    if (pathname === WORKSHOP_PREFIX) {
      applySecurityHeaders(res);
      res.statusCode = 302;
      res.setHeader('Location', WORKSHOP_PREFIX + '/');
      res.end();
      return true;
    }

    const sub = pathname.slice(WORKSHOP_PREFIX.length);
    const method = (req.method ?? 'GET').toUpperCase();

    if (method === 'GET' && (sub === '/' || sub === '/index.html')) {
      applySecurityHeaders(res);
      res.setHeader(
        'Content-Security-Policy',
        "default-src 'self'; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'",
      );
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.setHeader('Cache-Control', 'no-cache');
      res.statusCode = 200;
      res.end(renderWorkshopHtml());
      return true;
    }

    const { role, adminToken, memberToken } = authenticate(req);

    if (method === 'GET' && sub === '/api/auth/me') {
      sendJson(res, 200, { authenticated: role !== null, role, memberEnabled: Boolean(memberToken) });
      return true;
    }

    if (method !== 'GET' && method !== 'HEAD') {
      if (!sameOriginOk(req) || req.headers['x-workshop-request'] !== '1') {
        sendJson(res, 403, { error: 'csrf_blocked' });
        return true;
      }
    }

    if (method === 'POST' && sub === '/api/auth/login') {
      const ip = clientIp(req);
      const recentFails = pruneWindow(loginFailures, ip, LOGIN_WINDOW_MS);
      if (recentFails.length >= LOGIN_MAX_FAILS) {
        sendJson(res, 429, { error: 'too_many_attempts' });
        return true;
      }
      let body: Record<string, unknown>;
      try { body = await readJsonBody(req); }
      catch { sendJson(res, 400, { error: 'invalid_json' }); return true; }
      const token = typeof body.token === 'string' ? body.token.trim() : '';
      let matched: WorkshopRole | null = null;
      if (token && safeEqual(token, adminToken)) matched = 'admin';
      else if (token && memberToken && !safeEqual(memberToken, adminToken) && safeEqual(token, memberToken)) matched = 'member';
      if (!matched) {
        recentFails.push(now());
        loginFailures.set(ip, recentFails);
        sendJson(res, 401, { error: 'invalid_token' });
        return true;
      }
      loginFailures.delete(ip);
      const exp = now() + SESSION_TTL_MS;
      const value = encodeURIComponent(signSession(matched, exp, adminToken));
      const cookie = [
        `${COOKIE_NAME}=${value}`,
        'HttpOnly',
        'SameSite=Lax',
        'Path=/',
        `Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}`,
        ...(isHttps(req) ? ['Secure'] : []),
      ].join('; ');
      sendJson(res, 200, { ok: true, role: matched }, { 'Set-Cookie': cookie });
      return true;
    }

    if (method === 'POST' && sub === '/api/auth/logout') {
      const cookie = `${COOKIE_NAME}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0${isHttps(req) ? '; Secure' : ''}`;
      sendJson(res, 200, { ok: true }, { 'Set-Cookie': cookie });
      return true;
    }

    if (!role) {
      sendJson(res, 401, { error: 'unauthorized' });
      return true;
    }

    if (method === 'GET' && sub === '/api/albums') {
      const albums = (await listAlbums(role)).map(({ key, label, isMain, count }) => ({ key, label, isMain, count }));
      sendJson(res, 200, { albums, role });
      return true;
    }

    if (method === 'GET' && sub === '/api/stickers') {
      const summary = await resolveAlbum(role, parsed.searchParams.get('album') ?? undefined);
      if (!summary) { sendJson(res, 404, { error: 'album_not_found' }); return true; }
      const album = StickerAlbum.fromFile(summary.file);
      sendJson(res, 200, {
        album: { key: summary.key, label: summary.label, isMain: summary.isMain },
        stickers: album.listDetailed(),
        collections: album.listCollections(),
        role,
      });
      return true;
    }

    const imgMatch = /^\/api\/stickers\/([0-9a-f]{8})\/image$/u.exec(sub);
    if (method === 'GET' && imgMatch) {
      const summary = await resolveAlbum(role, parsed.searchParams.get('album') ?? undefined);
      if (!summary) { sendJson(res, 404, { error: 'album_not_found' }); return true; }
      const bytes = StickerAlbum.fromFile(summary.file).take(imgMatch[1]!);
      if (!bytes) { sendJson(res, 404, { error: 'sticker_not_found' }); return true; }
      applySecurityHeaders(res);
      res.statusCode = 200;
      res.setHeader('Content-Type', 'image/webp');
      res.setHeader('Cache-Control', 'private, max-age=31536000, immutable');
      res.setHeader('Content-Length', String(bytes.length));
      res.end(bytes);
      return true;
    }

    if (method === 'POST' && sub === '/api/stickers') {
      if (role !== 'admin') { sendJson(res, 403, { error: 'admin_required' }); return true; }
      let body: Record<string, unknown>;
      try { body = await readJsonBody(req); }
      catch (err) {
        const msg = err instanceof Error && err.message === 'payload_too_large' ? 'payload_too_large' : 'invalid_json';
        sendJson(res, msg === 'payload_too_large' ? 413 : 400, { error: msg });
        return true;
      }
      const summary = await resolveAlbum(role, typeof body.album === 'string' ? body.album : undefined);
      if (!summary) { sendJson(res, 404, { error: 'album_not_found' }); return true; }
      const description = typeof body.description === 'string' ? body.description.trim() : '';
      const dataBase64 = typeof body.dataBase64 === 'string' ? body.dataBase64.trim() : '';
      const source = (typeof body.source === 'string' ? body.source : 'member') as StickerSource;
      const removeBackground = body.removeBackground === true;
      if (!description || !dataBase64) { sendJson(res, 400, { error: 'missing_fields' }); return true; }
      const rawBytes = Buffer.from(dataBase64, 'base64');
      if (!rawBytes.length || rawBytes.length > MAX_UPLOAD_BYTES) {
        sendJson(res, 400, { error: 'invalid_upload_size' });
        return true;
      }
      try {
        const { bytes, animated } = await convert(rawBytes, { removeBackground });
        const album = StickerAlbum.fromFile(summary.file);
        const info = { description, source };
        const id = animated ? await album.saveAnimated(bytes, info, now()) : album.save(bytes, info, now());
        const saved = album.listDetailed().find((s) => s.id === id);
        sendJson(res, 201, { sticker: saved });
      } catch (err) {
        const code = err instanceof Error ? err.message : 'upload_failed';
        const status = code === 'sticker_album_full' ? 409 : 400;
        sendJson(res, status, { error: code });
      }
      return true;
    }

    const patchMatch = /^\/api\/stickers\/([0-9a-f]{8})$/u.exec(sub);
    if (method === 'PATCH' && patchMatch) {
      if (role !== 'admin') { sendJson(res, 403, { error: 'admin_required' }); return true; }
      let body: Record<string, unknown>;
      try { body = await readJsonBody(req); }
      catch { sendJson(res, 400, { error: 'invalid_json' }); return true; }
      const summary = await resolveAlbum(role, typeof body.album === 'string' ? body.album : undefined);
      if (!summary) { sendJson(res, 404, { error: 'album_not_found' }); return true; }
      try {
        const updated = StickerAlbum.fromFile(summary.file).update(patchMatch[1]!, {
          ...(typeof body.description === 'string' ? { description: body.description } : {}),
          ...(typeof body.source === 'string' ? { source: body.source as StickerSource } : {}),
        });
        if (!updated) { sendJson(res, 404, { error: 'sticker_not_found' }); return true; }
        sendJson(res, 200, { sticker: updated });
      } catch (err) {
        sendJson(res, 400, { error: err instanceof Error ? err.message : 'update_failed' });
      }
      return true;
    }

    if (method === 'DELETE' && patchMatch) {
      if (role !== 'admin') { sendJson(res, 403, { error: 'admin_required' }); return true; }
      const summary = await resolveAlbum(role, parsed.searchParams.get('album') ?? undefined);
      if (!summary) { sendJson(res, 404, { error: 'album_not_found' }); return true; }
      const deleted = StickerAlbum.fromFile(summary.file).remove([patchMatch[1]!]);
      sendJson(res, 200, { deleted });
      return true;
    }

    if (method === 'POST' && sub === '/api/stickers/batch-delete') {
      if (role !== 'admin') { sendJson(res, 403, { error: 'admin_required' }); return true; }
      let body: Record<string, unknown>;
      try { body = await readJsonBody(req); }
      catch { sendJson(res, 400, { error: 'invalid_json' }); return true; }
      const summary = await resolveAlbum(role, typeof body.album === 'string' ? body.album : undefined);
      if (!summary) { sendJson(res, 404, { error: 'album_not_found' }); return true; }
      const ids = Array.isArray(body.ids) ? body.ids.filter((x): x is string => typeof x === 'string') : [];
      if (!ids.length || ids.length > 200) { sendJson(res, 400, { error: 'invalid_ids' }); return true; }
      const deleted = StickerAlbum.fromFile(summary.file).remove(ids);
      sendJson(res, 200, { deleted });
      return true;
    }

    if (method === 'POST' && sub === '/api/collections') {
      let body: Record<string, unknown>;
      try { body = await readJsonBody(req); }
      catch { sendJson(res, 400, { error: 'invalid_json' }); return true; }
      const summary = await resolveAlbum(role, typeof body.album === 'string' ? body.album : undefined);
      if (!summary) { sendJson(res, 404, { error: 'album_not_found' }); return true; }
      const name = typeof body.name === 'string' ? body.name : '';
      const id = typeof body.id === 'string' ? body.id : undefined;
      const stickerIds = Array.isArray(body.stickerIds) ? body.stickerIds.filter((x): x is string => typeof x === 'string') : [];
      try {
        const collection = StickerAlbum.fromFile(summary.file).saveCollection({
          ...(id ? { id } : {}), name, stickerIds,
        }, now());
        sendJson(res, 200, { collection });
      } catch (err) {
        sendJson(res, 400, { error: err instanceof Error ? err.message : 'invalid_collection' });
      }
      return true;
    }

    const colMatch = /^\/api\/collections\/([0-9a-f]{12})$/u.exec(sub);
    if (method === 'DELETE' && colMatch) {
      if (role !== 'admin') { sendJson(res, 403, { error: 'admin_required' }); return true; }
      const summary = await resolveAlbum(role, parsed.searchParams.get('album') ?? undefined);
      if (!summary) { sendJson(res, 404, { error: 'album_not_found' }); return true; }
      const deleted = StickerAlbum.fromFile(summary.file).deleteCollection(colMatch[1]!);
      sendJson(res, 200, { deleted });
      return true;
    }

    if (method === 'POST' && sub === '/api/publish') {
      let body: Record<string, unknown>;
      try { body = await readJsonBody(req); }
      catch { sendJson(res, 400, { error: 'invalid_json' }); return true; }
      const target = body.target === 'owner_preview' ? 'owner_preview' : body.target === 'main_group' ? 'main_group' : undefined;
      if (!target) { sendJson(res, 400, { error: 'invalid_target' }); return true; }
      if (target === 'owner_preview' && role !== 'admin') {
        sendJson(res, 403, { error: 'admin_required' });
        return true;
      }
      const summary = await resolveAlbum(role, typeof body.album === 'string' ? body.album : undefined);
      if (!summary) { sendJson(res, 404, { error: 'album_not_found' }); return true; }
      if (role === 'member') {
        const ip = clientIp(req);
        const recent = pruneWindow(memberPublishes, ip, MEMBER_PUBLISH_WINDOW_MS);
        if (recent.length >= MEMBER_PUBLISH_MAX) {
          sendJson(res, 429, { error: 'publish_rate_limited' });
          return true;
        }
      }
      const ids = Array.isArray(body.ids)
        ? [...new Set(body.ids.filter((x): x is string => typeof x === 'string' && /^[0-9a-f]{8}$/u.test(x)))]
        : [];
      if (ids.length < 1 || ids.length > MAX_PACK_SIZE) {
        sendJson(res, 400, { error: 'invalid_selection_count' });
        return true;
      }
      const packName = typeof body.name === 'string' ? body.name.trim() : '';
      if (ids.length >= 2 && ([...packName].length < 2 || [...packName].length > 20)) {
        sendJson(res, 400, { error: 'invalid_pack_name' });
        return true;
      }
      const captionMode: PublishCaptionMode = body.captionMode === 'custom'
        ? 'custom' : body.captionMode === 'none' ? 'none' : 'mayuri';
      const customCaption = typeof body.caption === 'string' ? body.caption.trim() : undefined;
      const collectionId = typeof body.collectionId === 'string' ? body.collectionId : undefined;

      const album = StickerAlbum.fromFile(summary.file);
      const metaMap = new Map(album.listDetailed().map((item) => [item.id, item]));
      const cards: { bytes: Buffer; description: string }[] = [];
      for (const id of ids) {
        const bytes = album.take(id);
        const meta = metaMap.get(id);
        if (!bytes || !meta) { sendJson(res, 404, { error: 'sticker_not_found' }); return true; }
        cards.push({ bytes, description: meta.description });
      }

      // Every publish uses a fresh UUID so WhatsApp always receives a brand-new stickerPackId.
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
          const pack = await prepare(packName, packId, cards.map((c) => c.bytes.toString('base64')));
          const receipt = await sender.sendOwnerStickerPack(jid, pack, packId);
          if (receipt?.providerAccepted !== true) { sendJson(res, 502, { error: 'missing_receipt' }); return true; }
          sendJson(res, 200, { target, name: packName, count: cards.length, messageId: packId, stickerPackId: packId, delivered: receipt.delivered === true });
          return true;
        }

        if (cards.length === 1) {
          const sent = await deps.publishSingleToMain({ key: uniqueKey, bytes: cards[0]!.bytes });
          if (!sent) { sendJson(res, 503, { error: 'publisher_unavailable' }); return true; }
          if (role === 'member') {
            const ip = clientIp(req);
            const recent = pruneWindow(memberPublishes, ip, MEMBER_PUBLISH_WINDOW_MS);
            recent.push(now());
            memberPublishes.set(ip, recent);
          }
          sendJson(res, 200, { target, count: 1, messageId: sent.messageId, delivered: true });
          return true;
        }

        const result = await deps.publishToMain({
          key: uniqueKey,
          cards,
          name: packName,
          captionMode,
          ...(customCaption !== undefined ? { customCaption } : {}),
        });
        if (!result) { sendJson(res, 503, { error: 'publisher_unavailable' }); return true; }
        if (collectionId) album.markCollectionPublished(collectionId, now());
        if (role === 'member') {
          const ip = clientIp(req);
          const recent = pruneWindow(memberPublishes, ip, MEMBER_PUBLISH_WINDOW_MS);
          recent.push(now());
          memberPublishes.set(ip, recent);
        }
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
        const status = /^(invalid_|empty_)/.test(reason) ? 400 : 502;
        sendJson(res, status, { error: reason });
      }
      return true;
    }

    sendJson(res, 404, { error: 'not_found' });
    return true;
  };
}

export function registerStickerWorkshop(api: OpenClawPluginApi) {
  const owner = async () => ownerRouting(api).ownerWhatsappAccountId === 'secondary' ? ownerDigits(api) : undefined;
  const ownerSender = () => (getChannelRuntimeContext({
    channelRuntime: api.runtime.channel, channelId: 'whatsapp', accountId: 'secondary', capability: 'connection-controller',
  }) as { getActiveListener(): OwnerPackSender | undefined } | undefined)?.getActiveListener();

  const handler = createWorkshopHandler({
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
      path: WORKSHOP_PREFIX,
      match: 'prefix',
      auth: 'plugin',
      handler,
    });
  }

  api.registerGatewayMethod('amadeus.sticker.workshop.status', async ({ params, respond }) => {
    try {
      const lifeFile = configFor(api).labLifeStateFile;
      const adminToken = ensureWorkshopAdminToken(lifeFile);
      let memberToken = readWorkshopMemberToken(lifeFile);
      if (params?.enableMember === true && !memberToken) {
        memberToken = setWorkshopMemberToken(lifeFile);
      } else if (params?.rotateMember === true) {
        memberToken = setWorkshopMemberToken(lifeFile);
      }
      respond(true, {
        path: WORKSHOP_PREFIX + '/',
        adminToken,
        memberEnabled: Boolean(memberToken),
        ...(memberToken ? { memberToken } : {}),
      });
    } catch {
      respond(false, undefined, { code: 'UNAVAILABLE', message: 'workshop_status_failed' });
    }
  }, { scope: 'operator.admin' });
}
