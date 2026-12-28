import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { WorkshopAlbum, albumSuffix } from './album.mjs';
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
    assert.equal((await fetch(base + '/')).status, 200);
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
