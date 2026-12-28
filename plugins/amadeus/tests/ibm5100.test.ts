import assert from 'node:assert/strict';
import { createHmac, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import type { OpenClawPluginApi } from 'openclaw/plugin-sdk/core';
import { TEST_GROUP_IDS } from '@agent/identity';
import { registerIbm5100 } from '../src/capabilities/ibm5100/register.js';
import { labGroupEnabled } from '../src/delivery-boundary.js';

const account = { agentId: 'main', messageChannel: 'whatsapp', agentAccountId: 'secondary' };
const dm = {
  ...account, sessionKey: 'agent:main:whatsapp:secondary:direct:+12025550123',
  senderIsOwner: true, requesterSenderId: '+12025550123',
};
const group = (id: string) => ({
  ...account, sessionKey: `agent:main:whatsapp:group:${id}:thread:whatsapp-account-secondary`,
  nativeChannelId: id, senderIsOwner: false,
});
const main = group('123456@g.us');
type Factory = (context: unknown) => { execute(id: string, raw: unknown): Promise<{ details: unknown }> } | null;

const key = 'a'.repeat(64);
type Hook = (event: object, context: object) => void;
function fixture(t: TestContext, infer = async (_: string, _state: object): Promise<unknown> => undefined) {
  const hooks: Record<string, Hook> = {};
  const dir = mkdtempSync(join(tmpdir(), 'ibm5100-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const ownerTargetFile = join(dir, 'owner');
  const labChatterGroupTargetFile = join(dir, 'group');
  writeFileSync(ownerTargetFile, dm.requesterSenderId);
  writeFileSync(labChatterGroupTargetFile, main.nativeChannelId);
  const tools = new Map<string, Factory>();
  const api = {
    pluginConfig: { ownerTargetFile, labChatterGroupTargetFile, ownerWhatsappAccountId: 'secondary' },
    on(name: string, hook: Hook) { hooks[name] = hook; },
    registerTool(factory: Factory, { name }: { name: string }) { tools.set(name, factory); },
  } as unknown as OpenClawPluginApi;
  registerIbm5100(api, id => labGroupEnabled(api, id), { infer, readKey: async () => key });
  assert.equal(tools.size, 5);
  function turn(route: typeof dm | typeof main, body: string, flags = {}, prompt = {}) {
    const messageId = randomUUID();
    const runId = randomUUID();
    const isGroup = 'nativeChannelId' in route;
    const senderId = isGroup ? '123456789@lid' : dm.requesterSenderId;
    const { sessionKey } = route;
    const transport = { senderE164: dm.requesterSenderId, fromMe: false, forwarded: false, plainText: true, batched: false,
      ...(isGroup && { groupJid: route.nativeChannelId, senderJid: senderId }), ...flags };
    const context = { sessionKey, senderId, accountId: account.agentAccountId, messageId };
    hooks.before_dispatch!({ ...context, timestamp: Date.now(), isGroup, channel: 'whatsapp',
      amadeusHabitatNative: { body, unchanged: true, transport } }, { ...context, channelId: 'whatsapp' });
    hooks.before_prompt_build!({}, { ...context, runId, agentId: 'main', channel: 'whatsapp', trigger: 'user',
      amadeusMessageId: messageId, amadeusSenderIsOwner: true, ...prompt });
    return { ...route, senderIsOwner: true, requesterSenderId: senderId, amadeusHabitatMessageId: messageId, amadeusHabitatRunId: runId };
  }
  return { tools, ownerTargetFile, labChatterGroupTargetFile, turn };
}

test('only the configured owner DM, main group and test group can discover and run PC tools', async t => {
  const { tools, labChatterGroupTargetFile, ownerTargetFile } = fixture(t);
  for (const [name, make] of tools) {
    if (name === 'amadeus_ibm5100_wake' || name === 'amadeus_ibm5100_shutdown') {
      for (const route of [main, group([...TEST_GROUP_IDS][0]!), dm]) assert.equal(make(route), null);
      continue;
    }
    for (const route of [main, group([...TEST_GROUP_IDS][0]!), dm]) assert.ok(make(route));
    for (const route of [
      { ...dm, senderIsOwner: false }, { ...dm, requesterSenderId: '+12025550124' },
      { ...dm, sessionKey: 'agent:main:cron:report' }, { ...dm, nativeChannelId: main.nativeChannelId },
      { ...main, messageChannel: 'telegram' }, { ...main, agentId: 'mayuri' },
      { ...main, agentAccountId: 'okabe' }, { ...main, nativeChannelId: '999@g.us' },
      { ...main, deliveryContext: { to: '999@g.us' } }, { ...main, sessionKey: main.sessionKey + ':other' },
      { ...group('999@g.us'), senderIsOwner: true },
    ]) assert.equal(make(route), null);
  }
  const snapshot = tools.get('amadeus_ibm5100_snapshot')!;
  const held = [snapshot(dm)!, snapshot(main)!];
  writeFileSync(ownerTargetFile, '+12025550124');
  writeFileSync(labChatterGroupTargetFile, '999@g.us');
  for (const tool of held) assert.deepEqual((await tool.execute('id', {})).details, { status: 'forbidden' });
});

test('bounded historical queries use catalog names and absolute instants, never free text or commands', async t => {
  const { tools } = fixture(t);
  const calls: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    calls.push(url);
    assert.equal(init.redirect, 'error');
    return Response.json({ status: 'ok', metrics: ['future_sensor'] });
  });
  const run = async (path: string, data: unknown) => (await tools.get('amadeus_ibm5100_' + path)!(main)!.execute('id', data)).details;
  for (const invalid of [
    { metrics: ['foo&expr=x'] }, { metrics: ['x'.repeat(65)] }, { metrics: [] },
    { metrics: ['x', 'x'] }, { buckets: 25 }, { minutes: 1441 }, { command: 'anything' }, { end: 'yesterday' },
  ]) assert.deepEqual(await run('history', { metrics: ['future_sensor'], ...invalid }), { status: 'invalid_parameters' });
  assert.deepEqual(await run('snapshot', { url: 'invalid' }), { status: 'invalid_parameters' });
  t.mock.method(Date, 'now', () => Date.parse('2026-03-03T04:15:00Z'));
  for (const end of ['2026-02-30T01:23:00Z', '2026-03-04T00:00Z', '2025-01-01T08:00Z']) {
    assert.deepEqual(await run('history', { metrics: ['future_sensor'], end }), { status: 'invalid_time' });
  }
  assert.equal(calls.length, 0);
  assert.deepEqual(await run('catalog', {}), { status: 'ok', metrics: ['future_sensor'] });
  await run('history', { metrics: ['future_sensor'], minutes: 15, end: '2026-03-03T12:00+08:00', buckets: 3 });
  const until = Date.parse('2026-03-03T04:00Z') / 1000;
  assert.deepEqual(calls, ['http://ibm5100-reader:8080/catalog',
    `http://ibm5100-reader:8080/history?metrics=future_sensor&start=${until - 900}&end=${until}&buckets=3`]);
});

test('PC unreachable, missing samples and monitoring failure stay distinct', async t => {
  const snapshot = fixture(t).tools.get('amadeus_ibm5100_snapshot')!(dm)!;
  const responses = [Response.json({ status: 'unreachable' }), Response.json({ status: 'no_data' }),
    new Response('secret error', { status: 503 }), new Response('bad data')];
  t.mock.method(globalThis, 'fetch', async () => responses.shift());
  for (const status of ['unreachable', 'no_data', 'unavailable', 'unavailable']) {
    assert.deepEqual((await snapshot.execute('id', {})).details, { status });
  }
});

test('power uses one signed operation per native owner message and rechecks the original body', async t => {
  const body = '帮我把打游戏的 Windows 主机关了';
  const { tools, turn } = fixture(t, async (_, state) => {
    assert.deepEqual(state, { message: body });
    return { action: 'shutdown' };
  });
  const calls: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    assert.equal(url, 'http://host.docker.internal:18816/v1/shutdown');
    assert.equal(init.method, 'POST');
    assert.equal(init.redirect, 'error');
    const headers = new Headers(init.headers);
    const id = headers.get('X-Request-Id')!;
    const timestamp = headers.get('X-Timestamp')!;
    assert.equal(headers.get('X-Signature'), createHmac('sha256', key).update([timestamp, id, '/v1/shutdown'].join('\n')).digest('hex'));
    calls.push(id);
    return Response.json({ status: 'shutdown_requested' });
  });
  for (const route of [main, group([...TEST_GROUP_IDS][0]!), dm]) {
    const ctx = turn(route, body);
    const tool = tools.get('amadeus_ibm5100_shutdown')!(ctx)!;
    assert.deepEqual((await tool.execute('first', {})).details, { status: 'shutdown_requested' });
    assert.deepEqual((await tool.execute('second', {})).details, { status: 'forbidden' });
  }
  assert.equal(new Set(calls).size, 3);
  assert.equal(calls.length, 3);
});

test('forwards, other senders, indirect runs, ambiguous and mismatched decisions never reach the power service', async t => {
  const decisions: unknown[] = [undefined, {}, { action: 'shutdown' }, { action: 'wake', other: true }];
  const { tools, turn } = fixture(t, async () => decisions.shift());
  const wake = tools.get('amadeus_ibm5100_wake')!;
  const fetch = t.mock.method(globalThis, 'fetch', async () => Response.json({ status: 'unavailable' }));
  for (const fields of [{ senderE164: '+12025550124' }, { forwarded: true }, { batched: true }, { fromMe: true }]) {
    assert.equal(wake(turn(main, '把 5100 打开', fields)), null);
  }
  assert.equal(wake(turn(main, '把 5100 打开', {}, { trigger: 'cron' })), null);
  const ctx = turn(main, '电脑开一下');
  assert.equal(wake({ ...ctx, requesterSenderId: '+12025550124' }), null);
  assert.equal(wake({ ...ctx, senderIsOwner: false }), null);
  assert.deepEqual((await wake(ctx)!.execute('id', { host: 'other' })).details, { status: 'forbidden' });
  for (const message of ['开游戏电脑', '它能不能开？', '游戏机正常关机', '帮我唤醒那台游戏电脑']) {
    assert.deepEqual((await wake(turn(main, message))!.execute('id', {})).details, { status: 'not_authorized' });
  }
  assert.equal(fetch.mock.callCount(), 0);
});
