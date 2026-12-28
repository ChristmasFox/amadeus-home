import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { WorkshopAlbum, albumSuffix } from './album.mjs';
import { createCfAccessVerifier } from './cf-access.mjs';
import { createLlmStickerSearcher } from './llm-search.mjs';
import { createStandaloneWorkshopServer, ensureTokenFile } from './server.mjs';

function makeWebp(tag) {
  const blob = Buffer.from(
    '524946462e000000574542505650384c220000002fffc17f100750d55695a880018140b2bff70c45f43fe33ffff9cf7ffef39ffffc1f',
    'hex',
  );
  const padded = Buffer.concat([blob, Buffer.from('4a554e4b020000000000', 'hex')]);
  padded.writeUInt32LE(padded.length - 8, 4);
  padded.writeUInt16LE(tag, padded.length - 2);
  return padded;
}

test('standalone sticker-workshop handles healthz, auth, admin CRUD, member isolation, and publish bridge', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'standalone-ws-'));
  const lifeFile = join(dir, 'lab-life-state.json');
  const mainGroup = '120363000000000001@g.us';
  const mainGroupFile = join(dir, 'pubg-review-group-target');
  const ownerTargetFile = join(dir, 'owner-whatsapp-target');
  writeFileSync(mainGroupFile, mainGroup + '\n');
  writeFileSync(ownerTargetFile, '+8613800138000\n');

  const mainAlbum = new WorkshopAlbum(lifeFile + '.stickers-' + albumSuffix(mainGroup) + '.sqlite');
  const ownerAlbum = new WorkshopAlbum(lifeFile + '.stickers-' + albumSuffix('agent:main:whatsapp:secondary:direct:+8613800138000') + '.sqlite');
  const id1 = mainAlbum.save(makeWebp(1), { description: '红莉栖', source: 'main' }, 1000);
  const id2 = mainAlbum.save(makeWebp(2), { description: '真由理', source: 'mayuri' }, 2000);
  ownerAlbum.save(makeWebp(3), { description: '私聊图', source: 'member' }, 3000);

  const adminToken = ensureTokenFile(join(dir, 'sticker-workshop-admin.token'), 24);
  const memberToken = ensureTokenFile(join(dir, 'sticker-workshop-member.token'), 16);
  const bridgeCalls = [];

  const server = createStandaloneWorkshopServer({
    lifeFile,
    mainGroupFile,
    ownerTargetFile,
    convert: async () => ({ bytes: makeWebp(4), animated: false }),
    publishViaBridge: async (payload) => {
      bridgeCalls.push(payload);
      return { target: payload.target, count: payload.ids.length, delivered: true };
    },
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;

  try {
    assert.equal((await fetch(base + '/healthz')).status, 200);
    assert.equal((await fetch(base + '/favicon.ico')).status, 204);
    const html = await (await fetch(base + '/')).text();
    const scriptMatch = /<script>([\s\S]+)<\/script>/u.exec(html);
    assert.ok(scriptMatch, 'inline script missing');
    new Function(scriptMatch[1]);
    assert.equal((await fetch(base + '/api/albums')).status, 401);

    const login = await fetch(base + '/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Workshop-Request': '1' },
      body: JSON.stringify({ token: adminToken }),
    });
    assert.equal(login.status, 200);
    const cookie = login.headers.get('set-cookie').split(';')[0];
    const hdr = { Cookie: cookie, 'X-Workshop-Request': '1', 'Content-Type': 'application/json' };

    const albums = (await (await fetch(base + '/api/albums', { headers: { Cookie: cookie } })).json()).albums;
    assert.equal(albums.length, 2);
    const mainKey = albums[0].key;
    const ownerKey = albums[1].key;

    const up = await fetch(base + '/api/stickers', {
      method: 'POST',
      headers: hdr,
      body: JSON.stringify({ album: mainKey, description: '新上传', source: 'member', dataBase64: Buffer.from('x').toString('base64') }),
    });
    assert.equal(up.status, 201);
    const newId = (await up.json()).sticker.id;

    const pub = await fetch(base + '/api/publish', {
      method: 'POST',
      headers: hdr,
      body: JSON.stringify({ album: mainKey, target: 'main_group', name: '独立工坊包', ids: [id1, id2, newId], captionMode: 'none' }),
    });
    assert.equal(pub.status, 200);
    assert.equal(bridgeCalls.length, 1);
    assert.equal(bridgeCalls[0].albumKey, mainKey);

    // Member isolation
    const mLogin = await fetch(base + '/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Workshop-Request': '1' },
      body: JSON.stringify({ token: memberToken }),
    });
    assert.equal(mLogin.status, 200);
    const mCookie = mLogin.headers.get('set-cookie').split(';')[0];
    const mAlbums = (await (await fetch(base + '/api/albums', { headers: { Cookie: mCookie } })).json()).albums;
    assert.equal(mAlbums.length, 1);
    assert.equal((await fetch(`${base}/api/stickers?album=${ownerKey}`, { headers: { Cookie: mCookie } })).status, 404);
  } finally {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Google Cloudflare Access SSO and granular member token permissions with live revocation', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'standalone-ws-sso-'));
  const lifeFile = join(dir, 'lab-life-state.json');
  const mainGroup = '120363000000000001@g.us';
  const mainGroupFile = join(dir, 'pubg-review-group-target');
  writeFileSync(mainGroupFile, mainGroup + '\n');
  const mainAlbum = new WorkshopAlbum(lifeFile + '.stickers-' + albumSuffix(mainGroup) + '.sqlite');
  const id1 = mainAlbum.save(makeWebp(10), { description: '初始图', source: 'main' }, 1000);

  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'test-kid-1', alg: 'RS256', use: 'sig' };
  const teamName = 'test-team';
  const aud = 'test-aud-123';
  const makeJwt = (payload) => {
    const h = Buffer.from(JSON.stringify({ alg: 'RS256', kid: 'test-kid-1' })).toString('base64url');
    const p = Buffer.from(JSON.stringify(payload)).toString('base64url');
    const sig = sign('RSA-SHA256', Buffer.from(`${h}.${p}`), privateKey).toString('base64url');
    return `${h}.${p}.${sig}`;
  };

  const cfAccess = createCfAccessVerifier({
    teamName,
    aud,
    adminEmails: ['owner@example.com'],
    fetchImpl: async () => new Response(JSON.stringify({ keys: [jwk] }), { status: 200 }),
  });

  const server = createStandaloneWorkshopServer({
    lifeFile,
    mainGroupFile,
    ownerTargetFile: join(dir, 'missing-owner'),
    cfAccess,
    convert: async () => ({ bytes: makeWebp(11), animated: false }),
    publishViaBridge: async () => ({ delivered: true, count: 1 }),
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;
  const mainKey = albumSuffix(mainGroup);

  try {
    // Unauthorized email rejected
    const badJwt = makeJwt({
      iss: `https://${teamName}.cloudflareaccess.com`,
      aud: [aud],
      email: 'stranger@example.com',
      exp: Math.floor(Date.now() / 1000) + 300,
    });
    assert.equal((await fetch(base + '/auth/google', { headers: { 'cf-access-jwt-assertion': badJwt }, redirect: 'manual' })).status, 403);

    // Valid owner Google JWT -> 302 + admin cookie
    const goodJwt = makeJwt({
      iss: `https://${teamName}.cloudflareaccess.com`,
      aud: [aud],
      email: 'owner@example.com',
      exp: Math.floor(Date.now() / 1000) + 300,
    });
    const ssoRes = await fetch(base + '/auth/google', { headers: { 'cf-access-jwt-assertion': goodJwt }, redirect: 'manual' });
    assert.equal(ssoRes.status, 302);
    const adminCookie = ssoRes.headers.get('set-cookie').split(';')[0];
    const adminHdr = { Cookie: adminCookie, 'X-Workshop-Request': '1', 'Content-Type': 'application/json' };

    // Admin creates a member token with upload ONLY
    const createRes = await fetch(base + '/api/tokens', {
      method: 'POST',
      headers: adminHdr,
      body: JSON.stringify({ label: '画师口令', permissions: { upload: true, edit: false, delete: false } }),
    });
    assert.equal(createRes.status, 201);
    const created = (await createRes.json()).token;

    // Member logs in with that token
    const mLogin = await fetch(base + '/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Workshop-Request': '1' },
      body: JSON.stringify({ token: created.token }),
    });
    assert.equal(mLogin.status, 200);
    const mCookie = mLogin.headers.get('set-cookie').split(';')[0];
    const mHdr = { Cookie: mCookie, 'X-Workshop-Request': '1', 'Content-Type': 'application/json' };

    // Member CAN upload, CANNOT edit or delete
    const up = await fetch(base + '/api/stickers', {
      method: 'POST',
      headers: mHdr,
      body: JSON.stringify({ album: mainKey, description: '画师新作', source: 'member', dataBase64: Buffer.from('a').toString('base64') }),
    });
    assert.equal(up.status, 201);
    assert.equal((await fetch(`${base}/api/stickers/${id1}`, { method: 'PATCH', headers: mHdr, body: JSON.stringify({ album: mainKey, description: '改名' }) })).status, 403);
    assert.equal((await fetch(`${base}/api/stickers/${id1}?album=${mainKey}`, { method: 'DELETE', headers: mHdr })).status, 403);

    // Admin enables edit + delete live -> member immediately allowed without re-login
    assert.equal((await fetch(`${base}/api/tokens/${created.id}`, {
      method: 'PATCH',
      headers: adminHdr,
      body: JSON.stringify({ permissions: { edit: true, delete: true } }),
    })).status, 200);
    assert.equal((await fetch(`${base}/api/stickers/${id1}`, { method: 'PATCH', headers: mHdr, body: JSON.stringify({ album: mainKey, description: '已改名' }) })).status, 200);
    assert.equal((await fetch(`${base}/api/stickers/${id1}?album=${mainKey}`, { method: 'DELETE', headers: mHdr })).status, 200);

    // Admin revokes token -> member immediately gets 401
    assert.equal((await fetch(`${base}/api/tokens/${created.id}`, { method: 'DELETE', headers: adminHdr })).status, 200);
    assert.equal((await fetch(base + '/api/albums', { headers: { Cookie: mCookie } })).status, 401);
  } finally {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('LLM semantic search ranks real IDs, filters hallucinations, and fails closed without substring fallback', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'standalone-ws-search-'));
  const lifeFile = join(dir, 'lab-life-state.json');
  const mainGroup = '120363000000000001@g.us';
  const mainGroupFile = join(dir, 'pubg-review-group-target');
  writeFileSync(mainGroupFile, mainGroup + '\n');
  const mainAlbum = new WorkshopAlbum(lifeFile + '.stickers-' + albumSuffix(mainGroup) + '.sqlite');
  const id1 = mainAlbum.save(makeWebp(21), { description: '红莉栖捂额头叹气', source: 'main' }, 1000);
  const id2 = mainAlbum.save(makeWebp(22), { description: '真由理开心转圈', source: 'mayuri' }, 2000);
  const adminToken = ensureTokenFile(join(dir, 'sticker-workshop-admin.token'), 24);

  let mode = 'ok';
  const llmSearcher = createLlmStickerSearcher({
    apiKey: 'fixture-key',
    model: 'amadeus-workshop-combo',
    fetchImpl: async () => {
      if (mode === 'fault') return new Response('upstream error', { status: 500 });
      return new Response(JSON.stringify({
        choices: [{ message: { content: JSON.stringify({ ids: [id2, 'deadbeef', id1, id2], summary: '情绪贴纸' }) } }],
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    },
  });

  const server = createStandaloneWorkshopServer({
    lifeFile,
    mainGroupFile,
    ownerTargetFile: join(dir, 'missing-owner'),
    llmSearcher,
    publishViaBridge: async () => ({ delivered: true, count: 1 }),
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;
  const mainKey = albumSuffix(mainGroup);

  try {
    const login = await fetch(base + '/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Workshop-Request': '1' },
      body: JSON.stringify({ token: adminToken }),
    });
    const cookie = login.headers.get('set-cookie').split(';')[0];
    const hdr = { Cookie: cookie, 'X-Workshop-Request': '1', 'Content-Type': 'application/json' };

    const okRes = await fetch(base + '/api/search', {
      method: 'POST',
      headers: hdr,
      body: JSON.stringify({ album: mainKey, query: '表达情绪的表情包' }),
    });
    assert.equal(okRes.status, 200);
    const okData = await okRes.json();
    assert.deepEqual(okData.ids, [id2, id1]);
    assert.equal(okData.summary, '情绪贴纸');

    mode = 'fault';
    const faultRes = await fetch(base + '/api/search', {
      method: 'POST',
      headers: hdr,
      body: JSON.stringify({ album: mainKey, query: '红莉栖' }),
    });
    assert.equal(faultRes.status, 503);
    assert.equal((await faultRes.json()).error, 'llm_search_unavailable');
  } finally {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
