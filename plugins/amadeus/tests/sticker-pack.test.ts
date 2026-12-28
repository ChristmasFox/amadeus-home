import assert from 'node:assert/strict';
import test from 'node:test';
import { packDelivery } from '../src/sticker-pack.js';

const params = { name: 'Lab', stickers: ['YQ==', 'Yg=='], idempotencyKey: 'pack-fixture-01' };
const account = '1' + '0'.repeat(10);
const prepare = async (name: string, id: string) => ({
  name, stickerPackId: id, trayIconFileName: id + '.png', stickers: [],
  archive: Buffer.from('archive'), preview: Buffer.from('preview'),
});

test('one pack goes to the configured owner only and never falls back to individual cards', async () => {
  const calls: string[] = [];
  const send = packDelivery(async () => account, () => ({
    async assertSendReady(to) { calls.push(to); },
    async sendOwnerStickerPack(to, pack, messageId) {
      assert.equal(to, account + '@s.whatsapp.net');
      assert.equal(pack.stickerPackId, messageId);
      assert.equal(pack.name, 'Lab');
      calls.push(messageId);
      return { providerAccepted: true, messageId, delivered: true };
    },
  }), prepare);
  for (const overrides of [
    { group: 'test@g.us' }, { to: 'peer' }, { accountId: 'mayuri' }, { name: ' ' }, { idempotencyKey: '' },
    { stickers: ['YQ=='] }, { stickers: ['YQ==', 'YQ=='] }, { stickers: ['YQ==', '?'] },
    { stickers: Array.from({length: 10}, (_, i) => Buffer.of(i).toString('base64')) },
  ]) await assert.rejects(send({ ...params, ...overrides }), /invalid_request/);
  assert.deepEqual(calls, []);
  const [one, two] = await Promise.all([send(params), send(params)]);
  assert.deepEqual(one, two);
  assert.equal(one.delivered, true);
  assert.deepEqual(calls, [account + '@s.whatsapp.net', one.messageId]);
});

test('pack preview refuses invalid images, owner changes and unconfirmed sends without replay', async () => {
  let calls = 0;
  let target = account;
  const listener = () => ({
    async assertSendReady() {},
    async sendOwnerStickerPack() {
      calls++;
      return { providerAccepted: false, messageId: 'other', delivered: false };
    },
  });
  const owner = async () => target;
  for (const bad of ['', 'test@g.us', '+invalid']) {
    target = bad;
    await assert.rejects(packDelivery(owner, listener, prepare)(params), /owner_unavailable/);
  }
  target = account;
  await assert.rejects(packDelivery(owner, listener, async (...args) => {
    target = '';
    return prepare(args[0], args[1]);
  })(params), /owner_unavailable/);
  target = account;
  await assert.rejects(packDelivery(owner, listener, async () => { throw Error('bad image'); })(params), /bad image/);
  assert.equal(calls, 0);
  const send = packDelivery(owner, listener, prepare);
  await assert.rejects(send(params), /missing_receipt/);
  await assert.rejects(send(params), /missing_receipt/);
  assert.equal(calls, 1);
});

test('pack preview accepts an explicit stickerPackId independent from messageId', async () => {
  const seen: { packId: string; messageId: string }[] = [];
  const send = packDelivery(async () => account, () => ({
    async assertSendReady() {},
    async sendOwnerStickerPack(_to, pack, messageId) {
      seen.push({ packId: pack.stickerPackId, messageId });
      return { providerAccepted: true, messageId, delivered: true };
    },
  }), prepare);
  for (const bad of ['', 'short', 'g'.repeat(32), 'a'.repeat(32), 123]) {
    await assert.rejects(send({ ...params, stickerPackId: bad }), /invalid_request/);
  }
  const sharedPackId = 'F'.repeat(32);
  const first = await send({ ...params, idempotencyKey: 'pack-fixture-02', stickerPackId: sharedPackId });
  const second = await send({ ...params, idempotencyKey: 'pack-fixture-03', stickerPackId: sharedPackId });
  assert.notEqual(first.messageId, second.messageId);
  assert.deepEqual(seen, [
    { packId: sharedPackId, messageId: first.messageId },
    { packId: sharedPackId, messageId: second.messageId },
  ]);
});
