import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import type { OpenClawPluginApi } from 'openclaw/plugin-sdk/core';
import { registerDeliveryBoundary, type WhatsAppDeliveryPort } from '../src/delivery-boundary.js';
import { StickerAlbum } from '../src/sticker-album.js';
import { TEST_GROUP_IDS } from '../src/thinking-level.js';

const group = [...TEST_GROUP_IDS][0]!;
const image = Buffer.from('524946462e000000574542505650384c220000002fffc17f100750d55695a880018140b2bff70c45f43fe33ffff9cf7ffef39ffffc1f','hex');

function fixture(t: TestContext, stock = 1) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'duel-')));
  const old = process.env.OPENCLAW_9ROUTER_API_KEY;
  process.env.OPENCLAW_9ROUTER_API_KEY = 'fixture';
  t.after(() => {
    if (old === undefined) delete process.env.OPENCLAW_9ROUTER_API_KEY;
    else process.env.OPENCLAW_9ROUTER_API_KEY = old;
    rmSync(root, { recursive: true, force: true });
  });
  const file = join(root, 'life.json');
  const inboundSticker = join(root, 'media/inbound/opponent.webp');
  mkdirSync(join(root, 'media/inbound'), { recursive: true });
  writeFileSync(inboundSticker, image);
  const album = new StickerAlbum(file, group);
  const add = (i: number) => {
    const bytes = Buffer.from(image);
    bytes[27] = i;
    return album.save(bytes, { source: 'member', description: '猫猫挥手' + i }, Date.now() - 60000 + i);
  };
  for (let i = 1; i <= stock; ++i) add(i);
  type Input = { type: 'text'; text: string } | { type: 'image_url'; image_url: { url: string } };
  const requests: { model: string; tools?: unknown; messages: [{ content: string }, { content: Input[] }] }[] = [];
  const sent: Buffer[] = [];
  const f = { active: true, delivered: 0, answer: () => '{"n":1}', receipt: async (): Promise<{ messageId?: string }> => ({ messageId: 'out' }) };
  const api = {
    config: {}, pluginConfig: { labLifeStateFile: file }, on() {}, logger: { info() {}, warn() {} },
    runtime: { state: { resolveStateDir: () => root } },
  } as unknown as OpenClawPluginApi;
  const boundary = registerDeliveryBoundary(api, { duelFetch: async (_, options) => {
    requests.push(JSON.parse(String(options?.body)));
    return Response.json({ choices: [{ message: { content: f.answer() } }] });
  } });
  const seats: ('secondary'|'okabe'|'mayuri')[] = ['secondary','okabe','mayuri'];
  const duel = boundary.stickerDuel;
  duel.route(group, randomUUID(), 'start', false, seats);
  const stop = () => duel.route(group, randomUUID(), 'stop', false, seats);
  const unexpected = async () => { throw Error('unexpected fallback'); };
  const turn = (overrides: Partial<WhatsAppDeliveryPort> = {}) => {
    const messageId = randomUUID();
    duel.route(group, messageId, undefined, true, seats, 'okabe');
    const plan = boundary.createWhatsAppPlan({
      sessionKey: 'agent:okabe:whatsapp:group:' + group + ':thread:whatsapp-account-okabe',
      accountId: 'okabe', conversationId: group, messageId, inboundVoice: false, inboundSticker,
      start() {}, stop() {}, sendText: unexpected, sendVoice: unexpected, sendImage: unexpected, sendDocument: unexpected,
      async sendSavedSticker(bytes) { sent.push(bytes); return f.receipt(); },
      delivered() { f.delivered++; },
      ...overrides,
    });
    return () => plan.playDuelSticker(() => f.active);
  };
  return { f, requests, album, add, file, sent, turn, stop, inboundSticker };
}

test('one image and every eligible local description, stable numbering and exactly one receipted send', async t => {
  const { f, requests, album, add, file, sent, turn } = fixture(t, 41);
  new StickerAlbum(file, 'elsewhere').save(image, { source: 'main', description: '别的群' });
  album.markUsed(album.list()[0]!.id);
  const selected = album.list().at(-1)!;
  const play = turn();
  f.answer = () => { add(42); return '{"n":40}'; };
  assert.deepEqual(await Promise.all([play(), play()]), ['sent', 'sent']);
  assert.equal(await play(), 'sent');
  assert.equal(requests.length, 1);
  const { model, messages, tools } = requests[0]!;
  assert.equal(model, 'arthur-combo');
  assert.equal(tools, undefined);
  assert.equal(messages.length, 2);
  assert.match(messages[0].content, /okabe/);
  assert.equal(messages[1].content.length, 2);
  const [catalog, photo] = messages[1].content;
  assert.ok(catalog?.type === 'text' && photo?.type === 'image_url');
  assert.equal(photo.image_url.url, 'data:image/webp;base64,' + image.toString('base64'));
  assert.deepEqual(catalog.text.split('\n'), Array.from({ length: 40 }, (_, i) => (i + 1) + ' 猫猫挥手' + (40 - i)));
  assert.deepEqual(sent, [album.take(selected.id)]);
  assert.equal(f.delivered, 1);
  assert.equal(album.list().find(c => c.id === selected.id)?.uses, 1);
});

test('bad model choices and errors never cause a random sticker or another model request', async t => {
  const { f, requests, sent, turn } = fixture(t);
  const outputs = ['{}', 'null', '1', '{"n":"1"}', '{"n":1.1}', '{"n":0}', '{"n":2}', '{"n":1,"tool":true}', 'not JSON', ''];
  for (const output of outputs) {
    f.answer = () => output;
    assert.equal(await turn()(), 'failed');
  }
  f.answer = () => { throw Error('offline'); };
  assert.equal(await turn()(), 'failed');
  assert.equal(requests.length, outputs.length + 1);
  assert.equal(sent.length, 0);
});

test('a wrong seat, room, voice, unknown message or invalid file cannot run the visual picker', async t => {
  const { requests, turn, inboundSticker, file } = fixture(t);
  for (const change of [{ accountId: 'mayuri' }, { conversationId: 'elsewhere' }, { inboundVoice: true },
    { messageId: 'unseated' }, { sessionKey: 'agent:main:whatsapp:group:' + group }]) {
    assert.equal(await turn(change)(), 'stale');
  }
  writeFileSync(file, image);
  assert.equal(await turn({ inboundSticker: file })(), 'failed');
  writeFileSync(inboundSticker, image.subarray(0, 28));
  assert.equal(await turn()(), 'failed');
  assert.equal(requests.length, 0);
});

test('an empty or cooling album takes the creative route without calling the picker', async t => {
  const { requests, album, add, turn } = fixture(t, 0);
  assert.equal(await turn()(), 'empty');
  album.markUsed(add(1));
  assert.equal(await turn()(), 'empty');
  assert.equal(requests.length, 0);
});

test('a simultaneous play, lost lease or stop cancels the selection before sending', async t => {
  const { f, album, sent, turn, stop } = fixture(t, 2);
  for (const cancel of [() => album.markUsed(album.list()[0]!.id), () => { f.active = false; }, stop]) {
    f.active = true;
    f.answer = () => { cancel(); return '{"n":1}'; };
    assert.equal(await turn()(), 'stale');
  }
  assert.equal(sent.length, 0);
});

test('a missing or uncertain receipt never repeats a send or consumes a sticker', async t => {
  const { f, album, sent, turn, requests } = fixture(t);
  for (const receipt of [async () => ({}), async () => { throw Error('unknown'); }]) {
    f.receipt = receipt;
    const play = turn();
    assert.equal(await play(), 'failed');
    assert.equal(await play(), 'failed');
  }
  assert.equal(sent.length, 2);
  assert.equal(requests.length, 2);
  assert.equal(f.delivered, 0);
  assert.equal(album.list()[0]?.uses, 0);
});

test('overlapping rounds cannot send the same selection while the first receipt is pending', async t => {
  const { f, sent, turn } = fixture(t);
  let begin!: () => void, finish!: () => void;
  const started = new Promise<void>(resolve => { begin = resolve; });
  const release = new Promise<void>(resolve => { finish = resolve; });
  f.receipt = async () => {
    begin();
    await release;
    return { messageId: 'first' };
  };
  const first = turn()();
  await started;
  try {
    assert.equal(await turn()(), 'stale');
  } finally {
    finish();
  }
  assert.equal(await first, 'sent');
  assert.equal(sent.length, 1);
  assert.equal(f.delivered, 1);
});
