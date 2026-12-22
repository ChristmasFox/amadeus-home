import assert from 'node:assert/strict';
import test from 'node:test';
import { TEST_GROUP_IDS } from '@agent/identity';
import { animatedStickerDelivery, validateAnimatedSticker } from '../src/animated-sticker.js';

const group = [...TEST_GROUP_IDS][0]!;
const params = { group, buffer: Buffer.of(7).toString('base64'), idempotencyKey: 'animated-fixture-01' };

test('animated sticker preview is test-group only and requires valid bytes and a confirmed send', async () => {
  const calls: string[] = [];
  const send = animatedStickerDelivery(() => ({
    async assertSendReady(target) { calls.push(target); },
    async sendSticker(target, bytes, options, animated) {
      assert.equal(target, group);
      assert.deepEqual(bytes, Buffer.of(7));
      assert.equal(animated, true);
      calls.push(options.messageId);
      return { providerAccepted: true, messageId: options.messageId };
    },
  }), async () => {});
  for (const bad of [{ group: 'another@g.us' }, { buffer: '?' }, { account: 'main' }, { idempotencyKey: '' }]) {
    await assert.rejects(send({ ...params, ...bad }));
  }
  assert.deepEqual(calls, []);
  const [a, b] = await Promise.all([send(params), send(params)]);
  assert.equal(a, b);
  assert.deepEqual(calls, [group, a]);
  const refused = animatedStickerDelivery(() => ({
    async assertSendReady() {}, async sendSticker() { return { providerAccepted: false }; },
  }), async () => {});
  await assert.rejects(refused(params), /missing_receipt/);
  assert.throws(() => validateAnimatedSticker(Buffer.alloc(500001)), /invalid_sticker_size/);
  await assert.rejects(animatedStickerDelivery(() => undefined, async () => {})(params), /mayuri_unavailable/);
});
