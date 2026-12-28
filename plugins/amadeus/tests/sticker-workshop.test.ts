import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { StickerAlbum } from '../src/sticker-album.js';
import { publishStickers } from '../src/sticker-publication.js';
import {
  WORKSHOP_PREFIX,
  createWorkshopHandler,
  ensureWorkshopAdminToken,
  setWorkshopMemberToken,
} from '../src/sticker-workshop.js';

function makeWebp(tag: number): Buffer {
  const blob = Buffer.from(
    '524946462e000000574542505650384c220000002fffc17f100750d55695a880018140b2bff70c45f43fe33ffff9cf7ffef39ffffc1f',
    'hex',
  );
  const padded = Buffer.concat([blob, Buffer.from('4a554e4b020000000000', 'hex')]);
  padded.writeUInt32LE(padded.length - 8, 4);
  padded.writeUInt16LE(tag, padded.length - 2);
  return padded;
}

test('workshop supports admin CRUD, PNG auto-conversion, collections, fresh stickerPackId publish, and member isolation', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'lab-workshop-'));
  const lifeFile = join(dir, 'life.json');
  const mainGroup = '120363000000000001@g.us';
  const ownerDigits = '8613800138000';
  const ownerScope = `agent:main:whatsapp:secondary:direct:+${ownerDigits}`;

  const mainAlbum = new StickerAlbum(lifeFile, mainGroup);
  const ownerAlbum = new StickerAlbum(lifeFile, ownerScope);
  const webp1 = makeWebp(1);
  const webp2 = makeWebp(2);
  const ownerWebp = makeWebp(3);
  const convertedWebp = makeWebp(4);
  const pngUpload = Buffer.from('fake-png-bytes');

  const id1 = mainAlbum.save(webp1, { description: '红莉栖吐槽', source: 'main' }, 1000);
  const id2 = mainAlbum.save(webp2, { description: '真由理开心', source: 'mayuri' }, 2000);
  ownerAlbum.save(ownerWebp, { description: '私聊专属图', source: 'member' }, 3000);

  const adminToken = ensureWorkshopAdminToken(lifeFile);
  const memberToken = setWorkshopMemberToken(lifeFile);
  const publishedKeys: string[] = [];
  const publishedModes: string[] = [];
  const previewPackIds: string[] = [];

  const handler = createWorkshopHandler({
    lifeFile: () => lifeFile,
    mainGroup: () => mainGroup,
    ownerDigits: async () => ownerDigits,
    ownerSender: () => ({
      async assertSendReady() {},
      async sendOwnerStickerPack(_to, pack, messageId) {
        previewPackIds.push(pack.stickerPackId);
        return { messageId, providerAccepted: true, delivered: true };
      },
    }),
    publishToMain: async ({ key, name, captionMode, customCaption }) => {
      publishedKeys.push(key);
      publishedModes.push(captionMode + ':' + (customCaption ?? ''));
      return { name, caption: customCaption ?? '', messageId: key.slice(0, 32).toUpperCase(), delivered: true };
    },
    publishSingleToMain: async ({ key }) => ({ messageId: key.slice(0, 32).toUpperCase(), providerAccepted: true }),
    convert: async (raw) => {
      assert.equal(raw.equals(pngUpload), true);
      return { bytes: convertedWebp, animated: false };
    },
    prepare: async (name, id) => ({
      name, stickerPackId: id, trayIconFileName: id + '.png', stickers: [],
      archive: Buffer.from('zip'), preview: Buffer.from('png'),
    }),
  });

  const server = createServer((req, res) => {
    void handler(req, res).then((handled) => {
      if (!handled) { res.statusCode = 404; res.end('not found'); }
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as { port: number };
  const base = `http://127.0.0.1:${port}${WORKSHOP_PREFIX}`;

  try {
    // 1. HTML served & unauthenticated API rejected
    const htmlRes = await fetch(base + '/');
    assert.equal(htmlRes.status, 200);
    assert.match(await htmlRes.text(), /贴纸工坊/);
    assert.equal((await fetch(base + '/api/albums')).status, 401);

    // 2. CSRF header & cross-origin blocked
    const noHeader = await fetch(base + '/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: adminToken }),
    });
    assert.equal(noHeader.status, 403);

    const badOrigin = await fetch(base + '/api/auth/login', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Workshop-Request': '1',
        Origin: 'https://evil.example',
      },
      body: JSON.stringify({ token: adminToken }),
    });
    assert.equal(badOrigin.status, 403);

    // 3. Admin login & sees both albums
    const adminLogin = await fetch(base + '/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Workshop-Request': '1' },
      body: JSON.stringify({ token: adminToken }),
    });
    assert.equal(adminLogin.status, 200);
    const adminCookie = adminLogin.headers.get('set-cookie')!.split(';')[0]!;
    const adminHeaders = { Cookie: adminCookie, 'X-Workshop-Request': '1', 'Content-Type': 'application/json' };

    const adminAlbums = await (await fetch(base + '/api/albums', { headers: { Cookie: adminCookie } })).json() as {
      albums: { key: string; label: string; isMain: boolean; count: number }[];
    };
    assert.equal(adminAlbums.albums.length, 2);
    assert.equal(adminAlbums.albums[0]!.isMain, true);
    const mainKey = adminAlbums.albums[0]!.key;
    const ownerKey = adminAlbums.albums[1]!.key;

    // 4. Upload PNG -> auto-converts to compliant 512x512 WebP
    const uploadRes = await fetch(base + '/api/stickers', {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({
        album: mainKey,
        description: '上传的黄色方块',
        source: 'member',
        dataBase64: pngUpload.toString('base64'),
      }),
    });
    assert.equal(uploadRes.status, 201);
    const uploaded = (await uploadRes.json() as { sticker: { id: string; animated: boolean; description: string } }).sticker;
    assert.equal(uploaded.animated, false);
    assert.equal(uploaded.description, '上传的黄色方块');

    // 5. Image endpoint returns webp with immutable cache
    const imgRes = await fetch(`${base}/api/stickers/${uploaded.id}/image?album=${mainKey}`, {
      headers: { Cookie: adminCookie },
    });
    assert.equal(imgRes.status, 200);
    assert.equal(imgRes.headers.get('content-type'), 'image/webp');
    assert.match(imgRes.headers.get('cache-control') ?? '', /immutable/);

    // 6. Edit description & source
    const patchRes = await fetch(`${base}/api/stickers/${id1}`, {
      method: 'PATCH',
      headers: adminHeaders,
      body: JSON.stringify({ album: mainKey, description: '红莉栖经典吐槽', source: 'member' }),
    });
    assert.equal(patchRes.status, 200);
    assert.equal((await patchRes.json() as { sticker: { description: string } }).sticker.description, '红莉栖经典吐槽');

    // 7. Save collection, publish twice -> fresh unique keys each time
    const colRes = await fetch(base + '/api/collections', {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ album: mainKey, name: '研究所精选', stickerIds: [id1, id2, uploaded.id] }),
    });
    assert.equal(colRes.status, 200);
    const colId = (await colRes.json() as { collection: { id: string } }).collection.id;

    for (const mode of ['none', 'custom'] as const) {
      const pubRes = await fetch(base + '/api/publish', {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({
          album: mainKey,
          target: 'main_group',
          name: '研究所精选',
          ids: [id1, id2, uploaded.id],
          captionMode: mode,
          ...(mode === 'custom' ? { caption: '新整理的一包贴纸' } : {}),
          collectionId: colId,
        }),
      });
      assert.equal(pubRes.status, 200);
    }
    assert.equal(publishedKeys.length, 2);
    assert.notEqual(publishedKeys[0], publishedKeys[1]);
    assert.deepEqual(publishedModes, ['none:', 'custom:新整理的一包贴纸']);

    // 8. Owner preview also generates a fresh stickerPackId
    const prevRes = await fetch(base + '/api/publish', {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ album: mainKey, target: 'owner_preview', name: '预览测试', ids: [id1, id2] }),
    });
    assert.equal(prevRes.status, 200);
    assert.equal(previewPackIds.length, 1);

    // 9. Delete sticker prunes it from saved collection
    const delRes = await fetch(`${base}/api/stickers/${uploaded.id}?album=${mainKey}`, {
      method: 'DELETE',
      headers: { Cookie: adminCookie, 'X-Workshop-Request': '1' },
    });
    assert.equal(delRes.status, 200);
    const afterList = await (await fetch(`${base}/api/stickers?album=${mainKey}`, { headers: { Cookie: adminCookie } })).json() as {
      collections: { stickerIds: string[] }[];
    };
    assert.deepEqual(afterList.collections[0]!.stickerIds, [id1, id2]);

    // 10. Member login: strictly isolated to Main Group, cannot delete/upload/preview, rate-limited on publish
    const memberLogin = await fetch(base + '/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Workshop-Request': '1' },
      body: JSON.stringify({ token: memberToken }),
    });
    assert.equal(memberLogin.status, 200);
    const memberCookie = memberLogin.headers.get('set-cookie')!.split(';')[0]!;
    const memberHeaders = { Cookie: memberCookie, 'X-Workshop-Request': '1', 'Content-Type': 'application/json' };

    const memberAlbums = await (await fetch(base + '/api/albums', { headers: { Cookie: memberCookie } })).json() as {
      albums: { key: string; isMain: boolean }[];
    };
    assert.equal(memberAlbums.albums.length, 1);
    assert.equal(memberAlbums.albums[0]!.isMain, true);

    assert.equal((await fetch(`${base}/api/stickers?album=${ownerKey}`, { headers: { Cookie: memberCookie } })).status, 404);
    assert.equal((await fetch(`${base}/api/stickers/${id1}?album=${mainKey}`, { method: 'DELETE', headers: memberHeaders })).status, 403);
    assert.equal((await fetch(base + '/api/publish', {
      method: 'POST',
      headers: memberHeaders,
      body: JSON.stringify({ album: mainKey, target: 'owner_preview', name: '越权测试', ids: [id1, id2] }),
    })).status, 403);

    for (let i = 0; i < 3; i++) {
      const r = await fetch(base + '/api/publish', {
        method: 'POST',
        headers: memberHeaders,
        body: JSON.stringify({ album: mainKey, target: 'main_group', name: '群友合集', ids: [id1, id2], captionMode: 'none' }),
      });
      assert.equal(r.status, 200);
    }
    const throttled = await fetch(base + '/api/publish', {
      method: 'POST',
      headers: memberHeaders,
      body: JSON.stringify({ album: mainKey, target: 'main_group', name: '群友合集', ids: [id1, id2], captionMode: 'none' }),
    });
    assert.equal(throttled.status, 429);
  } finally {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('publishStickers supports captionMode none and custom without invoking compose', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'lab-pub-modes-'));
  const lifeFile = join(dir, 'life.json');
  const group = '120363000000000002@g.us';
  const album = new StickerAlbum(lifeFile, group);
  const cards = [
    { bytes: makeWebp(11), description: '一' },
    { bytes: makeWebp(12), description: '二' },
  ];
  let composeCalls = 0;
  const captions: string[] = [];
  const makeJob = (key: string) => ({
    group, key, album, names: [],
    current: () => true,
    compose: async () => { composeCalls++; return '{}'; },
    prepare: async (name: string, id: string) => ({
      name, stickerPackId: id, trayIconFileName: id + '.png', stickers: [],
      archive: Buffer.from('z'), preview: Buffer.from('p'),
    }),
    sender: () => ({
      async assertSendReady() {},
      async publishMainStickerPack(_g: string, _p: unknown, id: string) { return { providerAccepted: true, messageId: id, delivered: true }; },
      async sendStickerCaption(_g: string, text: string, id: string) { captions.push(text); return { providerAccepted: true, messageId: id }; },
    }),
  });
  try {
    const noneRes = await publishStickers(makeJob('mode-none-1'), cards, '纯包合集', { captionMode: 'none' });
    assert.equal(noneRes?.caption, '');
    assert.equal(composeCalls, 0);
    assert.deepEqual(captions, []);

    const customRes = await publishStickers(makeJob('mode-custom-1'), cards, '自定义文案包', {
      captionMode: 'custom',
      customCaption: '大家收一下这波整理的表情包',
    });
    assert.equal(customRes?.caption, '大家收一下这波整理的表情包');
    assert.equal(composeCalls, 0);
    assert.deepEqual(captions, ['大家收一下这波整理的表情包']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
