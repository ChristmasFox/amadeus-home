import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { StickerAlbum, albumSuffix } from '../src/sticker-album.js';
import { publishStickers } from '../src/sticker-publication.js';
import {
  INTERNAL_PUBLISH_PATH,
  createInternalPublishHandler,
  ensureTokenFile,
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

test('internal publish bridge requires bridge token and emits fresh stickerPackId per publish', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'lab-ws-bridge-'));
  const lifeFile = join(dir, 'life.json');
  const mainGroup = '120363000000000001@g.us';
  const albumKey = albumSuffix(mainGroup);
  const album = new StickerAlbum(lifeFile, mainGroup);
  const id1 = album.save(makeWebp(1), { description: '红莉栖吐槽', source: 'main' }, 1000);
  const id2 = album.save(makeWebp(2), { description: '真由理开心', source: 'mayuri' }, 2000);
  const bridgeToken = ensureTokenFile(join(dir, 'sticker-workshop-bridge.token'), 32);

  const keys: string[] = [];
  const modes: string[] = [];
  const previewPackIds: string[] = [];
  const handler = createInternalPublishHandler({
    lifeFile: () => lifeFile,
    mainGroup: () => mainGroup,
    ownerDigits: async () => '8613800138000',
    ownerSender: () => ({
      async assertSendReady() {},
      async sendOwnerStickerPack(_to, pack, messageId) {
        previewPackIds.push(pack.stickerPackId);
        return { messageId, providerAccepted: true, delivered: true };
      },
    }),
    publishToMain: async ({ key, name, captionMode, customCaption }) => {
      keys.push(key);
      modes.push(captionMode + ':' + (customCaption ?? ''));
      return { name, caption: customCaption ?? '', messageId: key.slice(0, 32).toUpperCase(), delivered: true };
    },
    publishSingleToMain: async ({ key }) => ({ messageId: key.slice(0, 32).toUpperCase(), providerAccepted: true }),
    prepare: async (name, id) => ({
      name, stickerPackId: id, trayIconFileName: id + '.png', stickers: [],
      archive: Buffer.from('z'), preview: Buffer.from('p'),
    }),
  });

  const server = createServer((req, res) => {
    void handler(req, res).then((handled) => {
      if (!handled) { res.statusCode = 404; res.end(); }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as { port: number };
  const url = `http://127.0.0.1:${port}${INTERNAL_PUBLISH_PATH}`;

  try {
    assert.equal((await fetch(url, { method: 'POST', body: '{}' })).status, 401);
    for (const mode of ['none', 'custom'] as const) {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${bridgeToken}` },
        body: JSON.stringify({
          albumKey, target: 'main_group', name: '研究所合集', ids: [id1, id2],
          captionMode: mode, ...(mode === 'custom' ? { caption: '大家收图' } : {}),
        }),
      });
      assert.equal(res.status, 200);
    }
    assert.equal(keys.length, 2);
    assert.notEqual(keys[0], keys[1]);
    assert.deepEqual(modes, ['none:', 'custom:大家收图']);

    const prev = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${bridgeToken}` },
      body: JSON.stringify({ albumKey, target: 'owner_preview', name: '预览包', ids: [id1, id2] }),
    });
    assert.equal(prev.status, 200);
    assert.equal(previewPackIds.length, 1);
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
    review: async (_: string, data: object) => ({ approved: (data as {rows: string[]}).rows.map(() => true) }),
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
