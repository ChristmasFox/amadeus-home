import { memoryIntent, infer } from './owner-meaning.js';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import type { OpenClawPluginApi } from 'openclaw/plugin-sdk/core';
import { readPrivateFacts, rememberFact, SECTION_START, SECTION_END, projectMemoryPrompt, type NoteOrigin, type ProvenanceMarker } from '../src/memory-store.js';
import { readDigest, registerDmDigest, updateDigest } from '../src/dm-digest.js';
import { registerOwnerAssociation } from '../src/owner-association.js';

const owner = '15550100123';
const senderId = '+' + owner;
const accountId = 'secondary';
const sessionKey = `agent:main:whatsapp:${accountId}:direct:${senderId}`;
const midnight = Date.parse('2027-01-01T00:00:00+08:00');
const preference = '我平时喜欢喝燕麦拿铁。';
const question = '想点杯咖啡，有什么建议？';
type Hook = (event: object, context: object) => Promise<{ prependContext: string } | undefined>;

function fixture(t: TestContext, ownerMemoryMode: unknown = 'auto') {
  const workspaceDir = mkdtempSync(join(tmpdir(), 'owner-association-'));
  t.after(() => rmSync(workspaceDir, { recursive: true, force: true }));
  const ownerTargetFile = join(workspaceDir, 'owner.txt');
  writeFileSync(ownerTargetFile, owner);
  const pluginConfig = { ownerMemoryMode, ownerTargetFile, ownerWhatsappAccountId: accountId };
  const config = { agents: { defaults: { workspace: workspaceDir } } };
  const clock = { now: midnight - 1000 };
  const marks: Parameters<ProvenanceMarker>[0][] = [];
  const marker = { read: async (): Promise<NoteOrigin | undefined> => {
    const previous = marks.at(-1);
    if (previous) return { originClass: 'agent', fileHash: createHash('sha256').update(previous.contentAfter).digest('hex') };
  }, record: (async params => {
    marks.push(params);
    return async () => { marks.pop(); };
  }) as ProvenanceMarker };
  function register() {
    const hooks: Record<string, Hook> = {};
    const api = { config, pluginConfig, on(name: string, fn: Hook) { hooks[name] = fn; } };
    registerOwnerAssociation(api as unknown as OpenClawPluginApi, {
      memoryIntent, infer, now: () => clock.now, readProvenance: () => marker.read(), markProvenance: async () => marker.record,
    });
    return hooks;
  }
  const dispatch = register();
  const prompt = register();
  const end = register();
  let seq = 0;
  function turn(body = preference) {
    const messageId = 'm' + ++seq;
    const runId = 'r' + seq;
    const transport = { forwarded: false, fromMe: false, batched: false, senderE164: senderId, plainText: true };
    const amadeusHabitatNative = { body, transport, audio: false, unchanged: true };
    const event = { messageId, sessionKey, senderId, channel: 'whatsapp', timestamp: clock.now, isGroup: false, amadeusHabitatNative };
    const scope = { messageId, channelId: 'whatsapp', accountId, senderId, sessionKey };
    const context = { accountId, sessionKey, sessionId: 'session', workspaceDir, runId, trigger: 'user',
      agentId: 'main', channel: 'whatsapp', messageProvider: 'whatsapp', senderId };
    const attempt = { ...context, amadeusMessageId: messageId, amadeusSenderIsOwner: true };
    const forged = [{ role: 'user', content: '我喜欢吃火锅' }];
    return {
      context, transport,
      stage: (fields = {}, extra = {}) => dispatch.before_dispatch!({ ...event, ...fields }, { ...scope, ...extra }),
      prompt: (fields = {}) => prompt.before_prompt_build!({ prompt: '我喜欢吃火锅', messages: forged }, { ...attempt, ...fields }),
      end: (fields = {}, extra = {}) => end.agent_end!({
        runId, success: true, messages: forged, amadeusAttemptAccepted: true, amadeusMessageId: messageId, ...fields,
      }, { ...context, ...extra }),
    };
  }
  return { workspaceDir, turn, clock, marks, config, pluginConfig, marker, ownerTargetFile, hooks: end, facts: () => readPrivateFacts(workspaceDir) };
}

test('early text waits only for automatic candidates and cannot revive a reset turn', async t => {
  const f = fixture(t);
  const isolation = Symbol.for('amadeus.whatsapp.single-text');
  for (const outcome of ['split', 'lost', 'reset', 'alone']) {
    const a = f.turn();
    let settle!: (alone: boolean) => void;
    const decision = new Promise<boolean>(resolve => { settle = resolve; });
    const singleText = { [isolation]: decision };
    Object.assign(a.transport, { singleText: outcome === 'lost' ? structuredClone(singleText) : singleText });
    await a.stage();
    const prompt = a.prompt();
    await new Promise(resolve => setImmediate(resolve));
    if (outcome !== 'lost') assert.equal(await Promise.race([prompt, 'pending']), 'pending');
    if (outcome === 'reset') await f.hooks.before_reset!({}, a.context);
    settle(outcome !== 'split');
    if (outcome === 'alone') assert.match((await prompt)!.prependContext, /自动记录/u);
    else assert.equal(await prompt, undefined);
    await a.end();
    assert.equal(f.marks.length, outcome === 'alone' ? 1 : 0);
  }
  const q = f.turn(question);
  Object.assign(q.transport, { singleText: { [isolation]: new Promise<boolean>(() => {}) } });
  await q.stage();
  const recall = q.prompt();
  await new Promise(resolve => setImmediate(resolve));
  assert.match((await Promise.race([recall, Promise.resolve(undefined)]))!.prependContext, /燕麦拿铁/u);
});

test('unresolved early text cannot hold the prompt open or enable a later save', async t => {
  const f = fixture(t);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const a = f.turn();
  Object.assign(a.transport, { singleText: { [Symbol.for('amadeus.whatsapp.single-text')]: new Promise<boolean>(() => {}) } });
  await a.stage();
  const prompt = a.prompt();
  await new Promise(resolve => setImmediate(resolve));
  t.mock.timers.tick(600);
  assert.equal(await prompt, undefined);
  await a.end();
  assert.deepEqual(f.facts(), []);
});

test('independent registries associate only native text, using the message date across midnight', async t => {
  const f = fixture(t);
  const a = f.turn('小林是我的同事，明天和小林开会。');
  const b = f.turn();
  await a.stage();
  await b.stage();
  f.clock.now += 1100;
  const hint = await b.prompt();
  assert.match(hint!.prependContext, /不得声称已保存/u);
  assert.deepEqual(Object.keys(hint!), ['prependContext']);
  assert.deepEqual(await b.prompt(), hint);
  await a.prompt();
  assert.deepEqual(f.facts(), []);
  await a.end();
  await b.end();
  await b.end();
  assert.deepEqual(f.facts(), ['小林是我的同事', '计划于2027-01-01和小林开会', '我平时喜欢喝燕麦拿铁']
    .map(text => ({ text, day: '2026-12-31', automatic: true })));
  assert.equal(f.marks.length, 2);
  assert.ok(f.marks.every(m => m.relativePath === 'MEMORY.md' && m.sessionKey === sessionKey && m.sessionId === 'session'));
  for (const [body, wanted, unwanted] of [[question, /燕麦拿铁/u, /小林/u], ['今天和谁开会？', /2027-01-01.*小林.*今天.*同事/su, /拿铁/u]] as const) {
    const q = f.turn(body);
    await q.stage();
    const context = (await q.prompt())!.prependContext;
    assert.match(context, wanted);
    assert.doesNotMatch(context, unwanted);
  }
  const other = f.turn('写个排序程序');
  await other.stage();
  assert.equal(await other.prompt(), undefined);
  await other.end();
  assert.equal(f.facts().length, 3);
});

test('mode defaults to disabled and recall reads managed entries without adding candidates', async t => {
  for (const mode of ['off', 'invalid', null]) assert.deepEqual(fixture(t, mode).hooks, {});
  const f = fixture(t, 'recall');
  await rememberFact({ workspaceDir: f.workspaceDir, action: 'add', scope: 'private', text: '小林是我的同事', now: new Date(f.clock.now) });
  const q = f.turn('小林是谁？');
  await q.stage();
  assert.match((await q.prompt())!.prependContext, /同事/u);
  const a = f.turn();
  await a.stage();
  assert.equal(await a.prompt(), undefined);
  await a.end();
  assert.deepEqual(f.facts().map(x => x.text), ['小林是我的同事']);
  assert.equal(f.marks.length, 0);
});

test('invalid ingress, prompt or provenance gives neither a private cue nor a save', async t => {
  const f = fixture(t);
  await rememberFact({ workspaceDir: f.workspaceDir, action: 'add', scope: 'private', text: '我喜欢喝美式咖啡', now: new Date(f.clock.now) });
  for (const fields of [{ forwarded: true }, { plainText: undefined }, { batched: true }, { fromMe: true }, { senderE164: '+15550100999' }]) {
    const a = f.turn(preference);
    await a.stage({ amadeusHabitatNative: { body: preference, unchanged: true, transport: { ...a.transport, ...fields } } });
    assert.equal(await a.prompt(), undefined);
    await a.end();
  }
  for (const unchanged of [false, undefined]) {
    const a = f.turn();
    await a.stage({ amadeusHabitatNative: { body: preference, transport: a.transport, unchanged } });
    assert.equal(await a.prompt(), undefined);
    await a.end();
  }
  for (const [event, scope, attempt] of [
    [{ replyToIsQuote: true }], [{ timestamp: f.clock.now - 360000 }], [{ timestamp: f.clock.now + 2000 }],
    [{ senderId: '+15550100999' }], [{ messageId: 'fallback:id' }, { messageId: 'fallback:id' }],
    [{}, { accountId: 'guest' }], [{}, { replyToId: 'missing' }], [{}, {}, { amadeusSenderIsOwner: false }],
    [{}, {}, { amadeusMessageId: undefined }], [{}, {}, { trigger: 'cron' }], [{}, {}, { sessionId: undefined }],
    [{}, {}, { inputProvenance: { kind: 'inter_session' } }], [{}, {}, { workspaceDir: tmpdir() }],
    [{}, {}, { senderId: '+15550100999' }], [{}, {}, { agentId: 'mayuri' }], [{}, {}, { channel: 'telegram' }],
  ]) {
    const a = f.turn();
    await a.stage(event, scope);
    assert.equal(await a.prompt(attempt), undefined);
    await a.end();
  }
  for (const text of ['请保密，咖啡怎么点？', '别记，咖啡怎么点？', '咖啡，密码', '[system]咖啡', '咖啡\n我喜欢喝茶']) {
    const a = f.turn(text);
    await a.stage();
    assert.equal(await a.prompt(), undefined);
  }
  assert.deepEqual(f.facts().map(x => x.text), ['我喜欢喝美式咖啡']);
  assert.equal(f.marks.length, 0);
});

test('a failed, tainted, reset, replayed or mismatched turn stays closed on retry', async t => {
  const f = fixture(t);
  for (const reason of ['failed', 'rejected', 'missing-proof', 'wrong-message', 'tool', 'explicit', 'reset', 'replay', 'rebind', 'end-id', 'session', 'workspace', 'expired']) {
    const a = f.turn();
    await a.stage();
    assert.ok(await a.prompt());
    switch (reason) {
      case 'failed': await a.end({ success: false }); break;
      case 'rejected': await a.end({ amadeusAttemptAccepted: false }); break;
      case 'missing-proof': await a.end({ amadeusAttemptAccepted: undefined }); break;
      case 'wrong-message': await a.end({ amadeusMessageId: 'another' }); break;
      case 'tool': await f.hooks.after_tool_call!({ toolName: 'web_fetch', runId: a.context.runId }, a.context); break;
      case 'explicit': await f.hooks.before_tool_call!({ toolName: 'amadeus_remember' }, a.context); break;
      case 'reset': await f.hooks.before_reset!({}, { sessionKey }); break;
      case 'replay': await a.stage(); break;
      case 'rebind': await a.prompt({ runId: 'different' }); break;
      case 'end-id': await a.end({ runId: 'wrong' }); break;
      case 'session': await a.end({}, { sessionId: 'rotated' }); break;
      case 'workspace': await a.end({}, { workspaceDir: tmpdir() }); break;
      case 'expired': f.clock.now += 600_000; break;
    }
    await a.end();
    assert.deepEqual(f.facts(), [], reason);
  }
  assert.equal(f.marks.length, 0);
});

test('revocation or reset during a provenance reservation rolls the write back', async t => {
  for (const reason of ['owner', 'workspace', 'reset', 'mode', 'tool']) {
    const f = fixture(t);
    const a = f.turn();
    await a.stage();
    await a.prompt();
    let rolledBack = false;
    f.marker.record = async () => {
      if (reason === 'owner') writeFileSync(f.ownerTargetFile, '15550100999');
      if (reason === 'workspace') f.config.agents.defaults.workspace = tmpdir();
      if (reason === 'reset') await f.hooks.before_reset!({}, a.context);
      if (reason === 'mode') f.pluginConfig.ownerMemoryMode = 'off';
      if (reason === 'tool') await f.hooks.before_tool_call!({ toolName: 'read' }, a.context);
      return async () => { rolledBack = true; };
    };
    await a.end();
    assert.ok(rolledBack, reason);
    assert.deepEqual(readdirSync(f.workspaceDir), ['owner.txt']);
  }
});

test('a relevant follow-up waits for a fire-and-forget write, then revalidates the owner', async t => {
  for (const revoke of [false, true]) {
    const f = fixture(t);
    const a = f.turn();
    await a.stage();
    await a.prompt();
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const record = f.marker.record;
    f.marker.record = async params => { await gate; return record(params); };
    const writing = a.end();
    const q = f.turn(question);
    await q.stage();
    const cue = q.prompt();
    if (revoke) writeFileSync(f.ownerTargetFile, '15550100999');
    release();
    await writing;
    if (revoke) assert.equal(await cue, undefined);
    else assert.match((await cue)!.prependContext, /燕麦拿铁/u);
  }
});

test('one run cannot bind two messages or survive a conflicting completion', async t => {
  const f = fixture(t);
  const a = f.turn();
  const b = f.turn('小林是我的同事');
  await a.stage();
  await b.stage();
  await a.prompt();
  assert.equal(await b.prompt({ runId: a.context.runId }), undefined);
  await a.end();
  await b.end();
  const c = f.turn();
  await c.stage();
  await c.prompt();
  await c.end({}, { runId: 'wrong' });
  await c.end();
  assert.deepEqual(f.facts(), []);
});

test('pending relationship completes a related meeting cue even without a name in the follow-up', async t => {
  const f = fixture(t);
  const meeting = f.turn('明天和小林开会');
  await meeting.stage();
  await meeting.prompt();
  await meeting.end();
  const relation = f.turn('小林是我的同事');
  await relation.stage();
  await relation.prompt();
  const writing = relation.end();
  const q = f.turn('明天和谁开会？');
  await q.stage();
  const hint = await q.prompt();
  await writing;
  assert.match(hint!.prependContext, /小林.*同事/su);
});

test('an early tool only taints its own run even if a second message was already staged', async t => {
  const f = fixture(t);
  const a = f.turn();
  const b = f.turn('小林是我的同事');
  await a.stage();
  await b.stage();
  await f.hooks.before_tool_call!({ toolName: 'read', runId: a.context.runId }, a.context);
  await a.prompt();
  await a.end();
  assert.ok(await b.prompt());
  await b.end();
  assert.deepEqual(f.facts().map(x => x.text), ['小林是我的同事']);
});

test('identical message and run IDs in separate workspaces never share bindings, resets or facts', async t => {
  const first = fixture(t);
  const second = fixture(t);
  const a = first.turn();
  const b = second.turn('小林是我的同事');
  await a.stage();
  await b.stage();
  assert.ok(await a.prompt());
  assert.ok(await b.prompt());
  await second.hooks.before_reset!({}, b.context);
  await a.end();
  await b.end();
  assert.deepEqual(first.facts().map(x => x.text), ['我平时喜欢喝燕麦拿铁']);
  assert.deepEqual(second.facts(), []);
  const q = second.turn(question);
  await q.stage();
  assert.equal(await q.prompt(), undefined);
});

test('a failed marker and a stale turn after a manual forget cannot resurrect a fact', async t => {
  const f = fixture(t);
  const a = f.turn();
  await a.stage();
  await a.prompt();
  const original = f.marker.record;
  f.marker.record = async () => { throw new Error('unavailable'); };
  await a.end();
  assert.deepEqual(f.facts(), []);
  f.marker.record = original;
  const b = f.turn();
  await b.stage();
  await b.prompt();
  const fact = { workspaceDir: f.workspaceDir, scope: 'private', text: '我平时喜欢喝燕麦拿铁', now: new Date(f.clock.now + 5) } as const;
  assert.equal((await rememberFact({ ...fact, action: 'add' })).status, 'added');
  assert.equal((await rememberFact({ ...fact, action: 'forget' })).status, 'forgotten');
  await b.end();
  assert.deepEqual(f.facts(), []);
  assert.equal(f.marks.length, 0);
});

test('a fresh report renews an expired recent state once, without changing an explicit note', async t => {
  const f = fixture(t);
  const send = async (body: string) => {
    const q = f.turn(body);
    await q.stage();
    const hint = await q.prompt();
    await q.end();
    return hint?.prependContext ?? '';
  };
  await send('最近我一直加班');
  assert.match(await send('今天好累'), /加班/u);
  f.clock.now += 8 * 86_400_000;
  assert.doesNotMatch(await send('今天好累'), /加班/u);
  await send('我最近一直加班');
  await send('我最近一直加班');
  assert.match(await send('今天好累'), /加班/u);
  assert.deepEqual(f.facts(), [{ day: '2027-01-08', automatic: true, text: '我最近一直加班' }]);
  await rememberFact({ workspaceDir: f.workspaceDir, scope: 'private', action: 'replace',
    previousText: '我最近一直加班', text: '我最近一直加班', now: new Date(f.clock.now) });
  f.clock.now += 8 * 86_400_000;
  await send('我最近一直加班');
  assert.deepEqual(f.facts(), [{ day: '2027-01-08', automatic: false, text: '我最近一直加班' }]);
});

test('one conflicting relationship withholds every linked clause, in either order', async t => {
  for (const text of ['小林是我的妹妹，明天和小林见面', '明天和小林见面，小林是我的妹妹']) {
    const f = fixture(t);
    const send = async (body: string) => {
      const q = f.turn(body);
      await q.stage();
      const hint = await q.prompt();
      await q.end();
      return hint?.prependContext ?? '';
    };
    await send('小林是我的同事');
    const hint = await send(text);
    assert.match(hint, /歧义/u);
    assert.doesNotMatch(hint, /自动记录/u);
    assert.deepEqual(f.facts().map(r => r.text), ['小林是我的同事']);
    assert.doesNotMatch(await send('明天和谁见面？'), /小林/u);
  }
});

test('a conversational recall question is distinct from an instruction not to store anything', async t => {
  const f = fixture(t);
  const first = f.turn();
  await first.stage();
  await first.prompt();
  await first.end();
  for (const body of ['你记不记得我喜欢喝什么？', '你还记得我平时喝什么吗？']) {
    const q = f.turn(body);
    await q.stage();
    assert.match((await q.prompt())?.prependContext ?? '', /燕麦拿铁/u, body);
    await q.end();
  }
  for (const body of ['别记，我喜欢喝美式', '你不要记录我喝什么', '你记不记得我让你别记我喜欢喝什么',
    '把我的咖啡偏好抹掉', '别再提我喝什么', '我的咖啡偏好请删了']) {
    const q = f.turn(body);
    await q.stage();
    assert.equal(await q.prompt(), undefined, body);
    await q.end();
  }
  assert.equal(f.marks.length, 1);
});

test('the source and contents of the private note must agree before recall or automatic enrichment', async t => {
  const f = fixture(t);
  const send = async (body: string) => {
    const q = f.turn(body);
    await q.stage();
    const hint = await q.prompt();
    await q.end();
    return hint?.prependContext;
  };
  await send('小林是我的同事');
  const initial = f.marks[0]!;
  assert.equal(initial.contentBefore, '');
  assert.equal(initial.requirePriorRecord, false);
  const fileHash = createHash('sha256').update(initial.contentAfter).digest('hex');
  f.marker.read = async () => ({ originClass: 'agent', fileHash });
  assert.match((await send('小林是谁？'))!, /同事/u);
  for (const read of [
    async () => undefined,
    async () => ({ originClass: 'untrusted', fileHash }),
    async () => ({ originClass: 'agent', fileHash: '0'.repeat(64) }),
    async () => { throw new Error('unavailable'); },
    async () => {
      writeFileSync(f.ownerTargetFile, '15550100999');
      return { originClass: 'agent', fileHash };
    },
  ]) {
    f.marker.read = read;
    assert.equal(await send('小林是谁？'), undefined);
    assert.equal(await send(preference), undefined);
    assert.equal(f.marks.length, 1);
    writeFileSync(f.ownerTargetFile, owner);
  }
  f.marker.read = async () => ({ originClass: 'agent', fileHash });
  await send(preference);
  assert.equal(f.marks[1]!.contentBefore, initial.contentAfter);
  assert.equal(f.marks[1]!.requirePriorRecord, true);
});

function conversation(t: TestContext) {
  const f = fixture(t);
  f.clock.now = Date.parse('2026-12-13T10:00:00+08:00');
  const send = async (body: string) => {
    f.clock.now += 2000;
    const q = f.turn(body);
    await q.stage();
    const cue = await q.prompt();
    await q.end();
    return cue?.prependContext ?? '';
  };
  return { ...f, send, saved: () => f.facts().map(row => row.text) };
}

test('rephrased tastes share a slot, a clear switch retires only that drink, and another preference coexists', async t => {
  const f = conversation(t);
  await f.send('我喜欢喝燕麦拿铁');
  await f.send('我爱喝燕麦拿铁');
  assert.deepEqual(f.saved(), ['我喜欢喝燕麦拿铁']);
  assert.equal(f.marks.length, 1);
  await f.send('我也喜欢喝摩卡');
  await f.send('我爱吃火锅');
  const choices = await f.send(question);
  assert.match(choices, /摩卡/u);
  assert.match(choices, /燕麦拿铁/u);
  const switchCue = await f.send('我现在不喝燕麦拿铁了，改喝美式了。');
  assert.match(switchCue, /尝试自动记录/u);
  assert.doesNotMatch(switchCue, /喜欢喝燕麦拿铁/u);
  const result = await f.send(question);
  assert.match(result, /美式/u);
  assert.match(result, /摩卡/u);
  assert.doesNotMatch(result, /燕麦拿铁/u);
  assert.ok(!f.saved().includes('我喜欢喝燕麦拿铁'));
  assert.match(await f.send('我还喝燕麦拿铁吗？'), /不喝燕麦拿铁/u);
  await f.send('我现在只喝乌龙茶');
  const only = await f.send('喝什么好？');
  assert.match(only, /只喝乌龙茶/u);
  assert.doesNotMatch(only, /美式|摩卡/u);
  assert.match(await f.send('晚餐吃什么？'), /火锅/u);
});

test('recent reports use one slot per condition and stop suggesting resolved states', async t => {
  const f = conversation(t);
  await f.send('我最近一直加班');
  await f.send('我最近睡不好');
  await f.send('我最近天天加班');
  assert.equal(f.saved().filter(s => s.includes('加班')).length, 1);
  assert.match(await f.send('今天好累'), /加班/u);
  await f.send('这周已经不用加班了');
  assert.doesNotMatch(await f.send('今天好累'), /加班/u);
  assert.match(await f.send('最近还在加班吗？'), /不用加班/u);
  assert.match(await f.send('今天好累'), /睡不好/u);
  await f.send('我最近睡好了');
  assert.equal(await f.send('今天好累'), '');
  f.clock.now += 86_400_000;
  assert.doesNotMatch(await f.send('今天还要加班吗'), /不用加班/u);
  await f.send('我最近又开始加班了');
  assert.match(await f.send('今天好累'), /加班/u);
  assert.doesNotMatch(await f.send('今天好累'), /不用加班/u);
});

test('a change cannot remove a hand-written preference or follow tentative, quoted or incomplete wording', async t => {
  const f = conversation(t);
  await rememberFact({ action: 'add', text: '我喜欢喝拿铁', scope: 'private', workspaceDir: f.workspaceDir, now: new Date(f.clock.now) });
  await f.send('我爱吃火锅');
  const original = f.facts();
  for (const body of ['我现在不喝拿铁了，改喝美式了', '我现在可能只喝美式', '我现在只喝美式吗？',
    '我不喝拿铁了，改喝美式，别记', '我以前只喝牛奶', '我现在不喝拿铁了，改喝拿铁了', '她说我现在只喝美式',
    '我不喝美式了，改喝未知饮料', '我现在改喝美式，明天可能见面', '我现在只喝摩卡，今天喝拿铁']) {
    assert.doesNotMatch(await f.send(body), /尝试自动记录/u, body);
    assert.deepEqual(f.facts(), original, body);
  }
});

test('a successful immediate turn can link a pronoun and move just its meeting, keeping Shanghai dates', async t => {
  const f = conversation(t);
  await f.send('小林是我的同事');
  const when = await f.send('明天下午三点和她开会');
  assert.match(when, /小林/u);
  assert.ok(f.saved().includes('计划于2026-12-14下午三点和小林开会'));
  const revision = await f.send('刚才那个会改到四点了');
  assert.match(revision, /小林/u);
  assert.match(revision, /下午四点/u);
  const tomorrow = await f.send('明天和小林几点开会？');
  assert.match(tomorrow, /下午四点.*同事/su);
  assert.doesNotMatch(tomorrow, /三点/u);
  await f.send('和小林的会议改到后天上午九点了');
  assert.doesNotMatch(await f.send('明天有什么安排？'), /开会/u);
  assert.match(await f.send('后天和小林几点开会？'), /上午九点/u);
  await f.send('和小林的会议取消了');
  assert.doesNotMatch(await f.send('后天有什么安排？'), /开会/u);
  assert.match(await f.send('后天还和小林开会吗？'), /上午九点.*确认取消/u);
  await f.send('小夏是我的朋友');
  await f.send('她明天和我吃饭');
  assert.match(await f.send('明天和谁吃饭？'), /小夏.*朋友/su);
});

test('two plans, missing context and an unclear clock do not silently change plans', async t => {
  const f = conversation(t);
  await f.send('明天和小林开会');
  const first = f.saved();
  await f.send('刚才那个会改到四点了');
  assert.deepEqual(f.saved(), first);
  await f.send('后天下午三点和小林开会');
  const prior = f.saved();
  for (const text of ['和小林的会议取消了', '那场会取消了', '和小林的会议改到下周四', '明天和小林的会议改到昨天',
    '明天和小林的会改到下午四点吗', '和小林的会也许取消了', '后天下午三点和小林的会改到上午九点十分']) {
    await f.send(text);
    assert.deepEqual(f.saved(), prior, text);
  }
  await f.send('后天和小林的会改到下午五点了');
  assert.match(await f.send('后天和小林几点开会？'), /下午五点/u);
  assert.ok(f.saved().includes('计划于2026-12-14和小林开会'));
});

test('a pronoun needs one adjacent, successful statement from this session, still present in verified notes', async t => {
  const cases = ['unrelated', 'forward', 'optout', 'reset', 'expiry', 'several people', 'other session', 'error',
    'tool', 'source missing', 'forgotten', 'replay', 'revoked', 'invalid id', 'different owner file', 'reordered'];
  for (const reason of cases) {
    const f = conversation(t);
    const first = f.turn(reason === 'several people' ? '小林是我的同事，小夏是我的朋友' : '小林是我的同事');
    await first.stage();
    await first.prompt();
    if (reason === 'tool') await f.hooks.before_tool_call!({ runId: first.context.runId }, first.context);
    await first.end(reason === 'error' ? { success: false } : {});
    switch (reason) {
      case 'unrelated': await f.send('谢谢'); break;
      case 'forward': {
        const next = f.turn('小夏是我朋友');
        next.transport.forwarded = true;
        await next.stage();
        break;
      }
      case 'invalid id': await f.turn('换个话题').stage({}, { messageId: 'missing:id' }); break;
      case 'optout': await f.send('别记小夏'); break;
      case 'reset': await f.hooks.before_reset!({}, first.context); break;
      case 'expiry': f.clock.now += 300_000; break;
      case 'source missing': f.marker.read = async () => undefined; break;
      case 'forgotten': await rememberFact({ workspaceDir: f.workspaceDir, action: 'forget', scope: 'private',
        text: '小林是我的同事', now: new Date(f.clock.now + 10), markProvenance: f.marker.record }); break;
      case 'replay': await first.stage(); break;
      case 'revoked': writeFileSync(f.ownerTargetFile, '15550100999'); break;
      case 'different owner file':
        f.pluginConfig.ownerTargetFile = join(f.workspaceDir, 'other-owner.txt');
        writeFileSync(f.pluginConfig.ownerTargetFile, owner);
        break;
      case 'reordered': f.clock.now -= 3000; break;
    }
    f.clock.now += 1000;
    const next = f.turn('明天下午三点和她开会');
    const overrides = reason === 'other session' ? { sessionId: 'other' } : {};
    await next.stage();
    const cue = await next.prompt(overrides);
    assert.doesNotMatch(cue?.prependContext ?? '', /小林|小夏|尝试自动记录/u, reason);
    await next.end({}, overrides);
    assert.ok(!f.saved().some(s => s.includes('开会')), reason);
  }
});

test('a pronoun waits for the adjacent commit and cannot learn from a failed reservation', async t => {
  for (const success of [true, false]) {
    const f = conversation(t);
    const initial = f.turn('小林是我的同事');
    await initial.stage();
    await initial.prompt();
    let release!: () => void;
    const block = new Promise<void>(resolve => { release = resolve; });
    const record = f.marker.record;
    f.marker.record = async params => {
      await block;
      if (success) return record(params);
    };
    const writing = initial.end();
    f.clock.now += 1000;
    const next = f.turn('明天和她开会');
    await next.stage();
    const prompt = next.prompt();
    release();
    await writing;
    assert.equal((await prompt)?.prependContext.includes('小林') ?? false, success);
    await next.end();
    assert.equal(f.saved().some(s => s.includes('和小林开会')), success);
  }
});

test('a pending correction suppresses stale cues while unrelated turns can finish immediately', async t => {
  const f = conversation(t);
  await f.send('我爱喝拿铁');
  await f.send('小林是我的同事');
  f.clock.now += 1000;
  const edit = f.turn('我现在不喝拿铁了，改喝美式了');
  await edit.stage();
  await edit.prompt();
  let release!: () => void;
  const block = new Promise<void>(resolve => { release = resolve; });
  const record = f.marker.record;
  f.marker.record = async params => { await block; return record(params); };
  const saving = edit.end();
  f.clock.now += 1000;
  const q = f.turn('喝什么好？');
  await q.stage();
  const waiting = q.prompt();
  try {
    assert.match(await f.send('小林是谁？'), /同事/u);
  } finally { release(); }
  await saving;
  const hint = (await waiting)?.prependContext ?? '';
  assert.match(hint, /美式/u);
  assert.doesNotMatch(hint, /拿铁/u);
});

test('irrelevant small talk and generic code generation bypass the private reader but relevant requests still verify it', async t => {
  const f = conversation(t);
  await f.send('我常用 Python 写代码');
  const read = f.marker.read;
  let reads = 0;
  f.marker.read = () => { reads++; return read(); };
  for (const body of ['你好！', '收到。', '嗯嗯', '谢谢', '写个排序程序', '帮我生成一段示例代码']) {
    assert.equal(await f.send(body), '');
  }
  assert.equal(reads, 0);
  assert.match(await f.send('我常用什么语言？'), /Python/u);
  assert.match(await f.send('我用什么编程语言？'), /Python/u);
  assert.equal(reads, 2);
});

test('pronoun carry-over stops on a conflicting family role or loss of the previous receipt during a turn', async t => {
  const f = conversation(t);
  await f.send('小林是我的哥哥');
  assert.doesNotMatch(await f.send('明天和她吃饭'), /小林|尝试自动记录/u);
  const original = f.turn('小林是我的哥哥');
  await original.stage();
  await original.prompt();
  await original.end();
  const follow = f.turn('明天和他吃饭');
  await follow.stage();
  assert.match((await follow.prompt())?.prependContext ?? '', /小林/u);
  await original.stage();
  await follow.end();
  assert.deepEqual(f.saved(), ['小林是我的哥哥']);
});

test('an explicit change to former colleague keeps the person’s appointments and requires an unambiguous automatic role', async t => {
  const f = conversation(t);
  await f.send('小林是我的同事，明天和小林开会');
  await f.send('小林离职了');
  assert.match(await f.send('小林是谁'), /我的同事/u);
  await f.send('小林离职了，现在是前同事');
  assert.match(await f.send('小林是谁'), /我的前同事/u);
  assert.match(await f.send('明天跟谁开会？'), /小林.*前同事/su);
  assert.doesNotMatch(await f.send('我的同事是谁？'), /小林/u);
  assert.equal(f.saved().length, 2);
  await f.send('小林是我的妹妹');
  assert.equal(f.saved().length, 2);
  const other = conversation(t);
  await rememberFact({ scope: 'private', workspaceDir: other.workspaceDir, action: 'add',
    text: '小林是我的同事', now: new Date(other.clock.now) });
  assert.match(await other.send('小林离职了，现在是前同事'), /更正/u);
  assert.deepEqual(other.saved(), ['小林是我的同事']);
});

test('a correction cannot silently switch its target between the prompt and the write', async t => {
  const f = conversation(t);
  await f.send('明天下午三点和小林开会');
  f.clock.now += 1000;
  const edit = f.turn('和小林的会改到下午四点了');
  await edit.stage();
  assert.match((await edit.prompt())?.prependContext ?? '', /下午四点/u);
  await f.send('后天和小林开会');
  const previous = f.saved();
  await edit.end();
  assert.deepEqual(f.saved(), previous);
  assert.doesNotMatch(await f.send('明天和小林开会吗？'), /四点/u);
});

test('a new current drink alone is a change, but likes and habits are kept distinct in storage', async t => {
  const f = conversation(t);
  await f.send('我爱喝燕麦拿铁');
  await f.send('我常喝燕麦拿铁');
  assert.equal(f.saved().length, 2);
  assert.equal((await f.send(question)).split('燕麦拿铁').length, 2);
  await f.send('我现在改喝美式了');
  assert.doesNotMatch(await f.send(question), /拿铁/u);
  assert.match(await f.send(question), /美式/u);
  const before = f.saved();
  await f.send('我最近一直加班，我最近天天加班');
  assert.equal(f.saved().length, before.length + 1);
});

test('an authorized observation consolidates legacy equivalents under the automatic ceiling without evicting unique facts', async t => {
  const f = conversation(t);
  const line = (s: string, day = '2026-12-01') => '- (' + day + ' 自动) ' + s + '\r\n';
  const unique = Array.from({ length: 13 }, (_, i) => line(('旧条目' + i).padEnd(260, '甲'))).join('');
  const recognized = [line('我喜欢喝拿铁'), line('我爱喝拿铁', '2026-12-02'), line('我平时喜欢喝拿铁'),
    line('我常喝拿铁'), line('我喜欢喝冰拿铁'), line('计划于2026-12-14下午三点和小夏开会'),
    line('计划于2026-12-14 15:00和小夏开会'), line('我最近睡不好')].join('');
  const padding = line('乙'.repeat(4000 - unique.length - recognized.length - line('').length));
  assert.ok(padding.length > 20 && padding.length <= 300);
  const managed = '手写标题\r\n' + SECTION_START + '\r\n- (2026-12-01) 我平时喝咖啡\r\n- (较早，已压缩) 旧项目；旧计划\r\n';
  const contentAfter = managed + recognized + unique + padding + SECTION_END + '\r\n备注';
  writeFileSync(join(f.workspaceDir, 'MEMORY.md'), contentAfter);
  await f.marker.record({ workspaceDir: f.workspaceDir, relativePath: 'MEMORY.md', contentAfter, observedAt: f.clock.now });
  assert.equal(await f.send('收到'), '');
  assert.equal(f.marks.length, 1);
  await f.send('小林是我的同事');
  assert.equal(f.marks.length, 2);
  const after = f.marks[1]!.contentAfter;
  assert.equal(f.marks[1]!.contentBefore, contentAfter);
  assert.equal(f.marks[1]!.requirePriorRecord, true);
  assert.equal(projectMemoryPrompt(after, 'private'), projectMemoryPrompt(contentAfter, 'private'));
  assert.ok(after.includes(unique + padding));
  assert.ok(after.includes(line('我爱喝拿铁', '2026-12-02')));
  assert.ok(after.includes('我喜欢喝冰拿铁') && after.includes('我常喝拿铁') && after.includes('小林是我的同事'));
  assert.ok(after.includes('我最近睡不好'), 'expired but still searchable');
  assert.equal(f.saved().filter(v => v.includes('小夏')).length, 1);
  assert.doesNotMatch(await f.send('今天好累'), /睡不好/u);
});

test('a drink switch invalidates the old digest and a digest completion still in flight', async t => {
  for (const correction of ['我现在不喝拿铁了，改喝美式了', '我现在只喝美式']) {
    const f = conversation(t);
    await f.send('我爱喝拿铁');
    const { workspaceDir } = f;
    const options = { workspaceDir, transcript: '拿铁', now: new Date(f.clock.now), complete: async () => '- 曾说喜欢喝拿铁' };
    assert.equal(await updateDigest(options), 'updated');
    assert.match((await readDigest(workspaceDir))!, /拿铁/u);
    let resume!: (result: string) => void;
    const late = updateDigest({ ...options, complete: () => new Promise(resolve => { resume = resolve; }) });
    await f.send(correction);
    resume('- 推荐拿铁');
    assert.equal(await late, 'failed');
    assert.equal(await readDigest(workspaceDir), undefined);
    const fresh = await f.send(question);
    assert.match(fresh, /美式/u);
    assert.doesNotMatch(fresh, /拿铁/u);
  }
});

test('a parallel prompt hook cannot inject a stale digest while a correction is saving, even before the marker loads', async t => {
  for (const success of [true, false]) {
    const f = conversation(t);
    const { workspaceDir } = f;
    await f.send('我爱喝拿铁');
    const digest = '- 最近喜欢喝拿铁';
    const complete = async () => digest;
    assert.equal(await updateDigest({ workspaceDir, transcript: '拿铁', complete }), 'updated');
    const hooks: Record<string, (event: object, context: object) => { appendSystemContext: string } | undefined> = {};
    let calls = 0;
    registerDmDigest({ config: f.config, pluginConfig: f.pluginConfig,
      on(name: string, fn: typeof hooks[string]) { hooks[name] = fn; } } as unknown as OpenClawPluginApi, {
      complete: async () => { calls++; return digest; }, now: () => f.clock.now,
    });
    const ctx = { workspaceDir, sessionKey };
    const inject = () => hooks.before_prompt_build!({}, ctx)?.appendSystemContext;
    assert.ok(inject()?.includes(digest));
    f.clock.now += 1000;
    const edit = f.turn('我现在只喝美式');
    await edit.stage();
    await edit.prompt();
    assert.equal(hooks.before_prompt_build!({}, edit.context), undefined, 'the correction itself must not receive the old digest');
    const otherRun = { ...edit.context, runId: 'independent' };
    assert.ok(hooks.before_prompt_build!({}, otherRun)?.appendSystemContext.includes(digest));
    let release!: () => void;
    const pause = new Promise<void>(resolve => { release = resolve; });
    const record = f.marker.record;
    f.marker.record = async params => { await pause; if (success) return record(params); };
    const writing = edit.end();
    try {
      assert.equal(inject(), undefined);
      hooks.agent_end!({ success: true, messages: [{ role: 'user', content: '最近聊了一些咖啡品牌和口味。'.repeat(5) }] }, ctx);
      await new Promise<void>(resolve => setImmediate(resolve));
      assert.equal(calls, 0);
      assert.equal(inject(), undefined);
    } finally {
      release();
      await writing;
    }
    assert.equal(!!inject()?.includes(digest), !success);
  }
});

test('the warm index expires a temporary project at Shanghai midnight, then renews it on a fresh report', async t => {
  const f = conversation(t);
  const statement = '我最近在做 Atlas 项目';
  await f.send(statement);
  f.clock.now = Date.parse('2026-12-19T23:59:56+08:00');
  assert.match(await f.send('我最近在忙什么项目？'), /Atlas/u);
  assert.doesNotMatch(await f.send('我最近在忙什么项目？'), /Atlas/u);
  assert.match(await f.send('之前我做过哪些项目？'), /Atlas/u);
  await f.send(statement);
  assert.match(await f.send('我最近在忙什么项目？'), /Atlas/u);
  assert.deepEqual(f.facts(), [{ day: '2026-12-20', text: statement, automatic: true }]);
});

test('a clear category exclusion masks the old drink and permits a later explicit resumption', async t => {
  const f = conversation(t);
  await f.send('我经常喝燕麦拿铁');
  await f.send('我最近喜欢喝冰美式');
  await f.send('我现在不喝咖啡了，改喝乌龙茶了');
  const tea = await f.send('喝点什么好？');
  assert.match(tea, /乌龙茶/u);
  assert.doesNotMatch(tea, /拿铁|美式/u);
  assert.match(await f.send('我还喝拿铁吗？'), /不喝咖啡了/u);
  assert.doesNotMatch(await f.send('我还喝咖啡吗？'), /经常喝燕麦拿铁/u);
  const original = f.facts();
  await f.send('我现在不喝咖啡了，改喝拿铁了');
  assert.deepEqual(f.facts(), original, 'contradictory switch');
  await f.send('我现在又喝咖啡了');
  assert.doesNotMatch(await f.send('我还喝咖啡吗？'), /不喝咖啡了/u);
  assert.match(await f.send('我还喝拿铁吗？'), /燕麦拿铁/u);
  await f.send('我现在只喝美式');
  assert.match(await f.send('我现在只喝什么？'), /只喝美式/u);
});

test('a named appointment carries its verified role, while a vague cancellation cannot choose between two times', async t => {
  const f = conversation(t);
  await f.send('小林是我的同事');
  await f.send('小夏是我的妹妹');
  const cue = await f.send('明天下午三点和小林开会');
  assert.match(cue, /小林.*同事/u);
  assert.doesNotMatch(cue, /小夏|妹妹/u);
  await f.send('明天上午九点和小林开会');
  await f.send('明天中午和小夏吃饭');
  const previous = f.facts();
  assert.match(await f.send('明天和小林的会取消了'), /澄清/u);
  assert.deepEqual(f.facts(), previous);
  assert.match(await f.send('明天还有几场会？'), /上午九点.*下午三点/su);
  await f.send('明天上午和小林的会取消了');
  const remaining = await f.send('明天还有几个会？');
  assert.match(remaining, /下午三点/u);
  assert.doesNotMatch(remaining, /九点|吃饭|取消/u);
});

test('the next observation removes a legacy duplicate plan only when its exact terminal row is self-contained', async t => {
  const f = conversation(t);
  const rows = [
    '计划于2026-12-14下午三点和小林开会', '已取消2026-12-14 15:00和小林开会',
    '计划于2026-12-14晚上八点和小林开会', '计划于2026-12-14上午九点和小夏开会', '已取消2026-12-14和小夏开会',
    '计划于2026-12-12下午四点和小王见面', '已于2026-12-12下午四点和小王见面',
  ];
  const contentAfter = SECTION_START + '\n' + rows.map(s => '- (2026-12-12 自动) ' + s).join('\n') + '\n' + SECTION_END + '\n';
  writeFileSync(join(f.workspaceDir, 'MEMORY.md'), contentAfter);
  await f.marker.record({ workspaceDir: f.workspaceDir, relativePath: 'MEMORY.md', contentAfter, observedAt: f.clock.now });
  await f.send('我爱喝美式');
  assert.deepEqual(f.saved(), [...rows.filter((_, i) => i !== 0 && i !== 5), '我爱喝美式']);
  assert.match(await f.send('明天跟小夏开会吗？'), /上午九点.*取消/su);
  assert.match(await f.send('明天还有几场会？'), /晚上八点和小林/u);
  assert.match(await f.send('昨天和谁见面？'), /小王.*确认完成/u);
});
