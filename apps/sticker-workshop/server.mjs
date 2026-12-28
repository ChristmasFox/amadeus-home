import { execFile } from 'node:child_process';
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer, request as httpRequest } from 'node:http';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WorkshopAlbum, discoverAlbums, readMainGroup, readOwnerDigits } from './album.mjs';
import { createCfAccessVerifier } from './cf-access.mjs';
import { createLlmStickerSearcher } from './llm-search.mjs';
import {
  createMemberToken,
  deleteMemberToken,
  findMemberTokenById,
  findMemberTokenBySecret,
  listMemberTokens,
  updateMemberToken,
} from './member-access.mjs';
import { renderWorkshopHtml } from './ui.mjs';

const COOKIE_NAME = 'amadeus_sw_session';
const MAX_JSON_BODY = 24 * 1024 * 1024;
const MAX_UPLOAD_BYTES = 16 * 1024 * 1024;
const MAX_PACK_SIZE = 30;
const SESSION_TTL_MS = 30 * 24 * 3_600_000;
const LOGIN_WINDOW_MS = 15 * 60_000;
const LOGIN_MAX_FAILS = 10;
const MEMBER_PUBLISH_WINDOW_MS = 10 * 60_000;
const MEMBER_PUBLISH_MAX = 3;
const SEARCH_WINDOW_MS = 5 * 60_000;
const SEARCH_MAX_PER_WINDOW = 25;

const CONVERT_SCRIPT = String.raw`
import io, sys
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
    if im.format == "WEBP" and im.size == (512, 512) and len(raw) <= 100000:
        sys.stdout.buffer.write(b"S" + raw)
        sys.exit(0)
    canvas = fit_frame(im)
    for quality in (100, 90, 80, 70, 55, 40, 28):
        out = io.BytesIO()
        canvas.save(out, format="WEBP", lossless=(quality == 100), quality=quality, method=6)
        data = out.getvalue()
        if len(data) <= 100000:
            sys.stdout.buffer.write(b"S" + data)
            sys.exit(0)
    raise ValueError("static_too_large")

if im.format == "WEBP" and im.size == (512, 512) and 2 <= n_frames <= 150 and im.info.get("loop") == 0 and len(raw) <= 500000:
    total = 0
    ok = True
    for i in range(n_frames):
        im.seek(i)
        d = int(im.info.get("duration", 0))
        if d < 20:
            ok = False
            break
        total += d
    if ok and total <= 10000:
        sys.stdout.buffer.write(b"A" + raw)
        sys.exit(0)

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
        out, format="WEBP", save_all=True, append_images=frames[1:],
        duration=durations, loop=0, quality=quality, method=4,
    )
    data = out.getvalue()
    if len(data) <= 500000:
        sys.stdout.buffer.write(b"A" + data)
        sys.exit(0)
raise ValueError("animated_too_large")
`;

function sha256(value) {
  return createHash('sha256').update(value).digest();
}

function safeEqual(a, b) {
  return timingSafeEqual(sha256(a), sha256(b));
}

export function ensureTokenFile(filePath, bytes = 24) {
  if (existsSync(filePath)) {
    const existing = readFileSync(filePath, 'utf8').trim();
    if (existing.length >= 24) return existing;
  }
  mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
  const token = randomBytes(bytes).toString('hex');
  writeFileSync(filePath, token + '\n', { mode: 0o600 });
  return token;
}

export function readOptionalTokenFile(filePath) {
  if (!existsSync(filePath)) return undefined;
  const val = readFileSync(filePath, 'utf8').trim();
  return val.length >= 16 ? val : undefined;
}

function renderCutoutViaM204(raw, stickerTokenFile, host = 'host.docker.internal', port = 18796) {
  return new Promise((resolve, reject) => {
    let token = '';
    try { token = readFileSync(stickerTokenFile, 'utf8').trim(); } catch {}
    if (!/^[a-f0-9]{64}$/u.test(token)) return reject(Error('cutout_unavailable'));
    const header = Buffer.from(JSON.stringify({ font: 'auto', keepBackground: false, proofs: false, animated: false }) + '\n');
    const req = httpRequest({
      agent: false, hostname: host, port, path: '/v1/render', method: 'POST',
      headers: { Authorization: 'Bearer ' + token, 'Content-Length': header.length + raw.length },
      timeout: 25_000,
    }, (res) => {
      if (res.statusCode !== 200) { res.destroy(); return reject(Error('cutout_failed')); }
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('error', () => reject(Error('cutout_failed')));
      res.on('end', () => resolve({ bytes: Buffer.concat(chunks), animated: false }));
    });
    req.on('error', () => reject(Error('cutout_failed')));
    req.on('timeout', () => { req.destroy(); reject(Error('cutout_timeout')); });
    req.write(header);
    req.end(raw);
  });
}

export async function convertUpload(raw, options = {}) {
  if (!raw.length || raw.length > MAX_UPLOAD_BYTES) throw Error('invalid_upload_size');
  if (options.removeBackground) {
    return renderCutoutViaM204(raw, options.stickerTokenFile || '/run/secrets/amadeus_sticker_token');
  }
  return new Promise((resolve, reject) => {
    const child = execFile('/usr/bin/python3', ['-I', '-c', CONVERT_SCRIPT], {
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
    child.stdin.on('error', () => reject(Error('convert_failed')));
    child.stdin.end(raw);
  });
}

function signSession(subject, exp, secret) {
  const payload = `${subject}.${exp}`;
  const sig = createHmac('sha256', secret).update(payload).digest('base64url');
  return `${payload}.${sig}`;
}

function verifySession(cookieValue, secret, now = Date.now()) {
  if (!cookieValue) return null;
  const parts = cookieValue.split('.');
  if (parts.length !== 3) return null;
  const [subject, expRaw, sig] = parts;
  const exp = Number(expRaw);
  if (!Number.isFinite(exp) || exp <= now) return null;
  const expected = createHmac('sha256', secret).update(`${subject}.${exp}`).digest('base64url');
  if (!safeEqual(sig, expected)) return null;
  if (subject === 'admin') return { role: 'admin', tokenId: null };
  if (subject === 'member') return { role: 'member', tokenId: null };
  const m = /^member:([0-9a-f]{8})$/u.exec(subject);
  if (m) return { role: 'member', tokenId: m[1] };
  return null;
}

const ADMIN_PERMISSIONS = {
  upload: true, edit: true, delete: true, manageTokens: true, switchAlbums: true, ownerPreview: true,
};

function parseCookies(header) {
  const out = {};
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

function clientIp(req) {
  const cf = req.headers['cf-connecting-ip'];
  if (typeof cf === 'string' && cf.trim()) return cf.trim();
  const xff = req.headers['x-forwarded-for'];
  if (typeof xff === 'string' && xff.trim()) return xff.split(',')[0].trim();
  return req.socket.remoteAddress || 'unknown';
}

function isHttps(req) {
  const proto = req.headers['x-forwarded-proto'];
  if (typeof proto === 'string') return proto.split(',')[0].trim().toLowerCase() === 'https';
  return Boolean(req.socket?.encrypted);
}

function sameOriginOk(req) {
  const host = String(req.headers['x-forwarded-host'] ?? req.headers.host ?? '').split(',')[0].trim().toLowerCase();
  if (!host) return false;
  const origin = req.headers.origin;
  if (typeof origin === 'string' && origin.trim()) {
    try { return new URL(origin).host.toLowerCase() === host; } catch { return false; }
  }
  const referer = req.headers.referer;
  if (typeof referer === 'string' && referer.trim()) {
    try { return new URL(referer).host.toLowerCase() === host; } catch { return false; }
  }
  return true;
}

async function readJsonBody(req) {
  const chunks = [];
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
  return parsed;
}

function applySecurityHeaders(res) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'same-origin');
}

function sendJson(res, status, body, extraHeaders) {
  applySecurityHeaders(res);
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  if (extraHeaders) {
    for (const [k, v] of Object.entries(extraHeaders)) res.setHeader(k, v);
  }
  res.end(JSON.stringify(body));
}

export function createStandaloneWorkshopServer(config) {
  const lifeFile = config.lifeFile;
  const dataDir = dirname(lifeFile);
  const adminTokenFile = join(dataDir, 'sticker-workshop-admin.token');
  const memberTokenFile = join(dataDir, 'sticker-workshop-member.token');
  const memberTokensJsonFile = join(dataDir, 'sticker-workshop-tokens.json');
  const bridgeTokenFile = join(dataDir, 'sticker-workshop-bridge.token');
  const cfAccess = config.cfAccess || createCfAccessVerifier({
    teamName: config.cfAccessTeamName || '',
    aud: config.cfAccessAud || '',
    adminEmails: config.cfAccessAdminEmails || [],
  });
  const llmSearcher = config.llmSearcher || createLlmStickerSearcher({
    baseUrl: config.llmBaseUrl || '',
    model: config.llmModel || '',
    apiKey: config.llmApiKey || '',
  });
  const openclawPublishUrl = config.openclawPublishUrl || 'http://openclaw:18789/amadeus/internal/sticker-publish';
  const convert = config.convert || convertUpload;
  const now = config.now || (() => Date.now());
  const publishViaBridge = config.publishViaBridge || (async (payload) => {
    const bridgeToken = ensureTokenFile(bridgeTokenFile, 32);
    const res = await fetch(openclawPublishUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${bridgeToken}`,
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(90_000),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const err = new Error(data.error || ('bridge_http_' + res.status));
      err.status = res.status;
      throw err;
    }
    return data;
  });

  const loginFailures = new Map();
  const memberPublishes = new Map();
  const searchWindows = new Map();

  function pruneWindow(map, key, windowMs) {
    const cutoff = now() - windowMs;
    const list = (map.get(key) ?? []).filter((ts) => ts > cutoff);
    if (list.length) map.set(key, list);
    else map.delete(key);
    return list;
  }

  function listAlbums(role) {
    const known = [];
    const main = readMainGroup(config.mainGroupFile);
    if (main) known.push({ scope: main, label: '主群贴纸库', isMain: true });
    if (role === 'admin') {
      const digits = readOwnerDigits(config.ownerTargetFile);
      if (digits) {
        known.push({ scope: `agent:main:whatsapp:secondary:direct:+${digits}`, label: '主人私聊 (Kurisu)' });
        known.push({ scope: `agent:mayuri:whatsapp:mayuri:direct:+${digits}`, label: '主人私聊 (Mayuri)' });
        known.push({ scope: `agent:okabe:whatsapp:okabe:direct:+${digits}`, label: '主人私聊 (Okabe)' });
      }
    }
    const all = discoverAlbums(lifeFile, known);
    return role === 'admin' ? all : all.filter((a) => a.isMain);
  }

  function resolveAlbum(role, requestedKey) {
    const albums = listAlbums(role);
    if (!requestedKey) return albums.find((a) => a.isMain) ?? albums[0];
    if (!/^[0-9a-f]{16}$/u.test(requestedKey)) return undefined;
    return albums.find((a) => a.key === requestedKey);
  }

  function buildCookie(subject, adminToken, req) {
    const exp = now() + SESSION_TTL_MS;
    const value = encodeURIComponent(signSession(subject, exp, adminToken));
    return [
      `${COOKIE_NAME}=${value}`,
      'HttpOnly',
      'SameSite=Lax',
      'Path=/',
      `Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}`,
      ...(isHttps(req) ? ['Secure'] : []),
    ].join('; ');
  }

  function authenticate(req) {
    const adminToken = ensureTokenFile(adminTokenFile, 24);
    const legacyMemberToken = readOptionalTokenFile(memberTokenFile);
    const cookies = parseCookies(req.headers.cookie);
    const sess = verifySession(cookies[COOKIE_NAME], adminToken, now());
    if (!sess) return { role: null, permissions: null, adminToken, legacyMemberToken };
    if (sess.role === 'admin') {
      return { role: 'admin', permissions: ADMIN_PERMISSIONS, adminToken, legacyMemberToken };
    }
    if (sess.tokenId) {
      const record = findMemberTokenById(memberTokensJsonFile, sess.tokenId);
      if (!record) return { role: null, permissions: null, adminToken, legacyMemberToken };
      return {
        role: 'member',
        tokenId: record.id,
        tokenLabel: record.label,
        permissions: {
          upload: record.permissions.upload,
          edit: record.permissions.edit,
          delete: record.permissions.delete,
          manageTokens: false,
          switchAlbums: false,
          ownerPreview: false,
        },
        adminToken,
        legacyMemberToken,
      };
    }
    if (!legacyMemberToken) return { role: null, permissions: null, adminToken, legacyMemberToken };
    return {
      role: 'member',
      tokenId: null,
      tokenLabel: '群友口令',
      permissions: { upload: false, edit: false, delete: false, manageTokens: false, switchAlbums: false, ownerPreview: false },
      adminToken,
      legacyMemberToken,
    };
  }

  return createServer(async (req, res) => {
    const parsed = new URL(req.url ?? '/', 'http://localhost');
    const sub = parsed.pathname;
    const method = (req.method ?? 'GET').toUpperCase();

    if (method === 'GET' && sub === '/healthz') {
      sendJson(res, 200, { ok: true, service: 'sticker-workshop' });
      return;
    }

    if (method === 'GET' && sub === '/favicon.ico') {
      applySecurityHeaders(res);
      res.statusCode = 204;
      res.end();
      return;
    }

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
      return;
    }

    if (method === 'GET' && sub === '/auth/google') {
      if (!cfAccess.enabled) {
        sendJson(res, 404, { error: 'google_login_disabled' });
        return;
      }
      const cookies = parseCookies(req.headers.cookie);
      const jwt = typeof req.headers['cf-access-jwt-assertion'] === 'string'
        ? req.headers['cf-access-jwt-assertion']
        : cookies.CF_Authorization;
      const verified = await cfAccess.verifyJwt(jwt).catch(() => null);
      if (!verified) {
        sendJson(res, 403, { error: 'cf_access_unauthorized' });
        return;
      }
      const adminToken = ensureTokenFile(adminTokenFile, 24);
      applySecurityHeaders(res);
      res.statusCode = 302;
      res.setHeader('Set-Cookie', buildCookie('admin', adminToken, req));
      res.setHeader('Location', '/');
      res.end();
      return;
    }

    const { role, permissions, adminToken, legacyMemberToken } = authenticate(req);

    if (method === 'GET' && sub === '/api/auth/me') {
      sendJson(res, 200, {
        authenticated: role !== null,
        role,
        permissions,
        googleLoginEnabled: cfAccess.enabled,
        llmSearchEnabled: llmSearcher.enabled,
      });
      return;
    }

    if (method !== 'GET' && method !== 'HEAD') {
      if (!sameOriginOk(req) || req.headers['x-workshop-request'] !== '1') {
        sendJson(res, 403, { error: 'csrf_blocked' });
        return;
      }
    }

    if (method === 'POST' && sub === '/api/auth/login') {
      const ip = clientIp(req);
      const recentFails = pruneWindow(loginFailures, ip, LOGIN_WINDOW_MS);
      if (recentFails.length >= LOGIN_MAX_FAILS) {
        sendJson(res, 429, { error: 'too_many_attempts' });
        return;
      }
      let body;
      try { body = await readJsonBody(req); }
      catch { sendJson(res, 400, { error: 'invalid_json' }); return; }
      const token = typeof body.token === 'string' ? body.token.trim() : '';
      let subject = null;
      let matchedRole = null;
      if (token && safeEqual(token, adminToken)) {
        subject = 'admin';
        matchedRole = 'admin';
      } else if (token) {
        const record = findMemberTokenBySecret(memberTokensJsonFile, token);
        if (record) {
          subject = 'member:' + record.id;
          matchedRole = 'member';
        } else if (legacyMemberToken && !safeEqual(legacyMemberToken, adminToken) && safeEqual(token, legacyMemberToken)) {
          subject = 'member';
          matchedRole = 'member';
        }
      }
      if (!subject) {
        recentFails.push(now());
        loginFailures.set(ip, recentFails);
        sendJson(res, 401, { error: 'invalid_token' });
        return;
      }
      loginFailures.delete(ip);
      sendJson(res, 200, { ok: true, role: matchedRole }, { 'Set-Cookie': buildCookie(subject, adminToken, req) });
      return;
    }

    if (method === 'POST' && sub === '/api/auth/logout') {
      const cookie = `${COOKIE_NAME}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0${isHttps(req) ? '; Secure' : ''}`;
      sendJson(res, 200, { ok: true }, { 'Set-Cookie': cookie });
      return;
    }

    if (!role) {
      sendJson(res, 401, { error: 'unauthorized' });
      return;
    }

    if (method === 'GET' && sub === '/api/albums') {
      const albums = listAlbums(role).map(({ key, label, isMain, count }) => ({ key, label, isMain, count }));
      sendJson(res, 200, { albums, role });
      return;
    }

    if (method === 'GET' && sub === '/api/stickers') {
      const summary = resolveAlbum(role, parsed.searchParams.get('album') ?? undefined);
      if (!summary) { sendJson(res, 404, { error: 'album_not_found' }); return; }
      const album = new WorkshopAlbum(summary.file);
      sendJson(res, 200, {
        album: { key: summary.key, label: summary.label, isMain: summary.isMain },
        stickers: album.listDetailed(),
        collections: album.listCollections(),
        role,
      });
      return;
    }

    if (method === 'POST' && sub === '/api/search') {
      if (!llmSearcher.enabled) { sendJson(res, 503, { error: 'llm_search_unavailable' }); return; }
      const ip = clientIp(req);
      const recent = pruneWindow(searchWindows, ip, SEARCH_WINDOW_MS);
      if (recent.length >= SEARCH_MAX_PER_WINDOW) {
        sendJson(res, 429, { error: 'search_rate_limited' });
        return;
      }
      let body;
      try { body = await readJsonBody(req); }
      catch { sendJson(res, 400, { error: 'invalid_json' }); return; }
      const query = typeof body.query === 'string' ? body.query.trim() : '';
      if (!query || [...query].length > 120) { sendJson(res, 400, { error: 'invalid_query' }); return; }
      const summary = resolveAlbum(role, typeof body.album === 'string' ? body.album : undefined);
      if (!summary) { sendJson(res, 404, { error: 'album_not_found' }); return; }
      recent.push(now());
      searchWindows.set(ip, recent);
      try {
        const stickers = new WorkshopAlbum(summary.file).listDetailed();
        const result = await llmSearcher.search(query, stickers);
        sendJson(res, 200, { query, ids: result.ids, summary: result.summary });
      } catch {
        sendJson(res, 503, { error: 'llm_search_unavailable' });
      }
      return;
    }

    const imgMatch = /^\/api\/stickers\/([0-9a-f]{8})\/image$/u.exec(sub);
    if (method === 'GET' && imgMatch) {
      const summary = resolveAlbum(role, parsed.searchParams.get('album') ?? undefined);
      if (!summary) { sendJson(res, 404, { error: 'album_not_found' }); return; }
      const bytes = new WorkshopAlbum(summary.file).take(imgMatch[1]);
      if (!bytes) { sendJson(res, 404, { error: 'sticker_not_found' }); return; }
      applySecurityHeaders(res);
      res.statusCode = 200;
      res.setHeader('Content-Type', 'image/webp');
      res.setHeader('Cache-Control', 'private, max-age=31536000, immutable');
      res.setHeader('Content-Length', String(bytes.length));
      res.end(bytes);
      return;
    }

    if (method === 'GET' && sub === '/api/tokens') {
      if (!permissions?.manageTokens) { sendJson(res, 403, { error: 'admin_required' }); return; }
      sendJson(res, 200, { tokens: listMemberTokens(memberTokensJsonFile) });
      return;
    }

    if (method === 'POST' && sub === '/api/tokens') {
      if (!permissions?.manageTokens) { sendJson(res, 403, { error: 'admin_required' }); return; }
      let body;
      try { body = await readJsonBody(req); }
      catch { sendJson(res, 400, { error: 'invalid_json' }); return; }
      try {
        const created = createMemberToken(memberTokensJsonFile, {
          label: body.label,
          permissions: body.permissions,
        }, now());
        sendJson(res, 201, { token: created });
      } catch (err) {
        sendJson(res, 400, { error: err instanceof Error ? err.message : 'invalid_token_request' });
      }
      return;
    }

    const tokMatch = /^\/api\/tokens\/([0-9a-f]{8})$/u.exec(sub);
    if (method === 'PATCH' && tokMatch) {
      if (!permissions?.manageTokens) { sendJson(res, 403, { error: 'admin_required' }); return; }
      let body;
      try { body = await readJsonBody(req); }
      catch { sendJson(res, 400, { error: 'invalid_json' }); return; }
      try {
        const updated = updateMemberToken(memberTokensJsonFile, tokMatch[1], {
          ...(typeof body.label === 'string' ? { label: body.label } : {}),
          ...(body.permissions && typeof body.permissions === 'object' ? { permissions: body.permissions } : {}),
        });
        if (!updated) { sendJson(res, 404, { error: 'token_not_found' }); return; }
        sendJson(res, 200, { token: updated });
      } catch (err) {
        sendJson(res, 400, { error: err instanceof Error ? err.message : 'invalid_token_request' });
      }
      return;
    }

    if (method === 'DELETE' && tokMatch) {
      if (!permissions?.manageTokens) { sendJson(res, 403, { error: 'admin_required' }); return; }
      const deleted = deleteMemberToken(memberTokensJsonFile, tokMatch[1]);
      sendJson(res, 200, { deleted });
      return;
    }

    if (method === 'POST' && sub === '/api/stickers') {
      if (!permissions?.upload) { sendJson(res, 403, { error: 'permission_denied' }); return; }
      let body;
      try { body = await readJsonBody(req); }
      catch (err) {
        const msg = err?.message === 'payload_too_large' ? 'payload_too_large' : 'invalid_json';
        sendJson(res, msg === 'payload_too_large' ? 413 : 400, { error: msg });
        return;
      }
      const summary = resolveAlbum(role, typeof body.album === 'string' ? body.album : undefined);
      if (!summary) { sendJson(res, 404, { error: 'album_not_found' }); return; }
      const description = typeof body.description === 'string' ? body.description.trim() : '';
      const dataBase64 = typeof body.dataBase64 === 'string' ? body.dataBase64.trim() : '';
      const source = typeof body.source === 'string' ? body.source : 'member';
      const removeBackground = body.removeBackground === true;
      if (!description || !dataBase64) { sendJson(res, 400, { error: 'missing_fields' }); return; }
      const rawBytes = Buffer.from(dataBase64, 'base64');
      if (!rawBytes.length || rawBytes.length > MAX_UPLOAD_BYTES) {
        sendJson(res, 400, { error: 'invalid_upload_size' });
        return;
      }
      try {
        const { bytes } = await convert(rawBytes, { removeBackground, stickerTokenFile: config.stickerTokenFile });
        const album = new WorkshopAlbum(summary.file);
        const id = album.save(bytes, { description, source }, now());
        const saved = album.listDetailed().find((s) => s.id === id);
        sendJson(res, 201, { sticker: saved });
      } catch (err) {
        const code = err instanceof Error ? err.message : 'upload_failed';
        sendJson(res, code === 'sticker_album_full' ? 409 : 400, { error: code });
      }
      return;
    }

    const patchMatch = /^\/api\/stickers\/([0-9a-f]{8})$/u.exec(sub);
    if (method === 'PATCH' && patchMatch) {
      if (!permissions?.edit) { sendJson(res, 403, { error: 'permission_denied' }); return; }
      let body;
      try { body = await readJsonBody(req); }
      catch { sendJson(res, 400, { error: 'invalid_json' }); return; }
      const summary = resolveAlbum(role, typeof body.album === 'string' ? body.album : undefined);
      if (!summary) { sendJson(res, 404, { error: 'album_not_found' }); return; }
      try {
        const updated = new WorkshopAlbum(summary.file).update(patchMatch[1], {
          ...(typeof body.description === 'string' ? { description: body.description } : {}),
          ...(typeof body.source === 'string' ? { source: body.source } : {}),
        });
        if (!updated) { sendJson(res, 404, { error: 'sticker_not_found' }); return; }
        sendJson(res, 200, { sticker: updated });
      } catch (err) {
        sendJson(res, 400, { error: err instanceof Error ? err.message : 'update_failed' });
      }
      return;
    }

    if (method === 'DELETE' && patchMatch) {
      if (!permissions?.delete) { sendJson(res, 403, { error: 'permission_denied' }); return; }
      const summary = resolveAlbum(role, parsed.searchParams.get('album') ?? undefined);
      if (!summary) { sendJson(res, 404, { error: 'album_not_found' }); return; }
      const deleted = new WorkshopAlbum(summary.file).remove([patchMatch[1]]);
      sendJson(res, 200, { deleted });
      return;
    }

    if (method === 'POST' && sub === '/api/stickers/batch-delete') {
      if (!permissions?.delete) { sendJson(res, 403, { error: 'permission_denied' }); return; }
      let body;
      try { body = await readJsonBody(req); }
      catch { sendJson(res, 400, { error: 'invalid_json' }); return; }
      const summary = resolveAlbum(role, typeof body.album === 'string' ? body.album : undefined);
      if (!summary) { sendJson(res, 404, { error: 'album_not_found' }); return; }
      const ids = Array.isArray(body.ids) ? body.ids.filter((x) => typeof x === 'string') : [];
      if (!ids.length || ids.length > 200) { sendJson(res, 400, { error: 'invalid_ids' }); return; }
      const deleted = new WorkshopAlbum(summary.file).remove(ids);
      sendJson(res, 200, { deleted });
      return;
    }

    if (method === 'POST' && sub === '/api/collections') {
      let body;
      try { body = await readJsonBody(req); }
      catch { sendJson(res, 400, { error: 'invalid_json' }); return; }
      const summary = resolveAlbum(role, typeof body.album === 'string' ? body.album : undefined);
      if (!summary) { sendJson(res, 404, { error: 'album_not_found' }); return; }
      try {
        const collection = new WorkshopAlbum(summary.file).saveCollection({
          id: typeof body.id === 'string' ? body.id : undefined,
          name: typeof body.name === 'string' ? body.name : '',
          stickerIds: Array.isArray(body.stickerIds) ? body.stickerIds.filter((x) => typeof x === 'string') : [],
        }, now());
        sendJson(res, 200, { collection });
      } catch (err) {
        sendJson(res, 400, { error: err instanceof Error ? err.message : 'invalid_collection' });
      }
      return;
    }

    const colMatch = /^\/api\/collections\/([0-9a-f]{12})$/u.exec(sub);
    if (method === 'DELETE' && colMatch) {
      if (role !== 'admin') { sendJson(res, 403, { error: 'admin_required' }); return; }
      const summary = resolveAlbum(role, parsed.searchParams.get('album') ?? undefined);
      if (!summary) { sendJson(res, 404, { error: 'album_not_found' }); return; }
      const deleted = new WorkshopAlbum(summary.file).deleteCollection(colMatch[1]);
      sendJson(res, 200, { deleted });
      return;
    }

    if (method === 'POST' && sub === '/api/publish') {
      let body;
      try { body = await readJsonBody(req); }
      catch { sendJson(res, 400, { error: 'invalid_json' }); return; }
      const target = body.target === 'owner_preview' ? 'owner_preview' : body.target === 'main_group' ? 'main_group' : undefined;
      if (!target) { sendJson(res, 400, { error: 'invalid_target' }); return; }
      if (target === 'owner_preview' && role !== 'admin') {
        sendJson(res, 403, { error: 'admin_required' });
        return;
      }
      const summary = resolveAlbum(role, typeof body.album === 'string' ? body.album : undefined);
      if (!summary) { sendJson(res, 404, { error: 'album_not_found' }); return; }
      if (role === 'member') {
        const ip = clientIp(req);
        const recent = pruneWindow(memberPublishes, ip, MEMBER_PUBLISH_WINDOW_MS);
        if (recent.length >= MEMBER_PUBLISH_MAX) {
          sendJson(res, 429, { error: 'publish_rate_limited' });
          return;
        }
      }
      const ids = Array.isArray(body.ids)
        ? [...new Set(body.ids.filter((x) => typeof x === 'string' && /^[0-9a-f]{8}$/u.test(x)))]
        : [];
      if (ids.length < 1 || ids.length > MAX_PACK_SIZE) {
        sendJson(res, 400, { error: 'invalid_selection_count' });
        return;
      }
      const name = typeof body.name === 'string' ? body.name.trim() : '';
      if (ids.length >= 2 && ([...name].length < 2 || [...name].length > 20)) {
        sendJson(res, 400, { error: 'invalid_pack_name' });
        return;
      }
      const captionMode = body.captionMode === 'custom' ? 'custom' : body.captionMode === 'none' ? 'none' : 'mayuri';
      const caption = typeof body.caption === 'string' ? body.caption.trim() : undefined;
      const collectionId = typeof body.collectionId === 'string' ? body.collectionId : undefined;

      try {
        const result = await publishViaBridge({
          albumKey: summary.key,
          target,
          name,
          ids,
          captionMode,
          ...(caption !== undefined ? { caption } : {}),
        });
        if (collectionId) new WorkshopAlbum(summary.file).markCollectionPublished(collectionId, now());
        if (role === 'member') {
          const ip = clientIp(req);
          const recent = pruneWindow(memberPublishes, ip, MEMBER_PUBLISH_WINDOW_MS);
          recent.push(now());
          memberPublishes.set(ip, recent);
        }
        sendJson(res, 200, result);
      } catch (err) {
        const status = Number.isInteger(err?.status) && err.status >= 400 && err.status < 600 ? err.status : 502;
        sendJson(res, status, { error: err instanceof Error ? err.message : 'publish_failed' });
      }
      return;
    }

    sendJson(res, 404, { error: 'not_found' });
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const port = Number(process.env.STICKER_WORKSHOP_PORT || 18797);
  const host = process.env.STICKER_WORKSHOP_HOST || '0.0.0.0';
  const server = createStandaloneWorkshopServer({
    lifeFile: process.env.AMADEUS_LAB_LIFE_STATE_FILE || '/data/lab-life-state.json',
    mainGroupFile: process.env.AMADEUS_LAB_CHATTER_GROUP_TARGET_FILE || '/data/pubg-review-group-target',
    ownerTargetFile: process.env.OWNER_WHATSAPP_TARGET_FILE || '/run/secrets/owner_whatsapp_target',
    stickerTokenFile: process.env.AMADEUS_STICKER_TOKEN_FILE || '/run/secrets/amadeus_sticker_token',
    openclawPublishUrl: process.env.OPENCLAW_STICKER_PUBLISH_URL || 'http://openclaw:18789/amadeus/internal/sticker-publish',
    cfAccessTeamName: process.env.CF_ACCESS_TEAM_NAME || '',
    cfAccessAud: process.env.CF_ACCESS_AUD || '',
    cfAccessAdminEmails: (process.env.CF_ACCESS_ADMIN_EMAILS || '').split(',').map((s) => s.trim()).filter(Boolean),
    llmBaseUrl: process.env.LLM_SEARCH_BASE_URL || 'http://9router:20128/v1',
    llmModel: process.env.LLM_SEARCH_MODEL || 'amadeus-workshop-combo',
    llmApiKey: process.env.LLM_SEARCH_API_KEY || '',
  });
  server.listen(port, host, () => {
    console.log(`STICKER_WORKSHOP_READY host=${host} port=${port}`);
  });
}
