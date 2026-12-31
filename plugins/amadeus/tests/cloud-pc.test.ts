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
type Factory = (context: unknown) => { execute(id: string, raw: unknown): Promise<{ details: unknown }> } | null;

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
    [{appId: 30},false,['library','boost_start','launch']], [{appId: 20},true,['library']],
    [{appId: 42},false,['library']], [{},false,['library']], [null,false,['library']],
  ] as const) {
    const calls: string[] = [];
    await memberTask('prepare','加速后打开我的游戏','req',async () => changed && calls.length ? 'other' : 'person',
      async () => choice, AbortSignal.timeout(1000), () => true, undefined,
      async (p,_id,action,appId) => {
        assert.equal(p,'person');
        calls.push(action);
        if (action === 'library') return {status:'library',detail:'20 A | installed | 0/0\n30 B | installed | 0/0\n'};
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
  const reply = await memberTask('prepare', 'private', 'id', async () => 'person',
    async () => ({ appId: 30 }), AbortSignal.timeout(1000), () => true, scene,
    async (_person, _id, action) => action === 'library'
      ? { status: 'library', detail: '30 Orbit | installed | 0/0' }
      : { status: action === 'boost_start' ? 'accelerated' : 'running' });
  await scene.finish(reply.status);
  assert.match(frames.at(-1)!, /\nOrbit\n├ 雷神加速已开启 ✅\n└ 游戏已启动 ✅/);
  assert.ok(frames.every(frame => !frame.includes('private') && !frame.includes('IBM') && !frame.includes('Steam 已就绪')));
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
  const plan = { game: 'Orbit', wake: true, boost: true };
  const { tool, turn, calls: router } = fixture([plan, plan, {appId: 30}], 'online', shutdownHeartbeat,
    async (person, _id, action, app) => {
      calls.push([person, action, app].join('/'));
      await pending;
      if (action === 'library') return { status: 'library', detail: '30 Orbit | installed | 0/0' };
      return { status: action === 'boost_start' ? 'accelerated' : 'running' };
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
  assert.deepEqual((await first.execute('prepare', { action: 'prepare' })).details, {status:'in_progress'});
  assert.deepEqual((await first.execute('again', { action: 'library' })).details, {status:'already_handled'});
  await setImmediate();
  assert.deepEqual(calls, ['two/library/0']);
  const next = tool(turn(main, '准备 Orbit', flags))!;
  assert.deepEqual((await next.execute('race', {action:'prepare'})).details, {status:'busy'});
  release();
  await setImmediate();
  assert.deepEqual(router, []);
  assert.deepEqual(calls, ['two/library/0', 'two/boost_start/30', 'two/launch/30']);
  assert.match(frames.at(-1)!, /你的电脑 已在线 ✅\n├ 雷神加速已开启 ✅\n└ 游戏已启动 ✅/);
});

test('offline members stop, manual starts skip wake, and only a confirmed boost allows launch', async () => {
  for (const state of ['offline','manual','wake','obstructed','unconfirmed','running']) {
    const steps: string[] = [];
    let samples = 0;
    const ids = new Set<string>();
    const reply = await memberTask('prepare','Orbit','req',async () => 'member',async () => ({appId:30}),
      AbortSignal.timeout(2000), () => true, undefined, async (_, id, action) => {
        assert.ok(!ids.has(id));
        ids.add(id);
        steps.push(action);
        if (action === 'library') {
          if (++samples === 1 && ['offline','wake'].includes(state)) return {status:'unavailable'};
          const running = state === 'running' || steps.includes('launch');
          return {status:'library',detail:'30 Orbit | ' + (running ? 'running' : 'installed') + ' | 0/0'};
        }
        if (action === 'boost_start') return {status:['obstructed','unconfirmed'].includes(state) ? state : 'accelerated'};
        return {status:'launch_requested'};
      }, undefined, undefined, { wait: async () => {}, ...(state !== 'offline' && {
        power: async () => { steps.push('wake'); return 'wake_sent'; },
      }) });
    assert.deepEqual(steps, state === 'offline' || state === 'running' ? ['library']
      : ['obstructed','unconfirmed'].includes(state) ? ['library','boost_start']
      : [...(state === 'wake' ? ['library','wake'] : []),'library','boost_start','launch','library']);
    assert.equal(reply.status, state === 'offline' ? 'client_unavailable'
      : ['obstructed','unconfirmed'].includes(state) ? state : 'running');
  }
});

test('only the same member can resume a safe preparation, never after success or failed inference', async () => {
  const answers = [null, {}, {game:'Orbit',wake:false,boost:true}, {appId:30}, {resume:true}, {resume:true}, {appId:30}, {resume:true}];
  let first = true;
  const {tool, turn} = fixture(answers, 'online', shutdownHeartbeat, async (_, _id, action) => {
    if (action === 'library') return {status:'library',detail:'30 Orbit | installed | 0/0'};
    if (action === 'boost_start' && first) { first = false; return {status:'obstructed'}; }
    return {status:action === 'boost_start' ? 'accelerated' : 'running'};
  });
  for (const [message, status, other] of [['准备 Orbit','clarify'],['不要启动游戏','clarify'],['帮我备好 Orbit','obstructed'],
    ['确认','clarify',true],['开好了，再来','running'],['再来','clarify']] as const) {
    const ctx = turn(main, message, other ? {senderE164:'+12025550124'} : {});
    assert.deepEqual((await tool(ctx)!.execute('go',{action:'prepare'})).details,{status});
  }
});
