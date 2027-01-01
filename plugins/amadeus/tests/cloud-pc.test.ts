import { setImmediate } from 'node:timers/promises';
import { COMPLETION_PORTS_GLOBAL } from '../src/delivery-boundary.js';
import type { AsyncReceipt } from '../src/async-receipt.js';
import { gameTheater } from '../src/capabilities/ibm5100/game-theater.js';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import type { OpenClawPluginApi } from 'openclaw/plugin-sdk/core';
import { registerCloudPc, submitPc } from '../src/capabilities/habitat/cloud-pc.js';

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
function fixture(decision: unknown = { action: 'wake' }, state = 'online', heartbeat = shutdownHeartbeat, control?: typeof requestControl) {
  const hooks: Record<string, Hook> = {};
  let tool!: Factory;
  const calls: string[] = [];
  const api = {
    pluginConfig: { ownerWhatsappAccountId: 'secondary' },
    on(name: string, hook: Hook) { hooks[name] = hook; },
    registerTool(factory: Factory) { tool = factory; },
  } as unknown as OpenClawPluginApi;
  registerCloudPc(api, async (_, data) => 'message' in data && 'action' in data ? { text: 'result' in data ? '检查好了。' : '交给我吧。' } : Array.isArray(decision) ? decision.shift() : decision, () => ({ phone: dm.requesterSenderId, key, alias: 'test', group: main.nativeChannelId }),
    () => main.nativeChannelId, async action => { calls.push(action); return action === 'status' ? state : action === 'shutdown' ? 'shutdown_requested' : 'wake_sent'; },
    async (_, turn) => turn.identities.includes(dm.requesterSenderId) ? 'one' : 'two',
    control ?? (async (person, _id, action) => { calls.push(person + '/' + action); return {status:'shutdown_requested'}; }), heartbeat);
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
      amadeusMessageId: messageId, amadeusSenderIsOwner: false, ...prompt });
    return { ...route, senderIsOwner: false, requesterSenderId: senderId, amadeusHabitatMessageId: messageId, amadeusHabitatRunId: runId };
  }
  return { tool, turn, calls };
}
test('only the bound member in personal DM and main group without a mention, once per turn', async () => {
  for (const route of [dm, main]) {
    const { tool, turn, calls } = fixture();
    const ctx = turn(route, '让我的电脑醒过来');
    const t = tool(ctx)!;
    await t.execute('one', { action: 'wake' });
    await t.execute('two', { action: 'wake' });
    assert.deepEqual(calls, ['wake']);
    if (route === dm) assert.equal(tool(turn(route, 'test', { senderE164: '+12025550124' })), null);
    assert.equal(tool(turn(route, 'test', { forwarded: true })), null);
    assert.equal(tool(turn(route, 'test', {}, { trigger: 'cron' })), null);
    assert.equal(tool({ ...turn(route, 'test'), requesterSenderId: '+12025550124', senderIsOwner: true }), null);
  }
});
test('no cross-group, ambiguous, negated, forged or failed inference wake', async () => {
  for (const [message, decision] of [['不要开机', {}], ['开一下', {}], ['开机', undefined], ['在线吗', {action:'status'}]]) {
    const { tool, turn, calls } = fixture(decision ?? null);
    assert.equal(tool(turn(group('999@g.us'), 'test')), null);
    assert.equal(tool(turn(group('999@g.us'), 'test', { selfMention: true })), null);
    const ctx = turn(main, String(message));
    await tool({...ctx, amadeusHabitatRunId: 'other'})!.execute('fake', {action:'wake'});
    await tool(ctx)!.execute('mismatch', {action:'wake'});
    assert.deepEqual(calls, []);
  }
  const { tool, turn, calls } = fixture({action:'status'});
  await tool(turn(main, '我家电脑连着网吗'))!.execute('status', {action:'status'});
  assert.deepEqual(calls, ['status']);
});

test('shutdown needs its own fresh instruction and dispatches once without confirmation', async () => {
  const { tool, turn, calls } = fixture({action:'shutdown'});
  const t = tool(turn(main, '帮我把我那台电脑正常关掉'))!;
  assert.deepEqual((await t.execute('shutdown', {action:'shutdown'})).details, {status:'shutdown_requested'});
  await t.execute('again', {action:'shutdown'});
  await tool(turn(dm, 'test'))!.execute('bad', {action:'shutdown', device:'other'});
  assert.deepEqual(calls, ['one/shutdown']);
});

test('an explicit mention remains optional and cannot grant authority', async () => {
  for (const selfMention of [true, false]) {
    const { tool, turn, calls } = fixture();
    const other = tool(turn(main, '帮我开电脑', { selfMention, senderE164: '+12025550124' }))!;
    assert.deepEqual((await other.execute('other', {action:'wake'})).details, {status:'unsupported'});
    const t = tool(turn(main, '帮我开电脑', { selfMention }))!;
    assert.deepEqual((await t.execute('wake', {action:'wake'})).details, {status:'wake_sent'});
    assert.deepEqual(calls, ['wake']);
  }
});

import { createHmac } from 'node:crypto';
import { collectorShutdown } from '../src/capabilities/habitat/collector-shutdown.js';

test('one authenticated submission, poll receipt only and reject unauthenticated success', async () => {
  const calls: string[] = [];
  const sign = (s: string) => createHmac('sha256', key).update(s).digest('hex');
  const signal = AbortSignal.timeout(5000);
  const run = (current: boolean, invalid = false) => collectorShutdown('1'.repeat(64), key, signal, () => current,
    async (_url, init) => {
      const { op, id, at, mac } = JSON.parse(String(init?.body));
      calls.push(op);
      const input = ['collector-pc-v1', op, id, at].join(':');
      assert.equal(mac, sign(input));
      const status = op === 'submit' ? 'queued' : 'shutdown_requested';
      return Response.json({ status, mac: invalid ? '' : sign(input + ':' + status) });
    }, async () => 'fixture', async () => {});
  assert.equal(await run(false), 'no_shutdown');
  assert.deepEqual(calls, []);
  assert.equal(await run(true), 'shutdown_requested');
  assert.deepEqual(calls, ['submit', 'receipt']);
  assert.equal(await run(true, true), 'unknown');
  assert.deepEqual(calls, ['submit', 'receipt', 'submit']);
});

test('only authorized wake signs live WOL, status remains read-only and failures never resend', async () => {
  const calls: string[] = [];
  const sign = (text: string) => createHmac('sha256', key).update(text).digest('hex');
  const request = (action: string, allowed = true, valid = true) =>
    submitPc(action, '1'.repeat(64), key, AbortSignal.timeout(5000), () => allowed, async (_url, init) => {
      const body = String(init?.body);
      const cmd = JSON.parse(body);
      calls.push(cmd.action);
      assert.equal(new Headers(init?.headers).get('X-PC-MAC'), sign(body));
      assert.equal(cmd.mode, action === 'wake' ? 'live' : 'preview');
      const status = action === 'wake' ? 'wake_sent' : 'offline';
      return Response.json({ status, mac: valid ? sign(body + ':' + status) : '' });
    });
  assert.equal(await request('wake', false), 'forbidden');
  assert.equal(await request('other'), 'forbidden');
  assert.equal(await request('status'), 'offline');
  assert.equal(await request('wake'), 'wake_sent');
  assert.equal(await request('wake', true, false), 'unknown');
  assert.deepEqual(calls, ['status', 'wake', 'wake']);
});

import { memberTask, requestControl, shutdownHeartbeat } from '../src/capabilities/habitat/member-control.js';

test('second member can only shut down their own binding and cannot select a target', async () => {
  const { tool, turn, calls } = fixture({action:'shutdown'});
  for (const message of ['关一下我的机器','请把我的电脑正常关闭']) {
    const t = tool(turn(main, message, {senderE164:'+12025550124'}))!;
    await t.execute('spoof', {action:'shutdown',personId:'one'});
    await t.execute('ok', {action:'shutdown'});
  }
  assert.deepEqual(calls, ['two/shutdown','two/shutdown']);
});
test('game matching uses current library, checks identity before each step and fails closed', async () => {
  for (const [choice, changed, expected] of [
    [{appId: 30},false,['library','steam_status','boost_start','launch']], [{appId: 20},true,['library']],
    [{appId: 42},false,['library']], [{},false,['library']], [null,false,['library']],
  ] as const) {
    const calls: string[] = [];
    await memberTask(['boost_start','launch'],'加速后打开我的游戏','req',async () => changed && calls.length ? 'other' : 'person',
      async () => choice, AbortSignal.timeout(1000), () => true, undefined,
      async (p,_id,action,appId) => {
        assert.equal(p,'person');
        calls.push(action);
        if (action === 'library') return {status:'library',detail:'20 A | installed | 0/0\n30 B | installed | 0/0\n'};
        if (action === 'steam_status') { assert.equal(appId, 0); return { status: 'ready' }; }
        assert.equal(appId,30);
        return {status:'accelerated'};
      });
    assert.deepEqual(calls,expected);
  }
});
test('generic control polls only the original receipt and never resubmits', async () => {
  const ops: string[] = [];
  const r = await requestControl('p','id','close',45,AbortSignal.timeout(500),()=>true,async (_,init)=>{
    const req=JSON.parse(String(init?.body));
    assert.deepEqual(req,{personId:'p',op:req.op,id:'id',action:'close',appId:45});
    ops.push(req.op);
    return Response.json({status:ops.length===1?'delivered':'close_requested'});
  },async ()=>'token',async ()=>{});
  assert.deepEqual(ops,['submit','receipt']);
  assert.equal(r.status,'close_requested');
});

test('two group turns stay isolated while the same sender supersedes a stale request', async () => {
  const {tool, turn, calls} = fixture({action:'shutdown'});
  const stale = tool(turn(main, '关闭电脑'))!;
  const first = tool(turn(main, '现在关机'))!;
  const second = tool(turn(main, '我要关机', {senderE164:'+12025550124'}))!;
  await stale.execute('stale',{action:'shutdown'});
  await second.execute('second',{action:'shutdown'});
  await first.execute('first',{action:'shutdown'});
  assert.deepEqual(calls,['two/shutdown','one/shutdown']);
});

test('bound member shutdown confirms two offline samples with one submission and one receipt', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
  const { tool, turn, calls } = fixture({ action: 'shutdown' }, 'offline');
  const ctx = turn(dm, '关掉我的电脑');
  const frames: string[] = [];
  const registry = globalThis as Record<string, unknown>;
  const old = registry[COMPLETION_PORTS_GLOBAL];
  t.after(() => { registry[COMPLETION_PORTS_GLOBAL] = old; });
  registry[COMPLETION_PORTS_GLOBAL] = new Map([[ctx.sessionKey, {
    messageId: ctx.amadeusHabitatMessageId, accountId: 'secondary', expiresAt: Date.now() + 60000,
    progressText: async (text: string, _progress: boolean, receipt: AsyncReceipt) => {
      if (!receipt) return { messageId: 'end' };
      frames.push(text + '\n\n' + receipt.first);
      receipt.play(async body => { frames.push(body); });
      return { messageId: 'first' };
    },
  }]]);
  assert.deepEqual((await tool(ctx)!.execute('shutdown', { action: 'shutdown' })).details, {status:'in_progress'});
  await setImmediate();
  for (const label of ['正在关机', '已关机']) {
    t.mock.timers.tick(5000);
    await setImmediate();
    assert.ok(frames.at(-1)?.includes('「' + label));
  }
  assert.match(frames[0]!, /核对电源请求/);
  assert.equal(frames.length, 4);
  assert.deepEqual(calls, ['one/shutdown', 'status', 'status']);
});

test('member preparation includes only the selected library game, boost and launch', async () => {
  const frames: string[] = [];
  const scene = gameTheater(() => true, async receipt => {
    frames.push(receipt.first);
    receipt.play(async body => { frames.push(body); });
  });
  scene.plan(['boost_start','launch'], false, true);
  const reply = await memberTask(['boost_start','launch'], 'private', 'id', async () => 'person',
    async () => ({ appId: 30 }), AbortSignal.timeout(1000), () => true, scene,
    async (_person, _id, action) => action === 'library'
      ? { status: 'library', detail: '30 Orbit | installed | 0/0' }
      : { status: action === 'steam_status' ? 'ready' : action === 'boost_start' ? 'accelerated' : 'running' });
  await scene.finish(reply.status);
  assert.match(frames.at(-1)!, /\nOrbit\n├ Steam 已就绪 ✅\n├ 雷神加速已开启 ✅\n└ 游戏已启动 ✅/);
  assert.ok(frames.every(frame => !frame.includes('private') && !frame.includes('IBM')));
});

test('ordinary member shutdown follows their own heartbeat without a router or another submission', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
  const ages = [5, 10, 15, 20, 25];
  const receipts: string[] = [];
  const { tool, turn, calls } = fixture({ action: 'shutdown' }, 'online', (person, id, signal, active) =>
    shutdownHeartbeat(person, id, signal, active, async (url, init) => {
      const body = JSON.parse(String(init?.body));
      if (String(url).endsWith('/query')) return Response.json({ state: 'bound', ageSeconds: ages.shift() });
      receipts.push([body.personId, body.op, body.action, body.id].join('/'));
      return Response.json({ status: 'shutdown_requested' });
    }, async () => 'fixture'));
  const ctx = turn(main, '把我的机器关掉', { senderE164: '+12025550124' });
  const frames: string[] = [];
  const registry = globalThis as Record<string, unknown>;
  const old = registry[COMPLETION_PORTS_GLOBAL];
  t.after(() => { registry[COMPLETION_PORTS_GLOBAL] = old; });
  registry[COMPLETION_PORTS_GLOBAL] = new Map([[ctx.sessionKey, {
    messageId: ctx.amadeusHabitatMessageId, accountId: 'secondary', expiresAt: Date.now() + 60000,
    progressText: async (text: string, _progress: boolean, receipt: AsyncReceipt) => {
      if (!receipt) return { messageId: 'end' };
      frames.push(text + '\n\n' + receipt.first);
      receipt.play(async body => { frames.push(body); });
      return { messageId: 'first' };
    },
  }]]);
  assert.deepEqual((await tool(ctx)!.execute('shutdown', { action: 'shutdown' })).details, {status:'in_progress'});
  await setImmediate();
  for (let i = 1; i <= 5; i++) {
    t.mock.timers.tick(5000);
    await setImmediate();
    assert.ok(frames.at(-1)?.includes(i === 5 ? '「已关机' : '「正在关机'));
  }
  assert.deepEqual(calls, ['two/shutdown']);
  assert.equal(receipts.length, 2);
  assert.match(receipts[0]!, /^two\/receipt\/shutdown\/[a-f0-9]{64}$/);
  assert.equal(receipts[0], receipts[1]);
});

test('missing heartbeat, unbound device or lost receipt never confirms shutdown', async () => {
  for (const data of [{ state: 'bound' }, { state: 'unbound', ageSeconds: 20 }, { state: 'bound', ageSeconds: 30 }]) {
    const result = await shutdownHeartbeat('p', 'id', AbortSignal.timeout(1000), () => true,
      async url => Response.json(String(url).endsWith('/query') ? data : { status: 'unknown' }), async () => 'fixture');
    assert.equal(result, undefined);
  }
});

test('member preparation works without wake support and releases the group while the library is pending', async t => {
  const calls: string[] = [];
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  const plan = { action:'wake', next:['boost_start','launch'] };
  const { tool, turn, calls: router } = fixture([plan, plan, {appId: 30}], 'online', shutdownHeartbeat,
    async (person, _id, action, app) => {
      calls.push([person, action, app].join('/'));
      await pending;
      if (action === 'library') return { status: 'library', detail: '30 Orbit | installed | 0/0' };
      return { status: action === 'steam_status' ? 'ready' : action === 'boost_start' ? 'accelerated' : 'running' };
    });
  const flags = { senderE164: '+12025550124' };
  const ctx = turn(main, '开机，帮我准备 Orbit', flags);
  const frames: string[] = [];
  const registry = globalThis as Record<string, unknown>;
  const old = registry[COMPLETION_PORTS_GLOBAL];
  t.after(() => { registry[COMPLETION_PORTS_GLOBAL] = old; });
  registry[COMPLETION_PORTS_GLOBAL] = new Map([[ctx.sessionKey, {
    messageId: ctx.amadeusHabitatMessageId, accountId: 'secondary', expiresAt: Date.now() + 60000,
    progressText: async (text: string, _progress: boolean, receipt: AsyncReceipt) => {
      if (!receipt) return { messageId: 'end' };
      frames.push(text + '\n\n' + receipt.first);
      receipt.play(async body => { frames.push(body); });
      return { messageId: 'first' };
    },
  }]]);
  const first = tool(ctx)!;
  assert.deepEqual((await first.execute('prepare', plan)).details, {status:'in_progress'});
  assert.deepEqual((await first.execute('again', { action: 'library' })).details, {status:'already_handled'});
  await setImmediate();
  assert.deepEqual(calls, ['two/library/0']);
  assert.match(tool(turn(main, '准备 Orbit'))!.description, /可提交新委托/);
  const next = tool(turn(main, '准备 Orbit', flags))!;
  assert.match(next.description, /本人控制任务在执行/);
  assert.deepEqual((await next.execute('race', plan)).details, {status:'busy'});
  release();
  await setImmediate();
  assert.deepEqual(router, []);
  assert.deepEqual(calls, ['two/library/0', 'two/steam_status/0', 'two/boost_start/30', 'two/launch/30']);
  assert.match(tool(turn(main, '准备 Orbit', flags))!.description, /可提交新委托/);
  assert.match(frames.at(-1)!, /你的电脑 已在线 ✅\n├ Steam 已就绪 ✅\n├ 雷神加速已开启 ✅\n└ 游戏已启动 ✅/);
});

test('offline members stop, manual starts skip wake, and only a confirmed boost allows launch', async () => {
  for (const state of ['offline','manual','wake','obstructed','unconfirmed','running']) {
    const steps: string[] = [];
    let samples = 0;
    const ids = new Set<string>();
    const reply = await memberTask(['wake','boost_start','launch'],'Orbit','req',async () => 'member',async () => ({appId:30}),
      AbortSignal.timeout(2000), () => true, undefined, async (_, id, action) => {
        assert.ok(!ids.has(id));
        ids.add(id);
        steps.push(action);
        if (action === 'library') {
          if (++samples === 1 && ['offline','wake'].includes(state)) return {status:'unavailable'};
          const running = state === 'running' || steps.includes('launch');
          return {status:'library',detail:'30 Orbit | ' + (running ? 'running' : 'installed') + ' | 0/0'};
        }
        if (action === 'steam_status') return {status:'ready'};
        if (action === 'boost_start') return {status:['obstructed','unconfirmed'].includes(state) ? state : 'accelerated'};
        return {status:'launch_requested'};
      }, undefined, undefined, { wait: async () => {}, ...(state !== 'offline' && {
        power: async () => { steps.push('wake'); return 'wake_sent'; },
      }) });
    assert.deepEqual(steps, state === 'offline' || state === 'running' ? ['library']
      : ['obstructed','unconfirmed'].includes(state) ? ['library','steam_status','boost_start']
      : [...(state === 'wake' ? ['library','wake'] : []),'library','steam_status','boost_start','launch','library']);
    assert.equal(reply.status, state === 'offline' ? 'client_unavailable'
      : ['obstructed','unconfirmed'].includes(state) ? state : 'running');
  }
});

test('only the same member can resume a safe preparation, never after success or failed inference', async () => {
  const plan = {action:'boost_start',next:['launch']};
  const resume = {action:'resume'};
  const answers = [null, {}, plan, {appId:30}, resume, resume, {appId:30}, resume];
  let first = true;
  const {tool, turn} = fixture(answers, 'online', shutdownHeartbeat, async (_, _id, action) => {
    if (action === 'library') return {status:'library',detail:'30 Orbit | installed | 0/0'};
    if (action === 'steam_status') return {status:'ready'};
    if (action === 'boost_start' && first) { first = false; return {status:'obstructed'}; }
    return {status:action === 'boost_start' ? 'accelerated' : 'running'};
  });
  let count = 0;
  for (const [message, status, other] of [['准备 Orbit','clarify'],['不要启动游戏','clarify'],['帮我备好 Orbit','obstructed'],
    ['确认','clarify',true],['开好了，再来','running'],['再来','clarify']] as const) {
    const ctx = turn(main, message, other ? {senderE164:'+12025550124'} : {});
    assert.deepEqual((await tool(ctx)!.execute('go',count++ < 3 ? plan : resume)).details,{status});
  }
});

test('member preparation waits through Steam login before billing and uses fresh receipt ids', async () => {
  for (const outcome of ['ready','upgrade_required','locked','forbidden']) {
    const calls: string[] = [];
    const ids = new Set<string>();
    let valid = true;
    const response = await memberTask(['wake','boost_start','launch'], '准备 Orbit', 'id', async () => valid ? 'user' : undefined,
      async () => ({appId:30}), AbortSignal.timeout(2000), () => true, undefined, async (person,id,action,appId) => {
        assert.equal(person,'user');
        assert.ok(!ids.has(id));
        ids.add(id);
        calls.push(action);
        if (action === 'library') return {status:'library',detail:'30 Orbit | installed | 0/0'};
        if (action === 'steam_status') {
          assert.equal(appId,0);
          if (calls.length === 2) return {status:'steam_login'};
          if (calls.length === 3) return {status:'steam_starting'};
          if (outcome === 'forbidden') valid = false;
          return {status: valid ? outcome : 'ready'};
        }
        assert.equal(appId,30);
        return {status: action === 'boost_start' ? 'accelerated' : 'running'};
      }, undefined, undefined, {wait:async () => {},power:async () => assert.fail('already online')});
    assert.equal(response.status, outcome === 'ready' ? 'running' : outcome);
    assert.deepEqual(calls, ['library','steam_status','steam_status','steam_status',
      ...(outcome === 'ready' ? ['boost_start','launch'] : [])]);
  }
});

test('member stops after a missing, stale, conflicting or partial exit observation', async () => {
  const installed = '30 Orbit | installed | 0/0';
  for (const [sample, status] of [[installed,'library'], [installed,'library_partial'], ['20 Other | installed | 0/0','library'],
    ['030 Orbit | installed | 0/0','library'], [installed + '\n' + installed, 'library'], ['30 Orbit | installed | x/y','library']] as const) {
    const calls: string[] = [];
    const reply = await memberTask(['close','boost_pause','boost_exit'], '退出 Orbit 和雷神','id',async () => 'user',
      async () => ({appId:30}), AbortSignal.timeout(2000), () => true, undefined, async (_, _id, action, appId) => {
        calls.push(action);
        if (action === 'library') return calls.length === 1 ? {status:'library',detail:'30 Orbit | running | 0/0'} : {status,detail:sample};
        assert.equal(appId,30);
        return {status: action === 'close' ? 'close_requested' : action === 'boost_pause' ? 'paused' : 'booster_exited'};
      }, undefined, undefined, {wait:async () => {}});
    const confirmed = sample === installed && status === 'library';
    assert.equal(reply.status, confirmed ? 'booster_exited' : 'close_requested');
    assert.deepEqual(calls, ['library','close','library', ...(confirmed ? ['library','boost_pause','boost_exit'] : [])]);
  }
});

test('a named acceleration query reads only the selected installed app, current client uses no game id', async () => {
  for (const scoped of [false,true]) {
    const calls: [string,number][] = [];
    const {tool,turn} = fixture([{action:'boost_status',scoped},{appId:30}], 'online', shutdownHeartbeat, async (_, _id, op,id) => {
      calls.push([op,id]);
      return op === 'library' ? {status:'library',detail:'30 Orbit | installed | 0/0'} : {status:'accelerated'};
    });
    const result = await tool(turn(main,'查雷神状态'))!.execute('id',{action:'boost_status'});
    assert.equal((result.details as {status:string}).status,'accelerated');
    assert.deepEqual(calls, scoped ? [['library',0],['boost_status',30]] : [['boost_status',0]]);
  }
});

test('empty followups are a single action, review mismatch never sends power or billing commands', async () => {
  const {turn,tool,calls} = fixture([{action:'status'}, {action:'launch'}, {action:'wake',next:['launch']}, {action:'wake',next:['launch','boost_start']}]);
  await tool(turn(main,'电脑在线吗'))!.execute('id',{action:'status',next:[]});
  for (let i=0;i<3;i++) {
    const result = await tool(turn(main,'只启动 Orbit'))!.execute('id',{action:'wake',next:['boost_start','launch']});
    assert.deepEqual(result.details,{status:'clarify'});
  }
  assert.deepEqual(calls,['status']);
});

test('a new identical member request can run after game matching fails, retaining per-message deduplication', async () => {
  const plan = {action:'wake', next:['boost_start','launch']};
  const calls: string[] = [];
  const ids = new Set<string>();
  const {tool,turn} = fixture([plan,undefined,undefined,plan,{appId:30}], 'online', shutdownHeartbeat,
    async (_,id,action) => {
      assert.ok(!ids.has(id));
      ids.add(id);
      calls.push(action);
      if (action === 'library') return {status:'library',detail:'30 Orbit | installed | 0/0'};
      return {status:action === 'steam_status' ? 'ready' : action === 'boost_start' ? 'accelerated' : 'running'};
    });
  for (const status of ['match_unavailable','running']) {
    const request = tool(turn(main,'准备 Orbit'))!;
    assert.match(request.description,/可提交新委托/);
    assert.deepEqual((await request.execute('submit',plan)).details,{status});
    assert.deepEqual((await request.execute('duplicate',plan)).details,{status:'already_handled'});
  }
  assert.deepEqual(calls,['library','library','steam_status','boost_start','launch']);
});

test('only an adapted member polls for up to three minutes after one wake, then waits for Steam', async t => {
  let now = 0;
  t.mock.method(Date,'now',() => now);
  for (const readyAt of [170_000,180_000]) {
    now = 0;
    const calls: string[] = [];
    const result = await memberTask(['wake','boost_start','launch'],'准备 Orbit','request',async ()=>'member',
      async () => ({appId:30}),new AbortController().signal,()=>true,undefined,async (_,id,step)=>{
        calls.push(step);
        if (step === 'library') return now < readyAt ? {status:'unavailable'} : {status:'library',detail:'30 Orbit | installed | 0/0'};
        if (step === 'steam_status') return {status:now < 315_000 ? 'steam_login' : 'ready'};
        return {status:step === 'boost_start' ? 'accelerated' : 'running'};
      },undefined,undefined,{power:async ()=>{calls.push('wake');return 'wake_sent';},wait:async ()=>{now+=5000;}});
    const slow = readyAt === 180_000;
    assert.equal(now, slow ? 180_000 : 315_000);
    assert.equal(result.status,slow ? 'boot_timeout' : 'running');
    assert.deepEqual(calls.filter(c=>!['library','steam_status'].includes(c)),slow ? ['wake'] : ['wake','boost_start','launch']);
  }
});

test('closing the accelerator alone requires a confirmed pause, never relaunches or closes a game', async () => {
  for (const [pause, exit, status] of [['unconfirmed','','unconfirmed'],['game_running','','game_running'],
    ['already_paused','booster_exited','booster_exited'],['paused','pause_required','paused_exit_unconfirmed']] as const) {
    const calls: string[] = [];
    const result = await memberTask(['boost_pause','boost_exit'],'关闭雷神','request',async ()=>'member',
      async ()=>assert.fail('no game selection'),new AbortController().signal,()=>true,undefined,async (_,id,step,appId)=>{
        assert.equal(appId,0);
        calls.push(step);
        return {status:step === 'boost_pause' ? pause : exit};
      });
    assert.equal(result.status,status);
    assert.deepEqual(calls,exit ? ['boost_pause','boost_exit'] : ['boost_pause']);
  }
});
