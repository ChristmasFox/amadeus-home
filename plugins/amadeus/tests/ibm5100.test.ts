import assert from 'node:assert/strict';
import { createHmac, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import type { OpenClawPluginApi } from 'openclaw/plugin-sdk/core';
import { TEST_GROUP_IDS } from '@agent/identity';
import { runGame } from '../src/capabilities/ibm5100/game-actions.js';
import { waitForSteam } from '../src/capabilities/ibm5100/service.js';
import { registerIbm5100 } from '../src/capabilities/ibm5100/register.js';
import { observePower } from '../src/capabilities/ibm5100/power.js';
import type { AsyncReceipt } from '../src/async-receipt.js';
import { registerVoiceReplyPrompt } from '../src/voice-reply-prompt.js';
import { DELIVERY_BOUNDARY_GLOBAL, type WhatsAppDeliveryPort, COMPLETION_PORTS_GLOBAL, labGroupEnabled } from '../src/delivery-boundary.js';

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
type Factory = (context: unknown) => { description: string; execute(id: string, raw: unknown): Promise<{ details: unknown }> } | null;

const key = 'a'.repeat(64);
type Hook = (event: object, context: object) => void;
function fixture(t: TestContext, infer = async (_: string, _state: object): Promise<unknown> => undefined) {
  // A mocked future clock must not hide the next fixture's native turn.
  t.after(() => {
    const turns = (globalThis as Record<symbol, Map<string, unknown>>)[Symbol.for('amadeus.ibm5100.power.v1')];
    turns?.clear();
  });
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
  registerIbm5100(api, id => labGroupEnabled(api, id), { infer: (prompt, data) => 'message' in data && 'action' in data ? Promise.resolve({ text: 'result' in data ? '检查好了。' : '交给我吧。' }) : infer(prompt, data), readKey: async () => key });
  assert.equal(tools.size, 11);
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
    if (!['snapshot', 'catalog', 'history', 'games'].some(id => name === 'amadeus_ibm5100_' + id)) {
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
  assert.deepEqual(await run('catalog', { reason: 'read monitoring schema' }), { status: 'ok', metrics: ['future_sensor'] });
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

test('power uses one signed operation per native owner message without another classifier', async t => {
  const body = '@12025550123 关闭IBM';
  const { tools, turn } = fixture(t, async () => assert.fail('no second classifier'));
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

test('forwards, other senders, indirect runs and invalid parameters never reach the power service', async t => {
  const { tools, turn } = fixture(t);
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
  assert.deepEqual((await wake(ctx)!.execute('id', { action: 'shutdown' })).details, { status: 'forbidden' });
  assert.equal(fetch.mock.callCount(), 0);
});

const installed = { appId: 123, name: 'Orbit', state: 'installed', buildId: 401 };
const games = [installed, { appId: 456, name: 'Moon', state: 'updating', downloaded: 150, total: 250 }];

function mockGames(t: TestContext, inventory: unknown = { status: 'ok', games }) {
  const paths: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    const { origin, pathname } = new URL(url);
    assert.equal(origin, 'http://host.docker.internal:18816');
    assert.equal(init.method, 'POST');
    assert.equal(init.redirect, 'error');
    const headers = new Headers(init.headers);
    const id = headers.get('X-Request-Id')!;
    assert.match(id, /^[a-f0-9]{64}$/u);
    const stamp = headers.get('X-Timestamp');
    assert.equal(headers.get('X-Signature'), createHmac('sha256', key).update([stamp, id, pathname].join('\n')).digest('hex'));
    paths.push(pathname);
    if (pathname === '/v1/games' && paths.at(-2) === '/v1/launch/123') return Response.json({ status: 'unavailable' });
    return Response.json(pathname === '/v1/games' ? inventory : { status: pathname === '/v1/steam' ? 'ready' : 'launch_requested' });
  });
  return paths;
}

test('Steam inventory and update progress are read-only in both groups and owner DM', async t => {
  const { tools } = fixture(t);
  const paths = mockGames(t);
  for (const route of [main, group([...TEST_GROUP_IDS][0]!), dm]) {
    const query = tools.get('amadeus_ibm5100_games')!(route)!;
    assert.deepEqual((await query.execute('id', { launch: true })).details, { status: 'invalid_parameters' });
    for (const raw of [{}, {watchAppId:0,receiptText:''}])
      assert.deepEqual((await query.execute('id', raw)).details, { status: 'ok', games });
  }
  assert.deepEqual(paths, Array(6).fill('/v1/games'));
});

test('one model selection can launch an installed game, once across all actions', async t => {
  const messages = ['在游戏机上帮我开一下 Orbit', '把轨道启动起来', '帮我进 Orbit'];
  const { tools, turn } = fixture(t, async () => assert.fail('no second classifier'));
  const paths = mockGames(t);
  for (const route of [main, group([...TEST_GROUP_IDS][0]!), dm]) {
    const ctx = turn(route, messages.shift()!);
    const launch = tools.get('amadeus_ibm5100_launch')!(ctx)!;
    const shutdown = tools.get('amadeus_ibm5100_shutdown')!(ctx)!;
    for (const invalid of [{}, { appId: '123' }, { appId: -1 }, { appId: 1.5 }, { appId: 123, args: '--extra' }]) {
      assert.deepEqual((await launch.execute('bad', invalid)).details, { status: 'forbidden' });
    }
    const first = launch.execute('first', { appId: 123 });
    assert.deepEqual((await shutdown.execute('race', {})).details, { status: 'forbidden' });
    assert.deepEqual((await first).details, { status: 'launch_requested' });
    assert.deepEqual((await launch.execute('repeat', { appId: 123 })).details, { status: 'forbidden' });
  }
  assert.deepEqual(paths, Array(3).fill(['/v1/games', '/v1/steam', '/v1/launch/123', '/v1/games']).flat());
});

test('launch rejects nonowner, forwards, absent apps and invalid scope', async t => {
  const { tools, turn } = fixture(t);
  const launch = tools.get('amadeus_ibm5100_launch')!;
  const paths = mockGames(t);
  assert.equal(launch(turn(main, '启动 Orbit', { forwarded: true })), null);
  const ctx = turn(dm, '启动 Orbit');
  assert.equal(launch({ ...ctx, senderIsOwner: false }), null);
  assert.deepEqual((await launch(ctx)!.execute('absent', { appId: 789 })).details, { status: 'not_installed' });
  assert.deepEqual(paths, ['/v1/games']);
});

test('malformed game inventories cannot leak extra fields or authorize a launch', async t => {
  const { tools, turn } = fixture(t, async () => ({ action: 'launch', appId: 123 }));
  const paths = mockGames(t, { status: 'ok', games: [{ ...installed, path: 'private' }] });
  const ctx = turn(dm, '启动 Orbit');
  assert.deepEqual((await tools.get('amadeus_ibm5100_games')!(ctx)!.execute('id', {})).details, { status: 'unavailable' });
  assert.deepEqual((await tools.get('amadeus_ibm5100_launch')!(ctx)!.execute('id', { appId: 123 })).details, { status: 'unavailable' });
  assert.deepEqual(paths, ['/v1/games', '/v1/games']);
});

test('Steam readiness polls without launching, stops on cancellation or after 150 seconds', async t => {
  let now = 0;
  t.mock.method(Date, 'now', () => now);
  const pause = async (ms: number) => { now += ms; };
  const pending = ['steam_starting', 'steam_login', 'ready'];
  const paths: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    paths.push(new URL(url).pathname);
    return Response.json({ status: pending.shift() ?? 'steam_login' });
  });
  assert.equal(await waitForSteam(key, () => true, undefined, pause), 'ready');
  assert.equal(now, 10_000);
  assert.equal(await waitForSteam(key, () => now < 15_000, undefined, pause), 'forbidden');
  assert.equal(now, 15_000);
  assert.equal(await waitForSteam(key, () => true, undefined, pause), 'steam_login');
  assert.equal(now, 165_000);
  assert.equal(paths.length, 34);
  assert.ok(paths.every(path => path === '/v1/steam'));
});

const plan = { game: 'Orbit', steps: ['wake','boost_start','launch'] };
const resolved = { appId: 123 };

function scriptService(t: TestContext, responses: unknown[]) {
  const paths: string[] = [];
  const ids = new Set<string>();
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    const { origin, pathname } = new URL(url);
    paths.push(pathname);
    const headers = new Headers(init.headers);
    const id = headers.get('X-Request-Id')!;
    const stamp = headers.get('X-Timestamp');
    assert.equal(origin, 'http://host.docker.internal:18816');
    assert.equal(init.method, 'POST');
    assert.equal(headers.get('X-Signature'), createHmac('sha256', key).update([stamp, id, pathname].join('\n')).digest('hex'));
    assert.equal(ids.has(id), false);
    ids.add(id);
    const response = responses.shift();
    return Response.json(typeof response === 'string' ? { status: response } : response);
  });
  return paths;
}

test('preparation wakes only offline hosts and confirms acceleration before launch', async t => {
  const message = '回去想打 Orbit，帮我把设备和游戏都准备好';
  const { tools, turn } = fixture(t, async (_, state) => {
    if ('message' in state) {
      assert.deepEqual(state, { device: 'IBM-5100', message });
      return { action: 'wake', next: ['boost_start','launch'] };
    }
    assert.deepEqual(state, { target: plan.game, games: games.map(({ appId, name }) => ({ appId, name })) });
    return resolved;
  });
  const paths = scriptService(t, ['unavailable', 'wake_sent', { status: 'ok', games }, 'ready',
    'not_accelerated', 'boost_requested', 'accelerated', 'launch_requested',
    { status: 'ok', games: [{ ...installed, state: 'running' }] }]);
  const ctx = turn(dm, message);
  const prepare = tools.get('amadeus_ibm5100_prepare')!(ctx)!;
  assert.deepEqual((await prepare.execute('bad', { boost: false })).details, { status: 'forbidden' });
  const first = prepare.execute('first', plan);
  assert.deepEqual((await tools.get('amadeus_ibm5100_shutdown')!(ctx)!.execute('race', {})).details, { status: 'forbidden' });
  assert.deepEqual((await first).details, { status: 'running', appId: 123,
    steps: { wake: 'wake_sent', steam: 'ready', boost: 'accelerated', launch: 'running' } });
  assert.deepEqual((await prepare.execute('again', plan)).details, { status: 'forbidden' });
  assert.deepEqual(paths, ['/v1/games', '/v1/wake', '/v1/games', '/v1/steam', '/v1/boost_status/123',
    '/v1/boost/123', '/v1/boost_status/123', '/v1/launch/123', '/v1/games']);
});

test('preparation skips completed work, respects no acceleration and stops at a blocker', async t => {
  const reviews = [['boost_start','launch'], ['launch'], ['boost_start','launch'], ['boost_start','launch']];
  const { tools, turn } = fixture(t, async (_, data) =>
    'message' in data ? { action: 'wake', next: reviews.shift() } : resolved);
  const data = { status: 'ok', games };
  const paths = scriptService(t, [{ status: 'ok', games: [{ ...installed, state: 'running' }] }, 'accelerated',
    data, 'ready', 'launch_requested', 'unavailable', data, 'ready', 'other_game', data, 'ready', 'not_accelerated', 'needs_attention']);
  const prepare = tools.get('amadeus_ibm5100_prepare')!;
  const run = async (body: string, boost = true) => (await prepare(turn(main, body))!.execute('test', { ...plan, steps: boost ? plan.steps : ['wake', 'launch'] })).details;
  assert.deepEqual(await run('帮我把 Orbit 准备好'), { status: 'running', appId: 123,
    steps: { wake: 'already_online', boost: 'accelerated', launch: 'running' } });
  assert.deepEqual(await run('开机进 Orbit，不要加速', false), { status: 'launch_requested', appId: 123,
    steps: { wake: 'already_online', steam: 'ready', launch: 'launch_requested' } });
  for (const status of ['other_game', 'needs_attention']) {
    assert.deepEqual(await run('帮我准备好 Orbit'), { status, appId: 123,
      steps: { wake: 'already_online', steam: 'ready', boost: status } });
  }
  assert.deepEqual(paths, ['/v1/games', '/v1/boost_status/123', '/v1/games', '/v1/steam', '/v1/launch/123', '/v1/games',
    '/v1/games', '/v1/steam', '/v1/boost_status/123', '/v1/games', '/v1/steam', '/v1/boost_status/123', '/v1/boost/123']);
});

test('invalid plans, ambiguous game references, model failure and replacement cannot launch', async t => {
  const choices = [undefined, undefined, {}, { appId: 123, boost: true }, { appId: 999 }];
  const { tools, turn } = fixture(t, async (_, data) =>
    'message' in data ? { action: 'wake', next: ['boost_start','launch'] } : choices.shift());
  const data = { status: 'ok', games };
  const paths = scriptService(t, [{ status: 'ok', games: [{ ...installed, path: 'private' }] }, ...Array(5).fill(data)]);
  const make = tools.get('amadeus_ibm5100_prepare')!;
  const run = async (args: object) => (await make(turn(dm, '准备 Orbit'))!.execute('id', args)).details;
  for (const args of [{}, { game: '' }, { ...plan, extra: true }, { game: 'Orbit' }])
    assert.deepEqual(await run(args), { status: 'forbidden' });
  assert.deepEqual(paths, []);
  assert.deepEqual(await run(plan), { status: 'unavailable' });
  for (const status of ['match_unavailable', 'ambiguous', 'ambiguous', 'ambiguous'])
    assert.deepEqual(await run(plan), { status, steps: { wake: 'already_online' } });
  const pending = run(plan);
  const concurrent = make(turn(main, '准备 Orbit'))!;
  assert.deepEqual((await concurrent.execute('id', plan)).details, { status: 'busy' });
  turn(dm, '算了');
  await pending;
  assert.ok(paths.every(path => path === '/v1/games'));
});

test('close and accelerator require owner and app, without bundled actions', async t => {
  const { tools, turn } = fixture(t, async () => assert.fail('no secondary inference'));
  const data = { status: 'ok', games };
  const paths = scriptService(t, [data, 'close_requested', 'unavailable', data, 'not_accelerated', data, 'accelerated']);
  for (const [action, status] of [['close', 'close_requested'], ['boost_status', 'not_accelerated'],
    ['boost', 'accelerated']] as const) {
    const tool = tools.get('amadeus_ibm5100_' + action)!;
    const ctx = turn(group([...TEST_GROUP_IDS][0]!), 'Orbit');
    assert.equal(tool({ ...ctx, senderIsOwner: false }), null);
    assert.deepEqual((await tool(ctx)!.execute('id', { appId: 123, ...(action === 'close' && { selection: 'named' }), ...(action === 'boost' && { operation: 'start' }) })).details, { status });
  }
  assert.deepEqual(paths, ['/v1/games', '/v1/close/123', '/v1/games', '/v1/games', '/v1/boost_status/123',
    '/v1/games', '/v1/boost_status/123']);
});

test('unnamed game exit requires the sole running game and a matching request', async t => {
  const running = { ...installed, state: 'running' };
  const other = { ...running, appId: 999 };
  const { tools, turn } = fixture(t);
  const paths = scriptService(t, [{ status: 'ok', games: [running, other] }, { status: 'ok', games },
    { status: 'ok', games: [running] }, 'close_requested', 'unavailable']);
  const close = tools.get('amadeus_ibm5100_close')!;
  for (const status of ['ambiguous', 'ambiguous', 'close_requested']) {
    assert.deepEqual((await close(turn(dm, '把游戏关了'))!.execute('id', { appId: 123, selection: 'sole_running' })).details, { status });
  }
  assert.deepEqual(paths, ['/v1/games', '/v1/games', '/v1/games', '/v1/close/123', '/v1/games']);
});

test('a loading accelerator only accepts a new submission after a negative status and never after acknowledgement', async t => {
  const data = { status: 'ok', games };
  const paths = scriptService(t, [data, 'client_starting', 'not_accelerated', 'client_starting', 'not_accelerated',
    'boost_requested', 'not_accelerated', 'client_starting', 'accelerated',
    data, 'boost_requested', 'not_accelerated', 'accelerated',
    data, 'not_accelerated', 'client_starting', 'not_accelerated', 'client_starting', 'not_accelerated',
    'client_starting', 'not_accelerated']);
  const request = { action: 'boost', appId: 123 } as const;
  for (const status of ['accelerated', 'accelerated', 'boost_unconfirmed']) {
    assert.deepEqual(await runGame(request, { id: createHmac('sha256', key).update(randomUUID()).digest('hex'),
      key, infer: async () => request, signal: new AbortController().signal,
      current: () => true, approve: () => {}, pause: async () => {} }), { status });
  }
  const check = '/v1/boost_status/123', boost = '/v1/boost/123';
  assert.deepEqual(paths, ['/v1/games', check, check, boost, check, boost, check, check, check,
    '/v1/games', check, check, check, '/v1/games', check, boost, check, boost, check, boost, check]);
});

test('standalone power observation uses only new samples, never infers shutdown from network errors', async t => {
  let now = 1000000;
  t.mock.method(Date, 'now', () => now);
  const pause = async (ms: number) => { now += ms; };
  const samples: [string, number][] = [['ok', 1000], ['ok', 1010], ['unreachable', 1015],
    ['unreachable', 1015], ['ok', 1025], ['unreachable', 1030], ['unreachable', 1035]];
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    assert.equal(url, 'http://ibm5100-reader:8080/snapshot');
    const sample = samples.shift();
    if (!sample) throw Error('offline');
    return Response.json({ status: sample[0], sampledAt: sample[1] });
  });
  assert.equal(await observePower('wake', () => true, pause), 'online_confirmed');
  assert.equal(now, 1010000);
  assert.equal(await observePower('shutdown', () => true, pause), 'shutdown_confirmed');
  assert.equal(now, 1035000);
  assert.equal(await observePower('shutdown', () => true, pause), 'shutdown_requested');
  const start = now;
  assert.equal(await observePower('wake', () => true, pause), 'wake_sent');
  assert.equal(now - start, 180_000);
  assert.equal(await observePower('wake', () => false, pause), undefined);
});

test('standalone commands edit the original and send one result, reads stay silent', async t => {
  const registry = globalThis as Record<string, unknown>;
  const old = registry[COMPLETION_PORTS_GLOBAL];
  t.after(() => { registry[COMPLETION_PORTS_GLOBAL] = old; });
  const decisions = [{ action: 'wake' }, { action: 'launch', appId: 123 }, { action: 'boost', appId: 123 },
    { action: 'close', appId: 123, selection: 'named' }, { action: 'boost_status', appId: 123 }];
  const { tools, turn } = fixture(t, async () => decisions.shift());
  const data = { status: 'ok', games };
  scriptService(t, ['already_online', data, 'ready', 'launch_requested',
    { status: 'ok', games: [{ ...installed, state: 'running' }] }, data, 'accelerated', data, 'close_requested', 'unavailable', data, 'accelerated']);
  for (const [action, first, final] of [['wake', '核对电源请求', '已在线'], ['launch', '核对安装状态', '游戏已运行'],
    ['boost', '核对安装状态', '已加速'], ['close', '核对安装状态', '游戏退出未确认'], ['boost_status', '', '']] as const) {
    const ctx = turn(dm, action);
    let sends = 0;
    const edits: string[] = [];
    registry[COMPLETION_PORTS_GLOBAL] = new Map([[ctx.sessionKey, {
      messageId: ctx.amadeusHabitatMessageId, accountId: 'secondary', expiresAt: Date.now() + 60000,
      progressText: async (text: string, progress: boolean, receipt: AsyncReceipt) => {
        sends++;
        if (!receipt) { assert.equal(text, '检查好了。'); return {messageId:'end'}; }
        assert.equal(text, receipt.ack || receipt.first);
        edits.push(text + '\n\n' + receipt.first);
        receipt.play(async line => { edits.push(line); });
        return {messageId:"first"};
      },
    }]]);
    await tools.get('amadeus_ibm5100_' + action)!(ctx)!.execute('one', action === 'wake' ? {} : { appId: 123, ...(action === 'close' && { selection: 'named' }), ...(action === 'boost' && { operation: 'start' }) });
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(sends, first ? 2 : 0);
    if (first) {
      assert.ok(edits[0]?.includes(first), action + JSON.stringify(edits));
      assert.ok(edits.at(-1)?.includes(final));
    }
  }
});

test('LeiGod open and pause use the selected operation without starting timing', async t => {
  const { tools, turn } = fixture(t, async () => assert.fail('no secondary inference'));
  const data = { status: 'ok', games };
  const paths = scriptService(t, [data, 'ready', data, 'paused']);
  const boost = tools.get('amadeus_ibm5100_boost')!;
  for (const [message, operation, status] of [
    ['把 Orbit 的雷神页面调出来，先别计时', 'open', 'ready'],
    ['Orbit 先停一下雷神计时', 'pause', 'paused'],
    ['Orbit', 'unknown', 'forbidden'],
  ] as const) {
    const ctx = turn(dm, message);
    assert.equal(boost({ ...ctx, senderIsOwner: false }), null);
    assert.deepEqual((await boost(ctx)!.execute('id', { appId: 123, operation })).details, { status });
  }
  assert.deepEqual(paths, ['/v1/games', '/v1/boost_open/123', '/v1/games', '/v1/boost_pause/123']);
});

test('owner preparation returns after receipt and survives a later group turn', async t => {
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  const { tools, turn } = fixture(t, async (_, data) => {
    if ('message' in data) return { action: 'wake', next: ['boost_start','launch'] };
    await pending;
    return resolved;
  });
  const paths = scriptService(t, [{status:'ok',games},'ready','accelerated','launch_requested',
    {status:'ok',games:[{...installed,state:'running'}]}]);
  const ctx = turn(main, '准备 Orbit');
  const registry = globalThis as Record<string, unknown>;
  const old = registry[COMPLETION_PORTS_GLOBAL];
  t.after(() => { registry[COMPLETION_PORTS_GLOBAL] = old; });
  const edits: string[] = [];
  registry[COMPLETION_PORTS_GLOBAL] = new Map([[ctx.sessionKey, {
    messageId: ctx.amadeusHabitatMessageId, accountId: 'secondary', expiresAt: Date.now() + 60000,
    progressText: async (_text: string, _progress: boolean, receipt: AsyncReceipt) => {
      if (receipt) receipt.play(async line => { edits.push(line); });
      return {messageId:'first'};
    },
  }]]);
  const prepare = tools.get('amadeus_ibm5100_prepare')!;
  assert.deepEqual((await prepare(ctx)!.execute('first',plan)).details,{status:'in_progress'});
  const concurrent = prepare(turn(main,'准备 Orbit'))!;
  assert.match(concurrent.description, /本人控制任务在执行/);
  assert.deepEqual((await concurrent.execute('second',plan)).details,{status:'busy'});
  release();
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.deepEqual(paths,['/v1/games','/v1/steam','/v1/boost_status/123','/v1/launch/123','/v1/games']);
  assert.match(edits.at(-1)!, /游戏已启动 ✅/);
  assert.match(prepare(turn(main,'准备 Orbit'))!.description, /可提交新委托/);
});

test('accepted shutdown uses one editable reply through later group messages, clock ticks and monitor events', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() + 1000 });
  const start = Date.now();
  const tick = async (ms: number) => {
    t.mock.timers.tick(ms);
    await new Promise<void>(resolve => setImmediate(resolve));
  };
  const { tools, turn } = fixture(t, async () => assert.fail('unexpected inference'));
  const ctx = turn(main, '关闭IBM');
  registerVoiceReplyPrompt({ rootDir: new URL('../', import.meta.url).pathname, config: {},
    pluginConfig: {}, logger: { info() {}, warn() {} }, on() {} } as unknown as OpenClawPluginApi);
  const boundary = (globalThis as Record<string, unknown>)[DELIVERY_BOUNDARY_GLOBAL] as {
    createWhatsAppPlan(port: WhatsAppDeliveryPort): any;
  };
  const frames: string[] = [];
  let sends = 0;
  let accepted = false;
  const port: WhatsAppDeliveryPort = {
    sessionKey: ctx.sessionKey, accountId: 'secondary', conversationId: main.nativeChannelId,
    messageId: ctx.amadeusHabitatMessageId, inboundVoice: false, start() {}, stop() {},
    sendVoice: async () => assert.fail(), sendImage: async () => assert.fail(), sendDocument: async () => assert.fail(),
    sendText: async (text, progress, theater) => {
      assert.ok(progress);
      assert.equal(accepted, !theater);
      if (!theater) {
        frames.push(text);
        sends++;
        return { messageId: 'result' };
      }
      sends++;
      assert.equal(text, theater.ack);
      frames.push(theater.first);
      theater.play(async line => { frames.push(line); });
      return { messageId: 'original' };
    },
  };
  const plan = boundary.createWhatsAppPlan(port);
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    if (url.endsWith('/v1/shutdown')) {
      accepted = true;
      return Response.json({ status: 'shutdown_requested' });
    }
    assert.equal(url, 'http://ibm5100-reader:8080/snapshot');
    return Response.json({ status: Date.now() - start >= 25000 ? 'unreachable' : 'ok', sampledAt: Date.now() / 1000 });
  });
  const tool = tools.get('amadeus_ibm5100_shutdown')!(ctx)!;
  assert.deepEqual((await tool.execute('id', {})).details, { status: 'in_progress' });
  await tick(0);
  assert.equal(sends, 1);
  assert.match(frames[0]!, /^```\n🎮 .*00:00/);
  assert.equal(await plan.delivery.preparePayload({}, { kind: 'final' }), null);
  assert.deepEqual(await plan.delivery.deliver({}, { kind: 'final' }), { visibleReplySent: true });
  assert.equal(plan.finalize({}), true);
  boundary.createWhatsAppPlan({ ...port, messageId: 'unrelated', sendText: async () => assert.fail() });
  turn(main, '其他消息');
  for (let i = 0; i < 4; i++) await tick(5000);
  assert.match(frames.at(-1)!, /正在关机 00:20/);
  await tick(5000);
  assert.match(frames.at(-1)!, /正在关机 00:25/);
  await tick(5000);
  assert.match(frames.at(-2)!, /已关机 00:30/);
  await tick(60000);
  assert.equal(frames.length, 6);
  assert.equal(frames.at(-1), '检查好了。');
  assert.equal(sends, 2);
});

test('owner download watch edits the original receipt and never launches, including after a 100% sample', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
  const { tools, turn } = fixture(t);
  const ctx = turn(dm, '帮我盯着 Moon 下载');
  const game = games[1]!;
  const paths = scriptService(t, [game, { ...game, downloaded: 250 }, { ...game, state: 'installed' }]
    .map(item => ({ status: 'ok', games: [installed, item] })));
  const registry = globalThis as Record<string, unknown>;
  const old = registry[COMPLETION_PORTS_GLOBAL];
  t.after(() => { registry[COMPLETION_PORTS_GLOBAL] = old; });
  const frames: string[] = [];
  let sends = 0;
  registry[COMPLETION_PORTS_GLOBAL] = new Map([[ctx.sessionKey, {
    messageId: ctx.amadeusHabitatMessageId, accountId: 'secondary', expiresAt: Date.now() + 60000,
    progressText: async (text: string, _progress: boolean, receipt: AsyncReceipt) => {
      sends++;
      if (!receipt) return {messageId:'end'};
      frames.push(text + '\n\n' + receipt.first);
      receipt.play(async line => { frames.push(line); });
      return {messageId:'first'};
    },
  }]]);
  const query = tools.get('amadeus_ibm5100_games')!(ctx)!;
  assert.deepEqual((await query.execute('watch', { watchAppId: 456 })).details, { status: 'tracking', appId: 456 });
  assert.match(frames[0]!, /Moon\n├ 下载进度 60% ⏳/);
  for (const [ms, line] of [[15000, '下载进度 60%'], [5000, '等待安装确认'], [10000, '游戏已更新 ✅']] as const) {
    t.mock.timers.tick(ms);
    await new Promise(resolve => setImmediate(resolve));
    assert.ok(frames.at(-1)?.includes(line));
  }
  assert.equal(sends, 2);
  assert.deepEqual(paths, Array(3).fill('/v1/games'));
});

test('owner preparation waits for matching installed app before Steam, boost and launch', async t => {
  const paths = scriptService(t, [
    { status: 'ok', games }, { status: 'ok', games: [installed, { ...games[1], state: 'installed' }] },
    'ready', 'accelerated', 'running',
  ]);
  const details = await runGame({ action: 'prepare', game: 'Moon', steps: ['wake','boost_start','launch'] }, {
    key, id: 'one', signal: AbortSignal.timeout(1000), current: () => true, approve() {},
    infer: async () => ({ appId: 456 }), pause: async () => {},
  });
  assert.deepEqual(details, { status: 'running', appId: 456,
    steps: { wake: 'already_online', update: 'updated', steam: 'ready', boost: 'accelerated', launch: 'running' } });
  assert.deepEqual(paths, ['/v1/games', '/v1/games', '/v1/steam', '/v1/boost_status/456', '/v1/launch/456']);
});

test('owner update-only operation is single-use, never wakes, boosts or launches, even when offline', async t => {
  const { tools, turn } = fixture(t, async () => resolved);
  const pending = { status: 'ok', games: [{ ...installed, state: 'update_required' }] };
  const paths = scriptService(t, [pending, 'update_requested', 'unavailable', { status: 'ok', games },
    { status: 'ok', games: [{ ...installed, state: 'updating' }] }, pending, 'manual_update']);
  const make = tools.get('amadeus_ibm5100_prepare')!;
  const args = { game: 'Orbit', steps: ['update'] };
  for (const status of ['update_requested', 'unavailable', 'no_update_pending', 'updating', 'manual_update']) {
    const tool = make(turn(dm, '只更新 Orbit'))!;
    assert.equal(((await tool.execute('update', args)).details as { status: string }).status, status);
    assert.deepEqual((await tool.execute('again', args)).details, { status: 'forbidden' });
  }
  assert.equal(((await make(turn(dm, '无效组合'))!.execute('bad', { ...args, steps: ['close','launch'] })).details as { status: string }).status, 'invalid_parameters');
  assert.deepEqual(paths, ['/v1/games', '/v1/update/123', '/v1/games', '/v1/games', '/v1/games', '/v1/games', '/v1/update/123']);
});

test('a requested update before launch requires fresh matching installation evidence', async t => {
  const pending = { status: 'ok', games: [{ ...installed, state: 'update_required' }] };
  const paths = scriptService(t, [pending, 'update_requested', { status: 'ok', games: [] },
    pending, 'update_requested', { status: 'ok', games }, 'ready', 'running', pending]);
  const run = (update: boolean) => runGame({ action: 'prepare', game: 'Orbit',
    steps: update ? ['update','launch'] : ['launch'] }, {
    key, id: randomUUID(), signal: AbortSignal.timeout(1000), current: () => true, approve() {},
    infer: async () => resolved, pause: async () => {},
  });
  assert.equal((await run(true)).status, 'update_unknown');
  assert.deepEqual(await run(true), { status: 'running', appId: 123,
    steps: { wake: 'already_online', update: 'updated', steam: 'ready', launch: 'running' } });
  assert.equal((await run(false)).status, 'manual_update');
  assert.deepEqual(paths, ['/v1/games', '/v1/update/123', '/v1/games', '/v1/games', '/v1/update/123',
    '/v1/games', '/v1/steam', '/v1/launch/123', '/v1/games']);
});

test('single launch cannot be silently expanded to an owner wake or billed prep by a tool call', async t => {
  const decisions = [{action:'launch'}, {action:'boost_start',next:['launch']}, {}, undefined];
  const { tools, turn } = fixture(t, async (_, data) => {
    assert.deepEqual(data, {message:'只打开 Orbit', device:'IBM-5100'});
    return decisions.shift();
  });
  const paths = scriptService(t, []);
  while (decisions.length) {
    const prepare = tools.get('amadeus_ibm5100_prepare')!(turn(dm, '只打开 Orbit'))!;
    assert.deepEqual((await prepare.execute('id', plan)).details, {status:'clarify'});
  }
  assert.deepEqual(paths, []);
});

test('owner exit observes the same game twice, then pauses and exits with unique signed ids', async t => {
  const running = { status:'ok', games:[{...installed,state:'running'}] };
  const stopped = { status:'ok', games:[installed] };
  const paths = scriptService(t, [running, 'close_requested', running, stopped, stopped, 'paused', 'booster_exited',
    'already_paused', 'booster_exited']);
  const run = (named:boolean) => runGame({ action:'prepare',
    ...(named && {game:'Orbit'}), steps: named ? ['close','boost_pause','boost_exit'] : ['boost_pause','boost_exit'] }, {
    id: randomUUID(), key, current: () => true, signal: new AbortController().signal,
    approve: () => {}, infer: async () => resolved, pause: async () => {},
  });
  assert.deepEqual(await run(true), {status:'booster_exited',appId:123,
    steps:{close:'closed',boost_pause:'paused',boost_exit:'booster_exited'}});
  assert.deepEqual(await run(false), {status:'booster_exited',steps:{boost_pause:'already_paused',boost_exit:'booster_exited'}});
  assert.deepEqual(paths, ['/v1/games','/v1/close/123','/v1/games','/v1/games','/v1/games',
    '/v1/boost_pause/123','/v1/boost_exit/123','/v1/boost_pause/0','/v1/boost_exit/0']);
});

test('owner current-client operations allow no game id only where safe', async t => {
  const { tools, turn } = fixture(t);
  const paths = scriptService(t,['client_running','not_accelerated']);
  for (const [action, raw, status] of [['boost',{operation:'open',appId:0},'client_running'],['boost_status',{appId:0},'not_accelerated'],
    ['boost',{operation:'start'},'invalid_parameters']] as const) {
    const tool = tools.get('amadeus_ibm5100_' + action)!(turn(main,'雷神'))!;
    assert.deepEqual((await tool.execute('id', raw)).details,{status});
  }
  assert.deepEqual(paths,['/v1/boost_open/0','/v1/boost_status/0']);
});

test('same new owner message after a detached lookup failure submits again without stale busy or a second wake', async t => {
  const inventory = {status:'ok',games};
  const paths = scriptService(t, ['unavailable','wake_sent',inventory,inventory,'ready','accelerated','running']);
  const answers = [undefined,undefined,resolved];
  const {tools,turn} = fixture(t, async (_, data) => 'message' in data
    ? {action:'wake',next:['boost_start','launch']} : answers.shift());
  const registry = globalThis as Record<string, unknown>;
  const old = registry[COMPLETION_PORTS_GLOBAL];
  t.after(() => { registry[COMPLETION_PORTS_GLOBAL] = old; });
  // Even a delayed final WhatsApp edit must not retain the device lock.
  let release!: () => void;
  const slowEdit = new Promise<void>(resolve => { release = resolve; });
  t.after(() => release());
  for (const expected of ['游戏匹配暂不可用','游戏已启动']) {
    const ctx = turn(main,'准备 Orbit');
    const frames: string[] = [];
    registry[COMPLETION_PORTS_GLOBAL] = new Map([[ctx.sessionKey, {
      messageId: ctx.amadeusHabitatMessageId, accountId: 'secondary', expiresAt: Date.now() + 60000,
      progressText: async (_: string, _progress: boolean, receipt?: AsyncReceipt) => {
        receipt?.play(async frame => {
          frames.push(frame);
          if (frame.includes('游戏匹配暂不可用')) await slowEdit;
        });
        return {messageId:randomUUID()};
      },
    }]]);
    const tool = tools.get('amadeus_ibm5100_prepare')!(ctx)!;
    assert.match(tool.description, /可提交新委托/);
    assert.deepEqual((await tool.execute('requested',plan)).details,{status:'in_progress'});
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.ok(frames.at(-1)?.includes(expected));
  }
  assert.deepEqual(paths,['/v1/games','/v1/wake','/v1/games','/v1/games','/v1/steam','/v1/boost_status/123','/v1/launch/123']);
});

test('on a slow boot IBM gets a full Steam window and retries only the game selection', async t => {
  let now = 0;
  t.mock.method(Date,'now',() => now);
  const paths = scriptService(t, ['unavailable','wake_sent',...Array(34).fill('unavailable'),{status:'ok',games},
    ...Array(29).fill('steam_starting'),'ready','accelerated','running']);
  let attempts = 0;
  const result = await runGame({action:'prepare',game:'Orbit',steps:['wake','boost_start','launch']},{
    id:randomUUID(),key,signal:new AbortController().signal,current:()=>true,approve:()=>{},
    infer:async () => ++attempts === 1 ? undefined : resolved, pause:async ms => {now += ms;},
  });
  assert.equal(result.status,'running');
  assert.equal(attempts,2);
  assert.equal(now,315_000);
  assert.deepEqual(paths.filter(p => !['/v1/games','/v1/steam'].includes(p)),['/v1/wake','/v1/boost_status/123','/v1/launch/123']);
});
