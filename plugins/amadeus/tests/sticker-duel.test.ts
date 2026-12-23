import assert from 'node:assert/strict';
import test from 'node:test';
import { StickerDuel } from '../src/sticker-duel.js';

const actors = ['secondary', 'okabe', 'mayuri'] as const;
test('one human sticker selects one actor across three listeners; native target sets the next seat', () => {
  const duel = new StickerDuel();
  const play = (id: string, text = '', sticker = false, target?: typeof actors[number]) =>
    duel.route('room', id, text, sticker, [...actors], target);
  assert.equal(play('no', '他们说来斗图吧'), undefined);
  assert.equal(play('before', '', true), undefined);
  for (let n = 0; n < 3; n++) assert.equal(play('a', '来斗图吧！'), 'secondary');
  assert.equal(play('chat', '今天吃什么'), undefined);
  assert.equal(duel.route('elsewhere','b','',true,[...actors]), undefined);
  assert.equal(play('b', '', true), 'okabe');
  assert.equal(play('a', '来斗图吧！'), 'secondary');
  assert.equal(play('c', '', true), 'mayuri');
  assert.equal(play('d', '', true, 'okabe'), 'okabe');
  assert.equal(play('e', '', true), 'mayuri');
  assert.equal(play('f', '', true), 'secondary');
  assert.equal(duel.turn('room','f')?.number, 6);
  assert.equal(play('end','不斗了'), 'okabe');
  assert.equal(duel.turn('room','end')?.number, 0);
  assert.equal(play('after','',true), undefined);
});

test('duel expires on inactivity, respects enabled actors and ends after twelve human turns', () => {
  const duel = new StickerDuel();
  const seats: ('mayuri'|'secondary')[] = ['secondary', 'mayuri'];
  assert.equal(duel.route('room', 'a', '斗图', false, seats, 'mayuri', 0), 'mayuri');
  assert.equal(duel.route('room', 'b', '', true, seats, undefined, 180000), undefined);
  assert.equal(duel.turn('room','a',180000), undefined);
  for (let i = 0; i < 12; i++) {
    assert.equal(duel.route('room', String(i), i ? '' : '来斗图吧', i > 0, seats), seats[i%2]);
  }
  assert.equal(duel.route('room', 'last', '', true, seats), undefined);
});

test('worker plugin registration does not reset the in-flight WhatsApp game', async () => {
  const { registerDeliveryBoundary } = await import('../src/delivery-boundary.js');
  const api = { on() {}, config: {}, pluginConfig: {}, logger: { warn() {}, info() {} } } as never;
  const first = registerDeliveryBoundary(api).stickerDuel;
  assert.equal(first.route('reload@g.us', 'open', '来斗图吧', false, [...actors]), 'secondary');
  const next = registerDeliveryBoundary(api).stickerDuel;
  assert.equal(next.route('reload@g.us', 'reply', '', true, [...actors]), 'okabe');
});

test('a themed continuation stays in the duel while a request for a pack does not', () => {
  const duel = new StickerDuel();
  const route = (text: string) => duel.route('room', text, text, false, [...actors]);
  assert.equal(route('来斗图'), 'secondary');
  assert.equal(route('动物主题的 继续斗图'), 'okabe');
  assert.equal(route('我没图了 给我做点儿'), undefined);
  assert.equal(route('接招'), 'mayuri');
});
