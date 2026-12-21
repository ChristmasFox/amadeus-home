import assert from 'node:assert/strict';
import test from 'node:test';
import { drawingTheater, labArtist } from '../src/drawing-theater.js';
import { library } from '../src/theater-library.js';

const flush = () => new Promise<void>(resolve => setImmediate(resolve));
test('each artist has six timed pools and four continuous stories for either medium', () => {
  for (const actor of ['main','mayuri','okabe'] as const) {
    const book = library[actor];
    assert.equal(book.phases.length, 6);
    assert.equal(book.stories.length, 4);
    for (const line of [...book.phases.flat(), ...book.stories.flat(), ...book.endings, ...book.failures]) {
      assert.match(line, /^\p{Extended_Pictographic}\S* \S/u);
      assert.doesNotMatch(line, /[_@\n]/);
    }
    const account = actor === 'main' ? 'secondary' : actor;
    assert.equal(labArtist('agent:' + actor + ':whatsapp:group:lab', account, 'lab'), actor);
    assert.equal(labArtist('agent:' + actor + ':whatsapp:direct:lab', account, 'lab'), undefined);
    for (const medium of ['image','animation'] as const) {
      const theater = drawingTheater(actor, actor, medium, () => {});
      assert.ok(book[medium === 'image' ? 'accept' : 'animate'].includes(theater.ack));
      assert.match(theater.first, /^\S+ _[^\n]+\.{6}_ ｜ .+\u00a0·\u00a000:00$/u);
    }
  }
});

test('delegation uses the actual artist, refreshes elapsed time and closes only its own receipt', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let ms = 0;
  const edits: string[] = [];
  const job = drawingTheater('main','mayuri','image', () => {}, undefined, () => ms, 0);
  const story = library.mayuri.stories.find(s => job.first.includes(s[0].replace(' ', ' _')))!;
  assert.ok(story);
  assert.ok(library.main.delegate.includes(job.ack));
  job.play(async s => { edits.push(s); });
  for (const elapsed of [20,40,60,92,120]) {
    ms = elapsed * 1000;
    t.mock.timers.tick(20_000);
    await flush();
  }
  assert.ok(edits[3]?.includes(story[3].replace(' ', ' _')));
  assert.ok(edits[3]?.includes('画呀画呀～\u00a0·\u00a001:32'));
  await job.finish(true);
  await job.finish(false);
  t.mock.timers.tick(60_000);
  assert.equal(edits.length,6);
  assert.ok(edits[5]?.includes(story[5].replace(' ', ' _')));
  assert.ok(edits[5]?.includes('完成啦\u00a0·\u00a002:00'));
});

test('queued animation waits for its slot and handles terminal failure', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let start!: () => void;
  const queue = new Promise<void>(resolve => { start = resolve; });
  const job = drawingTheater('okabe','okabe','animation', () => {}, queue);
  assert.ok(job.first.includes('排队中'));
  const edits: string[] = [];
  job.play(async s => { edits.push(s); });
  start();
  await flush();
  t.mock.timers.tick(20_000);
  await flush();
  await job.finish(false);
  assert.ok(edits[0]?.includes('作战执行中'));
  assert.ok(edits[1]?.includes('这次没成'));
});

test('rejected edits are never replayed and the edit window is bounded', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let sent = 0, ms = 0;
  const job = drawingTheater('main','main','image', () => {});
  job.play(async () => { sent++; throw Error('offline'); });
  t.mock.timers.tick(20_000);
  await flush();
  await job.finish(true);
  const stale = drawingTheater('main','main','image', () => {}, undefined, () => ms);
  stale.play(async () => { sent++; });
  ms = 900_000;
  await stale.finish(true);
  assert.equal(sent,1);
});
