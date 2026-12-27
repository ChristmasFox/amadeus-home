import { taskIntro } from '../src/task-intro.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import { drawingTheater, labArtist } from '../src/drawing-theater.js';
import { library } from '../src/theater-library.js';

const flush = () => new Promise<void>(resolve => setImmediate(resolve));
test('each artist has six timed pools and at least seven continuous stories for either medium', () => {
  for (const actor of ['main','mayuri','okabe'] as const) {
    const book = library[actor];
    assert.equal(book.phases.length, 6);
    assert.ok(book.stories.length >= 7);
    for (const pool of book.phases) {
      assert.ok(new Set(pool).size >= 10, actor);
    }
    for (const story of book.stories) assert.equal(story.length, 6);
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
  const job = drawingTheater('交接台词','mayuri','image', () => {}, undefined, { now: () => ms, storyRoll: 0 });
  const story = library.mayuri.stories.find(s => job.first.includes(s[0].replace(/^\S+ /u, '')))!;
  assert.ok(story);
  assert.equal(job.ack,'交接台词');
  job.play(async s => { edits.push(s); });
  job.progress({ stage: 'drawing' });
  await flush();
  assert.match(edits.shift()!, /画呀画呀/);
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
  assert.ok(edits[5]?.includes('……「完成啦～ 02:00」`'));
});

test('queued animation waits for its slot and handles terminal failure', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let start!: () => void;
  const queue = new Promise<void>(resolve => { start = resolve; });
  const job = drawingTheater('okabe','okabe','animation', () => {}, queue);
  assert.ok(job.first.includes('排队待命'));
  const edits: string[] = [];
  job.play(async s => { edits.push(s); });
  start();
  await flush();
  job.progress({ stage: 'animating' });
  await flush();
  t.mock.timers.tick(20_000);
  await flush();
  await job.finish(false);
  assert.ok(edits[0]?.includes('动画作战中'));
  assert.ok(edits.at(-1)?.includes('作战失败'));
});

test('rejected edits are never replayed and the edit window is bounded', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let sent = 0, ms = 0;
  const job = drawingTheater('main','main','image', () => {});
  job.play(async () => { sent++; throw Error('offline'); });
  t.mock.timers.tick(20_000);
  await flush();
  await job.finish(true);
  const stale = drawingTheater('main','main','image', () => {}, undefined, { now: () => ms });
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
      assert.match(job.first, /^`✂️ 真由理[^\n]+……「收到啦～ 00:00」`$/u);
      const edits: string[] = [];
      job.play(async body => { edits.push(body); });
      await job.finish(success);
      assert.equal(edits.length, 1);
      assert.match(edits[0]!, success ? /完成啦/ : /这次没成/);
    }
  }
});

test('static sheets and their local finishing steps never count cells as individual drawings', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let ms = 0;
  const edits: string[] = [];
  const job = drawingTheater('剪纸', 'main', 'sticker', () => {}, undefined, { now: () => ms });
  job.play(async body => { edits.push(body); });
  job.progress({ stage: 'making', animated: false, sheet: true, total: 6 });
  await flush();
  assert.match(edits.at(-1)!, /贴纸制作中 00:00/);
  for (const stage of ['sheet', 'sheetReady', 'cutting', 'review'] as const) {
    job.progress({ stage });
    await flush();
  }
  job.progress({ stage: 'made', completed: 1, total: 6 });
  await flush();
  const before = edits.length;
  ms += 2_000;
  job.progress({ stage: 'made', completed: 2, total: 6 });
  await flush();
  assert.equal(edits.length, before);
  ms += 18_000;
  t.mock.timers.tick(20_000);
  await flush();
  assert.match(edits.at(-1)!, /已制作 00:20/);
  await job.finish('sent');
  assert.doesNotMatch(edits.join('\n'), /\d+\/\d+/);
});

test('independent static drawings count only finished proofs through the timer and never restart after review', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const actor of ['main', 'mayuri', 'okabe'] as const) {
    let ms = 0;
    const job = drawingTheater('', actor, 'sticker', () => {}, undefined, { now: () => ms });
    const edits: string[] = [];
    job.play(async body => { edits.push(body); });
    job.progress({ stage: 'making', animated: false, sheet: false, total: 5 });
    await flush();
    assert.match(edits.at(-1)!, /0\/5 00:00/);
    for (const [index, elapsed] of [78, 130, 173, 211, 261].entries()) {
      ms = elapsed * 1000;
      job.progress({ stage: 'proof', completed: index + 1, total: 5 });
      await flush();
      assert.ok(edits.at(-1)!.includes((index + 1) + '/5 '));
      if (index === 2) {
        ms = 178_000;
        job.refresh();
        await flush();
        assert.match(edits.at(-1)!, /3\/5 02:58/);
        ms += 20_000;
        t.mock.timers.tick(20_000);
        await flush();
        assert.match(edits.at(-1)!, /3\/5 03:18/);
      }
    }
    const afterProof = edits.length;
    job.progress({ stage: 'review' });
    await flush();
    for (let completed = 1; completed <= 5; completed++) {
      job.progress({ stage: 'made', completed, total: 5 });
      await flush();
    }
    await job.finish('sent');
    assert.doesNotMatch(edits.slice(afterProof).join('\n'), /\d+\/\d+/);
  }
});

test('slow progress edits coalesce into one terminal edit unless the session resets', async () => {
  for (const reset of [false, true]) {
    let active = true;
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const edits: string[] = [];
    const job = drawingTheater('剪纸', 'mayuri', 'sticker', () => {}, undefined, { active: () => active });
    job.play(async body => {
      await gate;
      edits.push(body);
    });
    job.progress({ stage: 'making', animated: true, sheet: false, total: 2 });
    job.progress({ stage: 'made', completed: 1, total: 2 });
    job.progress({ stage: 'packing' });
    job.progress({ stage: 'sending' });
    const done = job.finish('sent');
    job.progress({ stage: 'making', animated: true, sheet: false, total: 2 });
    active = !reset;
    release();
    await done;
    assert.equal(edits.length, reset ? 1 : 2);
    assert.match(edits[0]!, /0\/2/);
    if (!reset) assert.match(edits[1]!, /完成啦/);
  }
});

test('task intros keep a single reaction separate from handoff prose and reject control text', () => {
  const intro = {receiptText:'  猫又跑了？我来。 ',receiptEmoji:'🤦🏻‍♀️'};
  assert.equal(taskIntro(intro),'猫又跑了？我来。');
  assert.equal(taskIntro({receiptText:'🤦🏻‍♀️ ✂️ 猫又跑了？我来。'}),'猫又跑了？我来。');
  for (const receiptText of ['@mayuri','[react:🤔]','NO_REPLY','MEDIA:/file','a\nb','x'.repeat(121),null]) {
    assert.equal(taskIntro({receiptText,receiptEmoji:'🙄🙄'}),'');
  }
});

test('single stickers never show fractions or change the story on a status edit', async () => {
  for (const actor of ['main','mayuri','okabe'] as const) for (const animated of [false, true]) {
    const job = drawingTheater('', actor, 'sticker', () => {}, undefined, { now: () => 0 });
    const edits: string[] = [];
    job.play(async body => { edits.push(body); });
    job.progress({ stage: 'making', animated, sheet: false, total: 1 });
    await flush();
    for (const stage of ['proof','made'] as const) {
      job.progress({ stage, completed: 1, total: 1 });
      await flush();
    }
    assert.equal(edits.length, 3);
    for (const frame of edits) {
      assert.equal(frame.split('「')[0], job.first.split('「')[0]);
      assert.doesNotMatch(frame, /\d+\/\d+/);
    }
    await job.finish(true);
  }
});

test('long waits keep the scene across rapid stage edits and then rotate it', async () => {
  let ms = 0;
  const job = drawingTheater('', 'main', 'image', () => {}, undefined, { now: () => ms });
  const edits: string[] = [];
  job.play(async body => { edits.push(body); });
  ms = 180_000;
  job.progress({ stage: 'drawing' });
  await flush();
  ms += 500;
  job.progress({ stage: 'drawn' });
  await flush();
  assert.equal(edits[0]!.split('「')[0], edits[1]!.split('「')[0]);
  assert.match(edits[1]!, /图像已生成 03:00/);
  ms += 30_000;
  job.refresh();
  await flush();
  assert.notEqual(edits[1]!.split('「')[0], edits[2]!.split('「')[0]);
  await job.finish(true);
});

test('a slow sticker brief shows planning before the sheet request even if the receipt binds late', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let ms = 0;
  const job = drawingTheater('', 'mayuri', 'sticker', () => {}, undefined, { now: () => ms });
  const edits: string[] = [];
  job.progress({ stage: 'planning' });
  ms = 43;
  job.play(async frame => { edits.push(frame); });
  await flush();
  assert.match(edits[0]!, /构思中～ 00:00/);
  ms += 20_000;
  t.mock.timers.tick(20_000);
  await flush();
  assert.match(edits[1]!, /构思中～ 00:20/);
  ms = 29_036;
  job.progress({ stage: 'making', animated: false, sheet: true, total: 9 });
  await flush();
  job.progress({ stage: 'sheet' });
  await flush();
  assert.match(edits.at(-1)!, /画整版啦～ 00:29/);
  assert.doesNotMatch(edits.join(''), /收到啦|\d+\/\d+/);
  await job.finish(true);
});
