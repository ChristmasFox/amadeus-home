import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { StickerAlbum } from '../src/sticker-album.js';

const minute = 60_000;
const hour = 60 * minute;
const info = { description: '打瞌睡', source: 'mayuri' } as const;

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'lab-album-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return { root, open: (group = 'group-one') => new StickerAlbum(join(root, 'life.json'), group) };
}

function image(tag = 1) {
  const blob = Buffer.from(
    '524946462e000000574542505650384c220000002fffc17f100750d55695a880018140b2bff70c45f43fe33ffff9cf7ffef39ffffc1f',
    'hex',
  );
  const padded = Buffer.concat([blob, Buffer.from('4a554e4b020000000000', 'hex')]);
  padded.writeUInt32LE(padded.length - 8, 4);
  padded.writeUInt16LE(tag, padded.length - 2);
  return padded;
}

test('group-local album persists an explicit annotation without carrying input blobs in the list', (t) => {
  const { root, open } = fixture(t);
  const id = open().save(image(), info, 10);
  assert.match(id, /^[a-f0-9]{8}$/);
  assert.equal(open().save(image(), { source: 'member', description: '晚安\n猫' }, 20), id);
  assert.equal(open().save(image(), info, 30), id);
  assert.deepEqual(open().list(), [{ id, description: '晚安 猫', source: 'member', uses: 0, lastUsed: 0 }]);
  assert.deepEqual(open().take(id), image());
  assert.equal(open('another').take(id), undefined);
  assert.deepEqual(open('another').list(), []);
  const [file] = readdirSync(root);
  assert.ok(file && !file.includes('group-one'));
  assert.equal(statSync(join(root, file)).mode & 0o777, 0o600);
});

test('reservations gate all accounts and only delivered uses advance counters', (t) => {
  const { open } = fixture(t);
  const a = open().save(image(), info, 0);
  const b = open().save(image(2), info, 0);
  assert.equal(open().reserve('deadbeef', 0), undefined);
  assert.deepEqual(open().reserve(a, 0), image());
  assert.equal(open().reserve(b, 44 * minute), undefined);
  assert.equal(
    open()
      .list()
      .find((item) => item.id === a)?.uses,
    0,
  );
  assert.deepEqual(open().available(44 * minute), []);
  assert.deepEqual(
    open()
      .available(45 * minute)
      .map((item) => item.id),
    [b],
  );
  assert.ok(open().reserve(b, 45 * minute));
  open().markUsed(a, minute);
  assert.equal(open().list(1)[0]?.uses, 1);
  assert.equal(open().reserve(a, 12 * hour), undefined);
  assert.ok(open().reserve(a, 12 * hour + minute));
  assert.equal(open().reserve(b, 23 * hour), undefined);
  assert.ok(open().reserve(b, 24 * hour));
  assert.ok(open().claimCreation(24 * hour));
  assert.equal(open().claimCreation(36 * hour - 1), false);
  assert.ok(open('another').claimCreation(47 * hour));
  assert.ok(open().claimCreation(36 * hour));
  assert.equal(open().claimCreation(48 * hour - 1), false);
  assert.ok(open().claimCreation(48 * hour));
});

test('invalid, oversized and animated containers cannot enter the album', (t) => {
  const { open } = fixture(t);
  const wide = image();
  wide.writeUInt16LE(0x200, 21);
  const animated = Buffer.concat([image(), Buffer.from('414e4d4600000000', 'hex')]);
  animated.writeUInt32LE(animated.length - 8, 4);
  for (const blob of [
    Buffer.alloc(100_001),
    Buffer.from('not an image'),
    image().subarray(0, 35),
    wide,
    animated,
  ]) {
    assert.throws(() => open().save(blob, info), /invalid_static_sticker/);
  }
  assert.deepEqual(open().list(), []);
});

test('eviction keeps member annotations and prefers less-used stickers', (t) => {
  const { open } = fixture(t);
  const album = open();
  const member = album.save(image(), { ...info, source: 'member' }, 1);
  const popular = album.save(image(2), info, 2);
  album.markUsed(popular, 3);
  const cold = album.save(image(3), info, 4);
  for (let n = 4; n <= 121; n++) album.save(image(n), info, n + 2);
  assert.equal(album.list().length, 120);
  assert.ok(album.take(member));
  assert.ok(album.take(popular));
  assert.equal(album.take(cold), undefined);
});
