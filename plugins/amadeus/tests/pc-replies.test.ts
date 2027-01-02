import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { pcTheater } from '../src/capabilities/ibm5100/pc-replies.js';

test('one combined receipt stays intact, then a single generated result follows the last edit', async () => {
  for (const status of ['running', 'obstructed', 'boost_unconfirmed']) {
    const events: string[] = [];
    const evidence: object[] = [];
    const trace: string[] = [];
    const theater = pcTheater(() => true, async (text, progress, receipt) => {
      assert.ok(progress);
      if (receipt) {
        events.push(text + '\n\n' + receipt.first);
        receipt.play(async body => { events.push(text + '\n\n' + body); });
      } else events.push(text);
      return { messageId: 'sent' };
    }, async (_, data) => { evidence.push(data); return { text: '模型收尾' }; },
    { message: '帮我准备游戏', action: 'prepare', receiptText: '模型接单',
      report: (phase, value) => trace.push(phase + ':' + value) });
    theater.plan(['boost_start','launch'], false, false);
    theater.progress('inventory');
    theater.target('Orbit');
    theater.progress('boost');
    if (status === 'running') { theater.progress('accelerated'); theater.progress('launch'); }
    await Promise.all([theater.finish(status), theater.finish('unknown')]);
    await setImmediate();
    assert.equal(events.pop(), '模型收尾');
    assert.ok(events.length >= 2 && events.every(x => x.startsWith('模型接单\n\n```\n')));
    assert.equal(evidence.length, 1);
    const { result } = evidence[0] as { result: { status: string; steps: string } };
    assert.equal(result.status, status);
    assert.deepEqual(trace, ['receipt:' + (status === 'running' ? 'confirmed' : status === 'obstructed' ? 'failed' : 'unknown'), 'model:result', 'delivery:sent']);
    assert.equal(result.steps.includes('游戏已启动'), status === 'running');
    assert.ok(events.at(-1)?.includes(result.steps));
  }
});

test('model outage, invalid output and permission loss never send a scripted or misdirected reply', async () => {
  for (const fault of ['error','unsafe','revoked','rejected']) {
    let active = true;
    const sends: string[] = [];
    const scene = pcTheater(() => active, async (text, _, receipt) => {
      sends.push(text);
      receipt?.play(async body => { sends[0] = body; });
      if (fault === 'rejected') throw Error();
      return { messageId: 'sent' };
    }, async (_, data) => {
      if (fault === 'error') throw Error();
      if ('result' in data && fault === 'revoked') active = false;
      return { text: fault === 'unsafe' ? '@someone' : '模型回复' };
    }, { message: '请开机', action: 'wake' });
    scene.progress('wake');
    await scene.finish('wake_sent');
    await setImmediate();
    assert.equal(sends.length, fault === 'rejected' ? 2 : 1);
    if (fault !== 'rejected') assert.match(sends[0]!, /上线未确认/);
  }
});

test('pause evidence survives identical progress labels and a rejected final message', async () => {
  for (const status of ['unconfirmed', 'unavailable']) {
    const events: string[] = [];
    const inputs: object[] = [];
    const theater = pcTheater(() => true, async (_, __, receipt) => {
      if (receipt) receipt.play(async () => {});
      else if (status === 'unavailable') throw Error('delivery rejected');
      return { messageId: 'sent' };
    }, async (_, data) => { inputs.push(data); return { text: '暂停未确认。' }; },
    { message: '暂停计时', action: 'boost_pause', receiptText: '收到。',
      report: (phase, value) => events.push(phase + ':' + value) });
    theater.progress('pausing');
    await theater.finish(status);
    await setImmediate();
    assert.deepEqual(inputs, [{ action: 'boost_pause', message: '暂停计时', intro: '收到。',
      result: { status, label: '暂停未确认', steps: '', outcome: 'unknown' } }]);
    assert.deepEqual(events, ['receipt:unknown.' + status, 'model:result', status === 'unavailable' ? 'delivery:failed' : 'delivery:sent']);
  }
});
