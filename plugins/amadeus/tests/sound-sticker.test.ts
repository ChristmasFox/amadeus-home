import assert from 'node:assert/strict';
import test from 'node:test';
import { soundDelivery, opusSeconds } from '../src/sound-sticker.js';

const request = { sticker: 'YQ==', sound: 'Yg==', idempotencyKey: 'sound-preview-01' };
const owner = '1' + '0'.repeat(10);

test('only the current owner can receive one sound preview per key', async () => {
  let sends = 0;
  let target = owner;
  const deliver = soundDelivery(async () => target, () => ({
    async assertSendReady(jid) { assert.equal(jid, owner + '@s.whatsapp.net'); },
    async sendOwnerSoundSticker(jid, payload, messageId) {
      assert.equal(jid, owner + '@s.whatsapp.net');
      assert.deepEqual(payload, { sticker: Buffer.from('a'), sound: Buffer.from('b'), seconds: 3 });
      sends++;
      return { messageId, providerAccepted: true, delivered: true };
    },
  }), async () => {}, async () => 3);
  for (const extra of [{ to: 'peer' }, { accountId: 'mayuri' }, { group: 'other' }, { sound: '' },
    { sound: Buffer.alloc(256001).toString('base64') }, { sticker: '!' }])
    await assert.rejects(deliver({ ...request, ...extra }), /invalid_request/);
  const [a, b] = await Promise.all([deliver(request), deliver(request)]);
  assert.deepEqual(a, b);
  assert.equal(a?.delivered, true);
  target = '';
  await assert.rejects(deliver(request), /owner_unavailable/);
  assert.equal(sends, 1);
});

test('invalid audio and a changed owner stop the send', async () => {
  assert.throws(() => opusSeconds(Buffer.from('bad')), /invalid_audio/);
  let target = owner;
  const deliver = soundDelivery(async () => target, () => ({
    async assertSendReady() { target = ''; },
    async sendOwnerSoundSticker() { return assert.fail('unexpected relay'); },
  }), async () => {}, async () => 1);
  await assert.rejects(deliver(request), /owner_unavailable/);
});
