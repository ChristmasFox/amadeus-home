import assert from 'node:assert/strict';
import test from 'node:test';
import { asyncReceipt } from '../src/async-receipt.js';

test('silent has no receipt, simple reads current progress and waits for the last edit', async t => {
  assert.equal(asyncReceipt({ mode: 'silent' }), undefined);
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  let percent = 0;
  const job = asyncReceipt({ mode: 'simple', ack: '收到', progress: () => percent + '%' });
  assert.equal(job.first, '0% 00:00');
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const edits: string[] = [];
  job.play(async body => {
    if (body.includes('%')) await gate;
    edits.push(body);
  });
  percent = 54;
  t.mock.timers.tick(20_000);
  const done = job.finish(true);
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.deepEqual(edits, []);
  release();
  await done;
  t.mock.timers.tick(60_000);
  assert.deepEqual(edits, ['54% 00:20', '已完成 00:20']);
});

test('cancelling a receipt leaves concurrent receipts alone', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const edits: string[] = [];
  const start = (ack: string) => asyncReceipt({ mode: 'simple', ack, progress: () => ack });
  const a = start('a');
  const b = start('b');
  for (const job of [a, b]) job.play(async body => { edits.push(body); });
  a.cancel();
  t.mock.timers.tick(20_000);
  await a.finish(true);
  await b.finish(false);
  assert.deepEqual(edits, ['b 00:20', '失败 00:20']);
});

test('a rejected queue stops scheduled updates with one failure edit', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const job = asyncReceipt({ mode: 'simple', ack: '收到', queue: Promise.reject(Error('closed')), progress: () => '进行中' });
  assert.equal(job.first, '排队中 00:00');
  const edits: string[] = [];
  job.play(async body => { edits.push(body); });
  await new Promise<void>(resolve => setImmediate(resolve));
  t.mock.timers.tick(20_000);
  await job.finish(false);
  assert.deepEqual(edits, ['失败 00:00']);
});
