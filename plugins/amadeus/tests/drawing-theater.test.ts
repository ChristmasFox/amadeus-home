import { taskIntro } from '../src/task-intro.js';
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
      assert.doesNotMatch(line, /[`_@\n]/);
    }
    const account = actor === 'main' ? 'secondary' : actor;
    assert.equal(labArtist('agent:' + actor + ':whatsapp:group:lab', account, 'lab'), actor);
    assert.equal(labArtist('agent:' + actor + ':whatsapp:direct:lab', account, 'lab'), undefined);
    for (const medium of ['image','animation'] as const) {
      const theater = drawingTheater('接个梗', actor, medium, () => {});
      assert.equal(theater.ack,'接个梗');
      assert.match(theater.first, /^`🎨 [^`\n]+……「[^`\n]+ 00:00」`$/u);
    }
  }
});

test('delegation uses the actual artist, refreshes elapsed time and closes only its own receipt', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let ms = 0;
  const edits: string[] = [];
  const job = drawingTheater('交接台词','mayuri','image', () => {}, undefined, () => ms, 0);
  const story = library.mayuri.stories.find(s => job.first.includes(s[0].replace(/^\S+ /u, '')))!;
  assert.ok(story);
  assert.equal(job.ack,'交接台词');
  job.play(async s => { edits.push(s); });
  for (const elapsed of [20,40,60,92,120]) {
    ms = elapsed * 1000;
    t.mock.timers.tick(20_000);
    await flush();
  }
  assert.ok(edits[3]?.includes(story[3].replace(/^\S+ /u, '')));
  assert.ok(edits[3]?.includes('……「画呀画呀～ 01:32」`'));
  await job.finish(true);
  await job.finish(false);
  t.mock.timers.tick(60_000);
  assert.equal(edits.length,6);
  assert.ok(edits[5]?.includes(story[5].replace(/^\S+ /u, '')));
  assert.ok(edits[5]?.includes('……「完成啦 02:00」`'));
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

test('sticker receipts use the requester voice and Mayuri scenes for every speaker', async () => {
  for (const speaker of ['main', 'mayuri', 'okabe'] as const) {
    for (const success of [true, false]) {
      const job = drawingTheater(speaker + '剪纸', 'mayuri', 'sticker', () => {});
      assert.equal(job.ack,speaker + '剪纸');
      assert.match(job.first, /^`✂️ 真由理[^\n]+……「剪剪贴贴～ 00:00」`$/u);
      const edits: string[] = [];
      job.play(async body => { edits.push(body); });
      await job.finish(success);
      assert.equal(edits.length, 1);
      assert.match(edits[0]!, success ? /完成啦/ : /这次没成/);
    }
  }
});

test('task intros keep a single reaction separate from handoff prose and reject control text', () => {
  const intro = {receiptText:'  猫又跑了？我来。 ',receiptEmoji:'🤦🏻‍♀️'};
  assert.deepEqual(taskIntro(intro,true),{ack:'猫又跑了？我来。',reaction:intro.receiptEmoji});
  assert.equal(taskIntro(intro,false).ack,'🤦🏻‍♀️ 猫又跑了？我来。');
  for (const receiptText of ['@mayuri','[react:🤔]','NO_REPLY','MEDIA:/file','a\nb','x'.repeat(121),null]) {
    assert.deepEqual(taskIntro({receiptText,receiptEmoji:'🙄🙄'},true),{ack:'',reaction:''});
  }
});
