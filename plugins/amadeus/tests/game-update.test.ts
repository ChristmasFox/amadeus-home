import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { downloadMeter, watchUpdate } from '../src/capabilities/ibm5100/game-update.js';
import { gameTheater } from '../src/capabilities/ibm5100/game-theater.js';
import { memberTask } from '../src/capabilities/habitat/member-control.js';

const snapshot = (downloaded: number, total = 100_000_000) => ({ state: 'updating', downloaded, total });
function capture() {
  const frames: string[] = [];
  const scene = gameTheater(() => true, async r => {
    frames.push(r.first);
    r.play(async body => { frames.push(body); });
  });
  return { frames, scene };
}

test('speed and ETA require consistent, advancing byte counters over time', () => {
  const meter = downloadMeter();
  assert.deepEqual(meter(snapshot(0), 0), ['下载进度 0% ⏳', '已下载 0 B / 100 MB']);
  assert.deepEqual(meter(snapshot(40_000_000), 10000),
    ['下载进度 40% ⏳', '已下载 40 MB / 100 MB', '平均速度 4 MB/s', '预计剩余 00:15']);
  let now = 10000;
  for (const next of [snapshot(40_000_000), snapshot(10), snapshot(100, 500), snapshot(500, 500), snapshot(900, 500), snapshot(0, 0)]) {
    const rows = meter(next, now += 10000);
    assert.ok(rows.length <= 2);
    assert.doesNotMatch(rows.join(' '), /更新完成|NaN|Infinity/);
  }
});

test('even 100 percent cannot complete a partial, missing, stalled or interrupted download', async t => {
  let now = 100000;
  t.mock.method(Date, 'now', () => now);
  for (const [next, result] of [[undefined, 'update_unknown'], [snapshot(100, 100), 'update_timeout'],
    [{ state: 'update_required' }, 'manual_update'], [{ state: 'running' }, 'update_unknown']] as const) {
    const { scene, frames } = capture();
    scene.plan(['wake','boost_start','launch'], true, true);
    scene.target('Orbit');
    scene.progress('online');
    const status = await watchUpdate('Orbit', snapshot(100, 100), {
      signal: new AbortController().signal, active: () => true, display: scene.download,
      pause: async ms => { now += ms; }, read: async () => next,
    }, 15000);
    await scene.finish(status);
    assert.equal(status, result);
    assert.ok(frames.some(f => f.includes('等待安装确认')));
    assert.match(frames.at(-1)!, /雷神加速未执行\n└ 游戏未启动/);
    assert.doesNotMatch(frames.at(-1)!, /更新完成|游戏已更新|⏳/);
  }
});

test('member update requests only once and follows the selected app with fresh library IDs', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 100000 });
  const { scene, frames } = capture();
  const actions: string[] = [];
  const ids = new Set<string>();
  const states = ['update_required', 'updating', 'installed'];
  let task: Promise<string> | undefined;
  const result = await memberTask('update', 'private', 'id', async () => 'self', async () => ({ appId: 22 }),
    new AbortController().signal, () => true, scene, async (_, id, action) => {
      ids.add(id);
      actions.push(action);
      return action === 'library'
        ? { status: 'library', detail: '11 Other | installed | 0/0\n22 Orbit | ' + states.shift() + ' | 20/50\n' }
        : { status: 'update_requested' };
    }, undefined, { live: () => true, start: promise => { task = promise; } });
  assert.equal(result.status, 'update_requested');
  assert.ok(task);
  for (let i = 0; i < 2; ++i) { t.mock.timers.tick(15000); await setImmediate(); }
  await scene.finish(await task);
  assert.equal(ids.size, 4);
  assert.deepEqual(actions, ['library', 'update', 'library', 'library']);
  assert.ok(frames.some(frame => frame.includes('下载进度 40%')));
  assert.match(frames.at(-1)!, /「更新完成 00:30」\n\nOrbit\n└ 游戏已更新 ✅\n```$/);
  assert.ok(frames.every(f => !f.includes('Other') && !f.includes('private')));
});

test('only the requested follow-up steps run after installation, never after identity changes', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 100000 });
  for (const action of [['update','launch'], ['update','boost_start','launch'], ['boost_start','launch']] as const) {
    const { scene, frames } = capture();
    const calls: string[] = [];
    scene.plan(action, false, true);
    const pending = memberTask(action, 'private', 'id', async () => action[0] !== 'update' && calls.length ? 'other' : 'one',
      async () => ({ appId: 22 }), new AbortController().signal, () => true, scene, async (_, _id, step) => {
        calls.push(step);
        if (step === 'library') return { status: 'library', detail: '22 Orbit | ' + (calls.length === 1 ? 'updating' : 'installed') + ' | 10/20' };
        return { status: step === 'steam_status' ? 'ready' : step === 'boost_start' ? 'accelerated' : 'running' };
      });
    await setImmediate();
    t.mock.timers.tick(15000);
    await setImmediate();
    const result = await pending;
    await scene.finish(result.status);
    if (action[0] !== 'update') {
      assert.deepEqual(calls, ['library']);
      assert.equal(result.status, 'update_unknown');
    } else {
      assert.deepEqual(calls, ['library', 'library', 'steam_status', ...(action.length === 3 ? ['boost_start'] : []), 'launch']);
      assert.match(frames.at(-1)!, /游戏已更新 ✅.*游戏已启动 ✅/s);
    }
  }
});
