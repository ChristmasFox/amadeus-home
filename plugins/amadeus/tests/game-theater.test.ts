import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { gameStories } from '../src/capabilities/ibm5100/game-stories.js';
import { gameTheater } from '../src/capabilities/ibm5100/game-theater.js';
import { turnProgress, COMPLETION_PORTS_GLOBAL } from '../src/delivery-boundary.js';

test('one editable code receipt follows the actual game stages and never forwards private input', async () => {
  const frames: string[] = [];
  let sends = 0;
  const receipt = gameTheater(() => true, async r => {
    sends++;
    frames.push(r.first);
    r.play(async body => { frames.push(body); });
  });
  receipt.progress('wake');
  await setImmediate();
  receipt.progress('steam');
  await setImmediate();
  receipt.progress('already');
  await setImmediate();
  await receipt.finish('running');
  receipt.progress('steam');
  assert.equal(sends, 1);
  assert.ok(frames.every(f => /^`🎮 .*「.+ \d\d:\d\d」`$/u.test(f)));
  for (const stage of ['wake', 'steam', 'already', 'running'] as const)
    assert.ok(frames.some(f => gameStories[stage].some(scene => f.includes(scene[0]))));
  assert.ok(frames.some(f => f.includes('已加速 · 跳过')));
  assert.ok(frames.every(f => !f.includes('@')));
  assert.match(frames.at(-1)!, /……「游戏已运行/u);
});

test('uncertain outcomes stay distinct and cancelled runs stop editing', async () => {
  for (const status of ['launch_requested', 'unavailable', 'cancelled']) {
    let active = true;
    const frames: string[] = [];
    const theater = gameTheater(() => active, async r => {
      r.play(async frame => { frames.push(frame); });
    });
    theater.progress('boost');
    active = status !== 'cancelled';
    await theater.finish(status);
    if (!active) assert.equal(frames.length, 0);
    else assert.match(frames.at(-1)!, status === 'launch_requested' ? /未确认/u : /准备中断/u);
  }
});

test('only the exact originating account, message and session receive edits', () => {
  const port = { accountId: 'a', messageId: 'b', expiresAt: Date.now()+30000, progressText: async () => ({}) };
  const turn = { account: 'a', messageId: 'b', session: 's' };
  const registry = globalThis as Record<string, unknown>;
  const old = registry[COMPLETION_PORTS_GLOBAL];
  try {
    registry[COMPLETION_PORTS_GLOBAL] = new Map([['s', port]]);
    assert.equal(turnProgress(turn), port.progressText);
    for (const key of Object.keys(turn)) assert.equal(turnProgress({ ...turn, [key]: 'changed' }), undefined);
    port.expiresAt = 0;
    assert.equal(turnProgress(turn), undefined);
  } finally { registry[COMPLETION_PORTS_GLOBAL] = old; }
});

test('successive runs rotate story lines and waiting does not advance the real stage', async () => {
  let previous = '';
  for (let i = 0; i < 8; i++) {
    let now = 0;
    const frames: string[] = [];
    let refresh: (() => void) | undefined;
    const theater = gameTheater(() => true, async r => {
      frames.push(r.first);
      r.play(async body => { frames.push(body); });
      refresh = r.refresh;
    }, () => now);
    theater.progress('steam');
    const story = gameStories.steam.find(entry => frames[0]?.includes(entry[0]));
    assert.ok(story);
    assert.notEqual(story[0], previous);
    previous = story[0];
    now += 20000;
    refresh?.();
    await setImmediate();
    assert.ok(frames.at(-1)?.includes(story[1]));
    assert.match(frames.at(-1)!, /等待 Steam 00:20/u);
    await theater.finish('needs_attention');
    assert.ok(gameStories.attention.some(scene => frames.at(-1)?.includes(scene[0])));
  }
});

test('switching stages resets the scene clock and terminal evidence selects the ending', async () => {
  for (const [status, stage] of [['steam_login', 'login'], ['locked', 'locked'], ['other_game', 'other'],
    ['update_required', 'required'], ['updating', 'updating'], ['launch_requested', 'unconfirmed']] as const) {
    let now = 0;
    const frames: string[] = [];
    const theater = gameTheater(() => true, async r => {
      frames.push(r.first);
      r.play(async body => { frames.push(body); });
    }, () => now);
    theater.progress('wake');
    now = 60000;
    theater.progress('steam');
    await setImmediate();
    assert.ok(gameStories.steam.some(scene => frames.at(-1)?.includes(scene[0])));
    await theater.finish(status);
    assert.ok(gameStories[stage].some(scene => frames.at(-1)?.includes(scene[0])));
    assert.ok(frames.every(frame => !frame.includes('游戏已运行')));
  }
});

test('clock stays anchored after events, retries only an edit and continues beyond three minutes', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1000 });
  const frames: string[] = [];
  let sends = 0, edits = 0;
  const theater = gameTheater(() => true, async receipt => {
    sends++;
    receipt.play(async text => {
      if (++edits === 1) throw Error('temporary');
      frames.push(text);
    });
  });
  const tick = async (ms: number) => { t.mock.timers.tick(ms); await setImmediate(); };
  theater.progress('wake');
  await tick(7000);
  theater.progress('awake');
  await setImmediate();
  await tick(1000);
  assert.match(frames.at(-1)!, /已上线 00:08/);
  await tick(12000);
  assert.match(frames.at(-1)!, /已上线 00:20/);
  for (let i = 0; i < 9; i++) await tick(20000);
  assert.match(frames.at(-1)!, /03:20/);
  await theater.finish('running');
  assert.equal(sends, 1);
  assert.equal(edits, frames.length + 1);
});

test('remote PC rehearsal edits only the original receipt and never claims delivery', async () => {
  for (const stage of ['previewWake', 'previewShutdown'] as const) {
    const frames: string[] = [];
    const theater = gameTheater(() => true, async receipt => {
      frames.push(receipt.ack, receipt.first);
      receipt.play(async body => { frames.push(body); });
    }, Date.now, undefined, 'Fixture');
    theater.progress(stage);
    await theater.sent();
    await theater.finish(stage === 'previewWake' ? 'preview_wake' : 'preview_shutdown');
    assert.match(frames[0]!, /Fixture/);
    assert.ok(frames.every(frame => frame.includes('演练') && frame.includes('未') && !frame.includes('IBM')));
  }
});
