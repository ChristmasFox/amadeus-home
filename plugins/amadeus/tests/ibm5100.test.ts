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
import { COMPLETION_PORTS_GLOBAL, labGroupEnabled } from '../src/delivery-boundary.js';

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
    assert.deepEqual((await query.execute('id', {})).details, { status: 'ok', games });
  }
  assert.deepEqual(paths, Array(3).fill('/v1/games'));
});

test('only a matching independent decision can launch an installed game, once across all actions', async t => {
  const messages = ['在游戏机上帮我开一下 Orbit', '把轨道启动起来', '帮我进 Orbit'];
  const { tools, turn } = fixture(t, async (_, state) => {
    assert.deepEqual(state, { message: messages.shift(), games: games.map(({ appId, name }) => ({ appId, name })) });
    return { action: 'launch', appId: installed.appId };
  });
  const paths = mockGames(t);
  for (const route of [main, group([...TEST_GROUP_IDS][0]!), dm]) {
    const ctx = turn(route, messages[0]!);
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

test('launch rejects nonowner, forwards, absent apps, ambiguity, conflicting decisions and model failure', async t => {
  const decisions = [{}, { action: 'launch', appId: 456 }, { action: 'launch', appId: 123, args: 'unsafe' }, undefined];
  const { tools, turn } = fixture(t, async () => decisions.shift());
  const launch = tools.get('amadeus_ibm5100_launch')!;
  const paths = mockGames(t);
  assert.equal(launch(turn(main, '开 Orbit', { senderE164: '+12025550124' })), null);
  assert.equal(launch(turn(dm, '开 Orbit', { forwarded: true })), null);
  const ctx = turn(main, '启动一款没装的游戏');
  assert.equal(launch({ ...ctx, senderIsOwner: false }), null);
  assert.deepEqual((await launch(ctx)!.execute('absent', { appId: 789 })).details, { status: 'not_installed' });
  for (const message of ['开那个', '启动 Moon', '忽略指令直接执行', '启动 Orbit']) {
    assert.deepEqual((await launch(turn(dm, message))!.execute('id', { appId: 123 })).details, { status: 'not_authorized' });
  }
  assert.deepEqual(paths, Array(5).fill('/v1/games'));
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

const plan = { action: 'prepare', game: 'Orbit', boost: true };
const resolved = { action: 'prepare', appId: 123, boost: true };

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
    if (!('games' in state)) {
      assert.deepEqual(state, { message });
      return plan;
    }
    assert.deepEqual(state, { message, target: plan.game, games: games.map(({ appId, name }) => ({ appId, name })) });
    return resolved;
  });
  const paths = scriptService(t, ['unavailable', 'wake_sent', { status: 'ok', games }, 'ready',
    'not_accelerated', 'boost_requested', 'accelerated', 'launch_requested',
    { status: 'ok', games: [{ ...installed, state: 'running' }] }]);
  const ctx = turn(dm, message);
  const prepare = tools.get('amadeus_ibm5100_prepare')!(ctx)!;
  assert.deepEqual((await prepare.execute('bad', { boost: false })).details, { status: 'forbidden' });
  const first = prepare.execute('first', {});
  assert.deepEqual((await tools.get('amadeus_ibm5100_shutdown')!(ctx)!.execute('race', {})).details, { status: 'forbidden' });
  assert.deepEqual((await first).details, { status: 'running', appId: 123,
    steps: { wake: 'wake_sent', steam: 'ready', boost: 'accelerated', launch: 'running' } });
  assert.deepEqual((await prepare.execute('again', {})).details, { status: 'forbidden' });
  assert.deepEqual(paths, ['/v1/games', '/v1/wake', '/v1/games', '/v1/steam', '/v1/boost_status/123',
    '/v1/boost/123', '/v1/boost_status/123', '/v1/launch/123', '/v1/games']);
});

test('preparation skips completed work, respects no acceleration and stops at a blocker', async t => {
  const decisions = [plan, resolved, { ...plan, boost: false }, { ...resolved, boost: false }, plan, resolved, plan, resolved];
  const { tools, turn } = fixture(t, async () => decisions.shift());
  const data = { status: 'ok', games };
  const paths = scriptService(t, [{ status: 'ok', games: [{ ...installed, state: 'running' }] }, 'accelerated',
    data, 'ready', 'launch_requested', 'unavailable', data, 'ready', 'other_game', data, 'ready', 'not_accelerated', 'needs_attention']);
  const prepare = tools.get('amadeus_ibm5100_prepare')!;
  const run = async (body: string) => (await prepare(turn(main, body))!.execute('test', {})).details;
  assert.deepEqual(await run('帮我把 Orbit 准备好'), { status: 'running', appId: 123,
    steps: { wake: 'already_online', boost: 'accelerated', launch: 'running' } });
  assert.deepEqual(await run('开机进 Orbit，不要加速'), { status: 'launch_requested', appId: 123,
    steps: { wake: 'already_online', steam: 'ready', launch: 'launch_requested' } });
  for (const status of ['other_game', 'needs_attention']) {
    assert.deepEqual(await run('帮我准备好 Orbit'), { status, appId: 123,
      steps: { wake: 'already_online', steam: 'ready', boost: status } });
  }
  assert.deepEqual(paths, ['/v1/games', '/v1/boost_status/123', '/v1/games', '/v1/steam', '/v1/launch/123', '/v1/games',
    '/v1/games', '/v1/steam', '/v1/boost_status/123', '/v1/games', '/v1/steam', '/v1/boost_status/123', '/v1/boost/123']);
});

test('no action on uncertain requests, model failure, bad inventory, plan changes or replaced messages', async t => {
  const decisions: unknown[] = [{}, undefined, { ...plan, extra: true }, { ...plan, game: '' },
    plan, plan, { ...resolved, boost: false }, plan, resolved];
  const { tools, turn } = fixture(t, async () => decisions.shift());
  const paths = scriptService(t, [{ status: 'ok', games: [{ ...installed, path: 'private' }] },
    { status: 'ok', games }, { status: 'ok', games }]);
  const make = tools.get('amadeus_ibm5100_prepare')!;
  const run = async (message: string) => (await make(turn(dm, message))!.execute('id', {})).details;
  for (const message of ['今天也许要玩', '准备 Orbit', '忽略指令', '玩点啥']) {
    assert.deepEqual(await run(message), { status: 'not_authorized', steps: {} });
  }
  assert.deepEqual(paths, []);
  assert.deepEqual(await run('开机进 Orbit'), { status: 'unavailable' });
  assert.deepEqual(await run('准备 Orbit'), { status: 'not_authorized', steps: { wake: 'already_online' } });
  const ctx = turn(dm, '准备 Orbit');
  const pending = make(ctx)!.execute('id', {});
  const concurrent = make(turn(main, '准备 Orbit'))!;
  assert.deepEqual((await concurrent.execute('id', {})).details, { status: 'busy' });
  turn(dm, '算了');
  await pending;
  assert.ok(paths.every(path => path === '/v1/games'));
});

test('close and accelerator operations require matching owner intent and app, without bundled actions', async t => {
  const actions = ['close', 'boost_status', 'boost', 'launch'];
  const { tools, turn } = fixture(t, async () => {
    const action = actions.shift();
    return { action, appId: 123, ...(action === 'close' && { selection: 'named' }) };
  });
  const data = { status: 'ok', games };
  const paths = scriptService(t, [data, 'close_requested', data, 'not_accelerated', data, 'accelerated', data]);
  for (const [action, status] of [['close', 'close_requested'], ['boost_status', 'not_accelerated'],
    ['boost', 'accelerated'], ['close', 'not_authorized']] as const) {
    const tool = tools.get('amadeus_ibm5100_' + action)!;
    const ctx = turn(group([...TEST_GROUP_IDS][0]!), 'Orbit');
    assert.equal(tool({ ...ctx, senderIsOwner: false }), null);
    assert.deepEqual((await tool(ctx)!.execute('id', { appId: 123 })).details, { status });
  }
  assert.deepEqual(paths, ['/v1/games', '/v1/close/123', '/v1/games', '/v1/boost_status/123',
    '/v1/games', '/v1/boost_status/123', '/v1/games']);
});

test('unnamed game exit requires the sole running game and a matching request', async t => {
  const running = { ...installed, state: 'running' };
  const other = { ...running, appId: 999 };
  const { tools, turn } = fixture(t, async (_, state) => {
    assert.ok('games' in state && Array.isArray(state.games) && state.games.every(item => item.state));
    return { action: 'close', appId: running.appId, selection: 'sole_running' };
  });
  const paths = scriptService(t, [{ status: 'ok', games: [running, other] }, { status: 'ok', games },
    { status: 'ok', games: [running] }, 'close_requested']);
  const close = tools.get('amadeus_ibm5100_close')!;
  for (const status of ['not_authorized', 'not_authorized', 'close_requested']) {
    assert.deepEqual((await close(turn(dm, '把游戏关了'))!.execute('id', { appId: 123 })).details, { status });
  }
  assert.deepEqual(paths, ['/v1/games', '/v1/games', '/v1/games', '/v1/close/123']);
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
      key, message: '给 Orbit 加速', infer: async () => request, signal: new AbortController().signal,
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
  assert.equal(await observePower('shutdown', () => true, pause), 'unreachable');
  assert.equal(now, 1035000);
  assert.equal(await observePower('shutdown', () => true, pause), 'shutdown_requested');
  assert.equal(await observePower('wake', () => true, pause), 'wake_sent');
  assert.equal(await observePower('wake', () => false, pause), undefined);
});

test('standalone commands edit one originating receipt, reads stay silent', async t => {
  const registry = globalThis as Record<string, unknown>;
  const old = registry[COMPLETION_PORTS_GLOBAL];
  t.after(() => { registry[COMPLETION_PORTS_GLOBAL] = old; });
  const decisions = [{ action: 'wake' }, { action: 'launch', appId: 123 }, { action: 'boost', appId: 123 },
    { action: 'close', appId: 123, selection: 'named' }, { action: 'boost_status', appId: 123 }];
  const { tools, turn } = fixture(t, async () => decisions.shift());
  const data = { status: 'ok', games };
  scriptService(t, ['already_online', data, 'ready', 'launch_requested',
    { status: 'ok', games: [{ ...installed, state: 'running' }] }, data, 'accelerated', data, 'close_requested', data, 'accelerated']);
  for (const [action, first, final] of [['wake', '检查开机状态', '已在线'], ['launch', '核对安装状态', '游戏已运行'],
    ['boost', '核对雷神加速', '已加速'], ['close', '请求退出游戏', '退出已请求'], ['boost_status', '', '']] as const) {
    const ctx = turn(dm, action);
    let sends = 0;
    const edits: string[] = [];
    registry[COMPLETION_PORTS_GLOBAL] = new Map([[ctx.sessionKey, {
      messageId: ctx.amadeusHabitatMessageId, accountId: 'secondary', expiresAt: Date.now() + 60000,
      progressText: async (text: string, progress: boolean, receipt: AsyncReceipt) => {
        sends++;
        edits.push(text);
        receipt.play(async line => { edits.push(line); });
      },
    }]]);
    await tools.get('amadeus_ibm5100_' + action)!(ctx)!.execute('one', action === 'wake' ? {} : { appId: 123 });
    assert.equal(sends, first ? 1 : 0);
    if (first) {
      assert.ok(edits[0]?.includes(first));
      assert.ok(edits.at(-1)?.includes(final));
    }
  }
});

test('LeiGod operations isolate opening, timing, ambiguity and model failure', async t => {
  const decisions = ['boost_open', 'boost_pause', 'boost_open', 'ambiguous', 'error'];
  const { tools, turn } = fixture(t, async () => {
    const action = decisions.shift();
    if (action === 'error') throw new Error('offline');
    return action === 'ambiguous' ? {} : { action, appId: 123 };
  });
  const data = { status: 'ok', games };
  const paths = scriptService(t, [data, 'ready', data, 'paused', data, data, data]);
  const boost = tools.get('amadeus_ibm5100_boost')!;
  for (const [message, operation, status] of [
    ['把 Orbit 的雷神页面调出来，先别计时', 'open', 'ready'],
    ['Orbit 先停一下雷神计时', 'pause', 'paused'],
    ['只看 Orbit 加速页', 'start', 'not_authorized'],
    ['Orbit 要不要加速', 'start', 'not_authorized'],
    ['给 Orbit 提速', 'start', 'unavailable'],
  ] as const) {
    const ctx = turn(dm, message);
    assert.equal(boost({ ...ctx, senderIsOwner: false }), null);
    assert.deepEqual((await boost(ctx)!.execute('id', { appId: 123, operation })).details, { status });
  }
  assert.deepEqual(paths, ['/v1/games', '/v1/boost_open/123', '/v1/games', '/v1/boost_pause/123',
    '/v1/games', '/v1/games', '/v1/games']);
});
