import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { IdentityStore, TEST_GROUP_IDS } from '@agent/identity';
import type { OpenClawPluginApi } from 'openclaw/plugin-sdk/core';
import { registerCollector } from '../src/capabilities/collector/register.js';

type Factory = (ctx: object) => { execute(id: string, raw: object): Promise<{ details: unknown }> } | null;
const group = '123456@g.us';
const sender = '123456789@lid';
const token = 'b'.repeat(64);
const request = { code: 'K7M9-X3P2' };

function fixture(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), 'collector-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const identityDatabasePath = join(directory, 'identity.sqlite');
  const presetsFile = join(directory, 'persons.json');
  writeFileSync(presetsFile, JSON.stringify({ persons: [
    { personId: 'alice', displayName: 'Alice' }, { personId: 'bob', displayName: 'Bob' },
  ] }));
  const db = new IdentityStore(identityDatabasePath, { presetsFile });
  for (const [personId, platformUserId] of [['alice', sender], ['bob', '+12025550124']] as const) {
    db.bindChannel({ personId, identity: { channel: 'whatsapp', accountId: 'secondary', platformUserId, conversationId: group } });
  }
  db.close();
  const tools = new Map<string, Factory>();
  const hooks: Record<string, (event: object, ctx: object) => void> = {};
  const api = {
    pluginConfig: { identityDatabasePath, ownerWhatsappAccountId: 'secondary' },
    on(name: string, hook: (event: object, ctx: object) => void) { hooks[name] = hook; },
    registerTool(factory: Factory, options: { name: string }) { tools.set(options.name, factory); },
  } as unknown as OpenClawPluginApi;
  const state = {
    decision: { action: 'claim' } as unknown, token, enabled: true,
    response: () => Response.json({ state: 'claimed', challenge: '012345', private: true }),
  };
  const calls: unknown[] = [];
  const messages: object[] = [];
  registerCollector(api, id => state.enabled && (id === group || TEST_GROUP_IDS.has(id)),
    async (_, message) => { messages.push(message); return state.decision; }, async () => state.token);
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    assert.equal(init.redirect, 'error');
    assert.equal(init.method, 'POST');
    assert.equal(new Headers(init.headers).get('Authorization'), 'Bearer ' + token);
    calls.push([url, JSON.parse(init.body as string)]);
    return state.response();
  });
  function turn(body: string, options: {
    groupId?: string; senderId?: string; dispatch?: object; transport?: object; prompt?: object; messageId?: string;
  } = {}) {
    const groupId = options.groupId ?? group;
    const messageId = options.messageId ?? randomUUID();
    const runId = randomUUID();
    const senderId = options.senderId ?? sender;
    const sessionKey = 'agent:main:whatsapp:group:' + groupId + ':thread:whatsapp-account-secondary';
    const base = { sessionKey, senderId, messageId, accountId: 'secondary' };
    const transport = { senderJid: senderId, groupJid: groupId, selfMention: true, fromMe: false, forwarded: false,
      plainText: true, batched: false, ...options.transport };
    hooks.before_dispatch!({ ...base, channel: 'whatsapp', isGroup: true, timestamp: Date.now(),
      amadeusHabitatNative: { body, unchanged: true, transport }, ...options.dispatch }, { ...base, channelId: 'whatsapp' });
    hooks.before_prompt_build!({}, { ...base, runId, amadeusMessageId: messageId, channel: 'whatsapp', agentId: 'main',
      trigger: 'user', ...options.prompt });
    return { agentId: 'main', sessionKey, nativeChannelId: groupId, requesterSenderId: senderId, messageChannel: 'whatsapp',
      agentAccountId: 'secondary', amadeusHabitatMessageId: messageId, amadeusHabitatRunId: runId };
  }
  const tool = (action: string, ctx: object) => tools.get('amadeus_collector_' + action)!(ctx);
  return { state, turn, tool, calls, messages, hooks };
}

test('claim uses the single code in this native request and the sender’s verified identity once', async t => {
  const { state, turn, tool, calls, messages } = fixture(t);
  for (const [before, code, after] of [['帮我绑定 ', request.code, ''], ['把我这台 ', 'k7m9-x3p2', ' 连起来吧']] as const) {
    state.decision = { action: 'claim', before, code, after };
    const body = before + code + after;
    const ctx = turn(body);
    const claim = tool('claim', ctx)!;
    assert.deepEqual((await claim.execute('target', { ...request, personId: 'bob' })).details, { status: 'forbidden' });
    assert.deepEqual((await claim.execute('claim', request)).details, { state: 'claimed', challenge: '012345' });
    assert.deepEqual(messages.at(-1), { message: body });
    assert.deepEqual(calls.at(-1), ['http://collector:19284/internal/claim', { personId: 'alice', ...request }]);
    assert.deepEqual((await claim.execute('replay', request)).details, { status: 'forbidden' });
    assert.equal(tool('claim', turn(body, { messageId: ctx.amadeusHabitatMessageId })), null);
  }
  for (const [before, after] of [['绑定 ', ' 和 AAAA-9999'], ['AAAA-9999 ', ''], ['绑定 K', ''], ['', '-X']] as const) {
    state.decision = { action: 'claim', before, ...request, after };
    assert.deepEqual((await tool('claim', turn(before + request.code + after))!.execute('claim', request)).details,
      { status: 'not_authorized' });
  }
  state.decision = { action: 'claim', before: '绑定 ', ...request, after: '' };
  for (const body of ['绑定我的电脑', '绑定 AAAA-9999', '绑定 K7M9-X3P2 和 AAAA-9999', '绑定 KK7M9-X3P2']) {
    assert.deepEqual((await tool('claim', turn(body))!.execute('claim', request)).details, { status: 'invalid_code' });
  }
  for (const decision of [{}, undefined, { action: 'revoke' }, { action: 'claim', personId: 'bob' }]) {
    state.decision = decision;
    assert.deepEqual((await tool('claim', turn('如果我绑定 K7M9-X3P2 呢'))!.execute('claim', request)).details, { status: 'not_authorized' });
  }
  assert.equal(calls.length, 2);
});

test('rejects quotes, non-native mentions, wrong routes, old messages, forwards and mixed identities', async t => {
  const { turn, tool, calls, state, hooks } = fixture(t);
  const body = '解绑我的采集器';
  state.decision = { action: 'revoke' };
  for (const options of [
    { groupId: [...TEST_GROUP_IDS][0]! }, { groupId: '5555@g.us' }, { dispatch: { replyToId: 'quoted' } },
    { dispatch: { timestamp: Date.now() - 125000 } }, { dispatch: { isGroup: false } },
    { transport: { selfMention: false } }, { transport: { forwarded: true } }, { transport: { batched: true } },
    { transport: { fromMe: true } }, { transport: { senderJid: '11111111@lid' } },
    { prompt: { inputProvenance: { kind: 'internal_system' } } },
  ]) assert.equal(tool('revoke', turn(body, options)), null);
  const ctx = turn(body);
  for (const extra of [
    { requesterSenderId: '+12025550124' }, { agentId: 'mayuri' }, { agentAccountId: 'other' },
    { deliveryContext: { to: '999999@g.us' } }, { messageChannel: 'telegram' }, { sessionKey: 'agent:main:whatsapp:secondary:direct:+12025550124' },
  ]) assert.equal(tool('revoke', { ...ctx, ...extra }), null);
  for (const options of [{ senderId: '55555555@lid' }, { transport: { senderE164: '+12025550124' } }]) {
    assert.deepEqual((await tool('revoke', turn(body, options))!.execute('id', {})).details, { status: 'identity_unverified' });
  }
  const held = tool('revoke', ctx)!;
  hooks.agent_end!({ runId: ctx.amadeusHabitatRunId }, { sessionKey: ctx.sessionKey });
  assert.deepEqual((await held.execute('id', {})).details, { status: 'forbidden' });
  const pending = tool('revoke', turn(body))!;
  state.enabled = false;
  assert.deepEqual((await pending.execute('id', {})).details, { status: 'forbidden' });
  assert.equal(calls.length, 0);
});

test('query labels stale samples, fails closed on bad responses and revoke cannot target another member', async t => {
  const { state, turn, tool, calls } = fixture(t);
  const query = async () => (await tool('query', turn('我的电脑帧率怎么样'))!.execute('query', {})).details;
  state.decision = { action: 'query' };
  const sample = { state: 'bound', metrics: { present_fps: 144, game_id: 1 }, gameTitle: 'PUBG', ageSeconds: 45 };
  state.response = () => Response.json({ ...sample, private: 'redacted' });
  assert.deepEqual(await query(), { ...sample, stale: true });
  assert.deepEqual(calls.at(-1), ['http://collector:19284/internal/query', { personId: 'alice' }]);
  state.response = () => Response.json({ state: 'bound' });
  assert.deepEqual(await query(), { state: 'bound', sample: 'missing' });
  state.response = () => Response.json({ ...sample, metrics: { text: 'secret' } });
  assert.deepEqual(await query(), { status: 'unavailable' });
  state.response = () => new Response('secret', { status: 503 });
  assert.deepEqual(await query(), { status: 'unavailable' });
  state.decision = { action: 'revoke' };
  state.response = () => Response.json({ state: 'unbound' });
  const revoke = tool('revoke', turn('解除我的设备绑定'))!;
  assert.deepEqual((await revoke.execute('bad', { alias: 'Bob' })).details, { status: 'forbidden' });
  assert.deepEqual((await revoke.execute('id', {})).details, { state: 'unbound' });
  assert.deepEqual(calls.at(-1), ['http://collector:19284/internal/revoke', { personId: 'alice' }]);
  state.token = '';
  assert.deepEqual(await query(), { status: 'unavailable' });
  assert.equal(calls.length, 5);
});
