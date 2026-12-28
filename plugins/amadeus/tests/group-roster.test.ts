import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { OpenClawPluginApi } from 'openclaw/plugin-sdk/core';
import { IdentityStore } from '@agent/identity';
import { identityAddAlias } from '../src/identity.js';
import { configFor } from '../src/config.js';
import { GROUP_VOICE_ANCHOR, groupIdFromSessionKey, registerGroupRoster, renderGroupRoster, renderLabAiRoster } from '../src/group-roster.js';
import { discoverLabPersonas, parseWhatsAppCredsIdentity } from '../src/lab-personas.js';

const GROUP = 'EXAMPLE_ADDRESS@g.us';
const SESSION = `agent:main:whatsapp:group:${GROUP}:thread:whatsapp-account-example`;

test('only a WhatsApp group session has a group id', () => {
  assert.equal(groupIdFromSessionKey(SESSION), GROUP);
  assert.equal(groupIdFromSessionKey(`agent:main:whatsapp:group:${GROUP}`), GROUP);
  assert.equal(groupIdFromSessionKey('agent:main:whatsapp:direct:EXAMPLE_ADDRESS'), undefined);
  assert.equal(groupIdFromSessionKey(undefined), undefined);
});

test('the roster maps push and self names to the agreed name and PUBG account', () => {
  assert.equal(renderGroupRoster([]), undefined);
  const text = renderGroupRoster([{
    personId: 'example-person', displayName: 'Example Person', aliases: ['Example Push Name', 'Example Self Name', 'Example Avoided Name'],
    scope: 'group', scopeId: GROUP, addressAs: 'Example Call Name', avoid: ['Example Avoided Name'], note: 'Example note',
    externalAccounts: [{ provider: 'pubg', externalId: 'EXAMPLE_PUBG' }, { provider: 'steam', externalId: 'EXAMPLE_STEAM' }],
  }])!;
  assert.match(text, /WhatsApp 推送名 \/ 自称「Example Push Name \/ Example Self Name \/ Example Person」 = 称呼「Example Call Name」 = PUBG 账号「EXAMPLE_PUBG」/u);
  assert.match(text, /不要叫：Example Avoided Name/u);
  assert.doesNotMatch(text.slice(0, text.indexOf('；不要叫：')), /Example Avoided Name/u);
  assert.doesNotMatch(text, /steam/u);
  const rejected = renderGroupRoster([{
    personId: 'example-person-two', displayName: 'Example Person Two', aliases: ['Example Push Name Two'],
    scope: 'group', scopeId: GROUP, addressAs: 'Example Call Name Two', avoid: ['Example Person Two', 'Example Avoided Name Two'],
    externalAccounts: [{ provider: 'pubg', externalId: 'EXAMPLE_PUBG_TWO' }],
  }])!;
  assert.match(rejected, /不要叫：Example Person Two、Example Avoided Name Two/u);
  assert.doesNotMatch(rejected.slice(0, rejected.indexOf('；不要叫：')), /Example Person Two|Example Avoided Name Two/u);
});

test('every turn of that group gets its roster, even after a reset; other conversations get nothing', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'roster-'));
  const presets = join(directory, 'presets.json');
  await writeFile(presets, JSON.stringify({ persons: [
    { personId: 'example-person', displayName: 'Example Person', aliases: ['Example Push Name', 'Example Self Name'], externalAccounts: [{ provider: 'pubg', externalId: 'EXAMPLE_PUBG' }], addressing: [{ scope: 'group', scopeId: GROUP, addressAs: 'Example Call Name' }] },
  ] }));
  const hooks: Array<(event: unknown, context: unknown) => unknown> = [];
  registerGroupRoster({
    pluginConfig: { identityDatabasePath: join(directory, 'identity.sqlite'), identityPresetsFile: presets },
    logger: { info() {}, warn() {} },
    on: (name: string, handler: (event: unknown, context: unknown) => unknown) => { if (name === 'before_prompt_build') hooks.push(handler); },
  } as unknown as OpenClawPluginApi);
  try {
    const turn = (sessionKey: string) => hooks[0]!({}, { sessionKey }) as { appendSystemContext?: string } | undefined;
    assert.match(turn(SESSION)?.appendSystemContext ?? '', /WhatsApp 推送名 \/ 自称「Example Person \/ Example Push Name \/ Example Self Name」 = 称呼「Example Call Name」 = PUBG 账号「EXAMPLE_PUBG」/u);
    assert.match(turn(SESSION)?.appendSystemContext ?? '', /本轮回答身份问题前，必须调用 identity_resolve/u);
    const context = turn(SESSION)?.appendSystemContext ?? '';
    assert.match(context, /可见且口径一致的工具结果解释或计算/u);
    assert.match(context, /问现状先刷新或确认比赛未变/u);
    assert.match(context, /指定原批次就固定场次/u);
    assert.ok((turn(SESSION)?.appendSystemContext ?? '').endsWith(GROUP_VOICE_ANCHOR));
    // A reset only changes the session id; the key, and so the roster, stays.
    assert.match(turn(SESSION)?.appendSystemContext ?? '', /Example Push Name/u);
    assert.match(turn('agent:main:whatsapp:group:EXAMPLE_OTHER_ADDRESS@g.us')?.appendSystemContext ?? '', /identity_resolve/u);
    const okabeTurn = turn(SESSION.replace('agent:main:', 'agent:okabe:'))?.appendSystemContext ?? '';
    assert.match(okabeTurn, /## 本群名册/u, 'Okabe shares the public group addressing roster');
    assert.doesNotMatch(okabeTurn, /identity_resolve|GROUP_VOICE_ANCHOR|群聊里的 Kurisu 语气/u, 'Okabe does not inherit Kurisu voice anchor or PUBG/identity tool rules');
    assert.equal(turn(SESSION.replace('agent:main:', 'agent:other:')), undefined, 'unknown agents do not inherit the group roster');
    const direct = turn('agent:main:whatsapp:direct:EXAMPLE_ADDRESS');
    assert.equal(direct, undefined, 'private conversations do not receive the group rule');
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('the local group voice anchor quotes no literal gesture, sign-off or catchphrase', () => {
  for (const phrase of ['双手抱胸', '斜眼', '（双手', 'D-Mail', '辉光管', '理智值', '世界线']) {
    assert.ok(!GROUP_VOICE_ANCHOR.includes(phrase), phrase);
  }
  assert.ok(!/……笨蛋冈部/u.test(GROUP_VOICE_ANCHOR), 'no sign-off example');
  assert.match(GROUP_VOICE_ANCHOR, /最近几条里用过的开头、动作、比喻和收尾方式，这一条就换个说法/u);
  assert.match(GROUP_VOICE_ANCHOR, /replyGuide/u);
  assert.match(GROUP_VOICE_ANCHOR, /工具给出的现成内容.*按工具返回的原样交付/u);
  assert.match(GROUP_VOICE_ANCHOR, /不套模板」只约束你自己说话时的措辞和句式/u);
});

test('a queued group roster is read-only, single-use and revalidated against the active turn and both SQLite writers', async t => {
  const { registerDeliveryBoundary, DELIVERY_BOUNDARY_GLOBAL } = await import('../src/delivery-boundary.js');
  const registry = globalThis as Record<string, unknown>;
  const previous = registry[DELIVERY_BOUNDARY_GLOBAL];
  const dir = await mkdtemp(join(tmpdir(), 'queued-roster-'));
  t.after(async () => {
    registry[DELIVERY_BOUNDARY_GLOBAL] = previous;
    await rm(dir, { recursive: true, force: true });
  });
  const group = '101@g.us';
  const route = { accountId: 'secondary', agentId: 'main', sessionKey: 'agent:main:whatsapp:group:' + group + ':thread:whatsapp-account-secondary' };
  const db = join(dir, 'identity.sqlite');
  const presets = join(dir, 'people.json');
  const target = join(dir, 'target');
  const seed = (addressAs: string) => writeFile(presets, JSON.stringify({ persons: [{
    personId: 'alice', displayName: 'Alice', addressing: [{ scope: 'group', scopeId: group, addressAs }],
  }] }));
  await seed('first');
  await writeFile(target, group);
  const logs: string[] = [];
  const hooks = new Map<string, (event: unknown, ctx: unknown) => { appendSystemContext?: string } | undefined>();
  const pluginConfig = { identityDatabasePath: db, identityPresetsFile: presets, labChatterGroupTargetFile: target };
  const api = {
    config: {}, pluginConfig, logger: { info: (line: string) => logs.push(line), warn() {} },
    on: (name: string, handler: (event: unknown, ctx: unknown) => undefined) => hooks.set(name, handler),
  } as unknown as OpenClawPluginApi;
  const boundary = registerDeliveryBoundary(api);
  registerGroupRoster(api);
  const list = IdentityStore.prototype.listAddressing;
  const reads = t.mock.method(IdentityStore.prototype, 'listAddressing');
  const ctx = { ...route, amadeusMessageId: 'm2', channel: 'whatsapp', trigger: 'user' };
  const turn = (extra = {}) => hooks.get('before_prompt_build')!({}, { ...ctx, ...extra })?.appendSystemContext ?? '';
  const prepare = () => boundary.prepareGroupRoster(route, group);
  const staged = () => {
    const slot = prepare();
    assert.ok(slot);
    slot.bind('m2');
    return slot;
  };
  assert.equal(prepare(), undefined);
  assert.equal(existsSync(db), false);
  const original = turn();
  assert.match(original, /first/u);
  const slot = staged();
  assert.equal(reads.mock.callCount(), 2);
  assert.equal(turn(), original);
  assert.equal(reads.mock.callCount(), 2, 'the prepared roster replaces the per-person queries');
  assert.equal(turn(), original);
  assert.equal(reads.mock.callCount(), 3, 'a retry reads fresh data');
  slot.close();
  assert.ok(logs.some(line => line.includes('roster') && line.includes('hit')));
  assert.doesNotMatch(logs.join('\n'), /Alice|101@g\.us|secondary|m2|first/u);
  assert.equal(boundary.prepareGroupRoster({ ...route, accountId: 'okabe' }, group), undefined);
  assert.equal(boundary.prepareGroupRoster(route, '202@g.us'), undefined);
  for (const other of [
    { accountId: 'okabe' }, { agentId: 'mayuri' }, { amadeusMessageId: 'm1' },
    { sessionKey: route.sessionKey.replace('101@', '202@') }, { sessionKey: route.sessionKey + ':thread:other' },
    { channel: 'telegram' }, { messageProvider: 'telegram' }, { trigger: 'heartbeat' },
    { inputProvenance: { kind: 'inter_session' } },
  ]) {
    const current = staged();
    const count = reads.mock.callCount();
    const result = turn(other);
    if ('sessionKey' in other && other.sessionKey?.includes('202@')) assert.doesNotMatch(result, /Alice/u);
    assert.equal(reads.mock.callCount(), count + 1);
    current.close();
  }
  const stale = async (invalidate: () => unknown, expected: RegExp) => {
    const current = staged();
    const count = reads.mock.callCount();
    await invalidate();
    assert.match(turn(), expected);
    assert.equal(reads.mock.callCount(), count + 1);
    current.close();
  };
  await stale(() => hooks.get('before_reset')!({}, route), /first/u);
  let now = performance.now();
  const clock = t.mock.method(performance, 'now', () => now);
  await stale(() => { now += 60_000; }, /first/u);
  clock.mock.restore();
  const noLogger = staged();
  const fail = t.mock.method(api.logger, 'info', () => { throw Error('logger unavailable'); });
  assert.equal(turn(), original);
  fail.mock.restore();
  noLogger.close();
  await stale(() => writeFile(target, '202@g.us'), /first/u);
  await writeFile(target, group);
  await stale(() => identityAddAlias(configFor(api), {
    personId: 'alice', alias: 'updatedAlias', source: 'confirmed', scope: 'global',
  }, { senderIsOwner: true }), /updatedAlias/u);
  const changeFromOutside = () => {
    const other = new DatabaseSync(db);
    try { other.exec("UPDATE addressing SET address_as = address_as || ' external'"); } finally { other.close(); }
  };
  await stale(changeFromOutside, /external/u);
  reads.mock.mockImplementationOnce(function (this: IdentityStore, scope, id) {
    const rows = list.call(this, scope, id);
    changeFromOutside();
    return rows;
  });
  assert.equal(prepare(), undefined, 'a writer during the roster read invalidates the whole snapshot');
  await stale(() => seed('new preset'), /new preset/u);
  const pending = staged();
  const otherHooks = new Map(hooks);
  registerGroupRoster({
    ...api, pluginConfig: { identityDatabasePath: join(dir, 'other.sqlite'), labChatterGroupTargetFile: target },
    on: (name: string, handler: (event: unknown, ctx: unknown) => undefined) => otherHooks.set(name, handler),
  } as unknown as OpenClawPluginApi);
  const other = otherHooks.get('before_prompt_build')!({}, ctx)?.appendSystemContext;
  assert.ok(other);
  assert.doesNotMatch(other, /Alice|new preset/u, 'an independent plugin registration uses its own database');
  pending.close();
  const old = staged();
  old.close();
  const count = reads.mock.callCount();
  assert.match(turn(), /new preset/u);
  assert.equal(reads.mock.callCount(), count + 1);
  assert.ok(logs.some(line => line.includes('roster') && line.includes('stale')));
});

test('the anchor describes natural speech: nicknames over fixed catchphrases, no counting or position rules', () => {
  assert.match(GROUP_VOICE_ANCHOR, /通常直接用昵称/u);
  assert.match(GROUP_VOICE_ANCHOR, /固定叫法和口头禅不是默认套路/u);
  assert.ok(!GROUP_VOICE_ANCHOR.includes('笨蛋冈部'), 'the retired nickname is not named at all');
  assert.match(GROUP_VOICE_ANCHOR, /被叫「助手」「AI助手」时先不高兴地顶回去/u);
  for (const mechanical of ['最多出现一次', '最多一次', '开头和结尾', '每条回复都用', '不要每条']) assert.ok(!GROUP_VOICE_ANCHOR.includes(mechanical), mechanical);
  assert.ok(!/……笨蛋冈部/u.test(GROUP_VOICE_ANCHOR), 'no sign-off example');
});

test('Lab AI roster maps @LID and phone E.164 for Kurisu, Okabe, and Mayuri with self-marker per agent', async () => {
  assert.deepEqual(
    parseWhatsAppCredsIdentity(JSON.stringify({ me: { id: '8610000000001:4@s.whatsapp.net', lid: '100000000000001:4@lid', name: 'Kurisu' } })),
    { e164: '+8610000000001', lid: '100000000000001', pushName: 'Kurisu' },
  );
  assert.equal(parseWhatsAppCredsIdentity('not-json'), undefined);

  const apiConfig = {
    channels: { whatsapp: { defaultAccount: 'secondary', accounts: { secondary: { enabled: true }, okabe: { enabled: true }, mayuri: { enabled: true } } } },
    bindings: [
      { agentId: 'okabe', match: { channel: 'whatsapp', accountId: 'okabe' } },
      { agentId: 'mayuri', match: { channel: 'whatsapp', accountId: 'mayuri' } },
    ],
  };
  const fakeIds: Record<string, { lid: string; e164: string }> = {
    secondary: { lid: '100000000000001', e164: '+8610000000001' },
    okabe: { lid: '100000000000002', e164: '+15550000002' },
    mayuri: { lid: '100000000000003', e164: '+8610000000003' },
  };
  const personas = discoverLabPersonas(apiConfig);
  assert.equal(renderLabAiRoster(personas, 'main', () => undefined), undefined);

  const directory = await mkdtemp(join(tmpdir(), 'roster-ai-'));
  const presets = join(directory, 'presets.json');
  await writeFile(presets, JSON.stringify({ persons: [] }));
  const hooks: Array<(event: unknown, context: unknown) => unknown> = [];
  registerGroupRoster({
    config: apiConfig,
    pluginConfig: { identityDatabasePath: join(directory, 'identity.sqlite'), identityPresetsFile: presets },
    logger: { info() {}, warn() {} },
    on: (name: string, handler: (event: unknown, context: unknown) => unknown) => { if (name === 'before_prompt_build') hooks.push(handler); },
  } as unknown as OpenClawPluginApi, (accountId) => fakeIds[accountId]);

  try {
    const turn = (sessionKey: string) => hooks[0]!({}, { sessionKey }) as { appendSystemContext?: string } | undefined;
    const kurisuCtx = turn(SESSION)?.appendSystemContext ?? '';
    assert.match(kurisuCtx, /## 本群 LAB AI 成员与 @LID 对照（含你自己）/u);
    assert.match(kurisuCtx, /\*\*你自己\*\*：Kurisu（牧濑红莉栖）｜WhatsApp `@100000000000001`，手机号 `\+8610000000001`/u);
    assert.match(kurisuCtx, /Okabe（冈部伦太郎 \/ 凤凰院凶真）｜WhatsApp `@100000000000002`，手机号 `\+15550000002`｜群里叫对方用 `@Okabe`/u);
    assert.match(kurisuCtx, /Mayuri（椎名真由理 \/ まゆしぃ）｜WhatsApp `@100000000000003`，手机号 `\+8610000000003`｜群里叫对方用 `@Mayuri`/u);
    assert.ok(kurisuCtx.endsWith(GROUP_VOICE_ANCHOR));

    const okabeCtx = turn(SESSION.replace('agent:main:', 'agent:okabe:'))?.appendSystemContext ?? '';
    assert.match(okabeCtx, /\*\*你自己\*\*：Okabe（冈部伦太郎 \/ 凤凰院凶真）｜WhatsApp `@100000000000002`/u);
    assert.match(okabeCtx, /Kurisu（牧濑红莉栖）｜WhatsApp `@100000000000001`，手机号 `\+8610000000001`｜群里叫对方用 `@Kurisu`/u);
    assert.doesNotMatch(okabeCtx, /identity_resolve|群聊里的 Kurisu 语气/u);

    const mayuriCtx = turn(SESSION.replace('agent:main:', 'agent:mayuri:'))?.appendSystemContext ?? '';
    assert.match(mayuriCtx, /\*\*你自己\*\*：Mayuri（椎名真由理 \/ まゆしぃ）｜WhatsApp `@100000000000003`/u);
    assert.match(mayuriCtx, /Okabe（冈部伦太郎 \/ 凤凰院凶真）｜WhatsApp `@100000000000002`/u);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('PUBG commentary sees only the requested accounts and accepted names from the current group', async t => {
  const { registerDeliveryBoundary, DELIVERY_BOUNDARY_GLOBAL } = await import('../src/delivery-boundary.js');
  const registry = globalThis as Record<string, unknown>;
  const previous = registry[DELIVERY_BOUNDARY_GLOBAL];
  const dir = await mkdtemp(join(tmpdir(), 'chat-addresses-'));
  t.after(async () => {
    registry[DELIVERY_BOUNDARY_GLOBAL] = previous;
    await rm(dir, { recursive: true, force: true });
  });
  const first = '123-456@g.us';
  const second = '456-789@g.us';
  const presets = join(dir, 'presets.json');
  await writeFile(presets, JSON.stringify({ persons: [
    {
      personId: 'p1', displayName: 'Push name', aliases: ['Other alias'],
      externalAccounts: [{ provider: 'pubg', externalId: 'Game_Name' }, { provider: 'steam', externalId: 'Steam_Name' }],
      addressing: [
        { scope: 'group', scopeId: first, addressAs: '阿蓝', note: 'Only for the prompt' },
        { scope: 'group', scopeId: second, addressAs: 'Blue' },
      ],
    },
    {
      personId: 'p2', displayName: 'Another person', externalAccounts: [{ provider: 'pubg', externalId: 'Other' }],
      addressing: [{ scope: 'group', scopeId: first, addressAs: 'Declined', avoid: ['declined'] }],
    },
    {
      personId: 'p3', displayName: 'Inactive', externalAccounts: [{ provider: 'pubg', externalId: 'Idle' }],
      addressing: [{ scope: 'group', scopeId: first, addressAs: '小雨' }],
    },
  ] }));
  const api = {
    config: {}, pluginConfig: { identityDatabasePath: join(dir, 'identity.sqlite'), identityPresetsFile: presets },
    logger: { info() {}, warn() {} }, on() {},
  } as unknown as OpenClawPluginApi;
  const { pubgGroupNames } = registerDeliveryBoundary(api);
  const accounts = ['game_name', 'steam_name', 'Other'];
  assert.deepEqual(pubgGroupNames(first, accounts), [{ scopeId: first, account: 'Game_Name', addressAs: '阿蓝' }]);
  assert.deepEqual(pubgGroupNames(second, accounts), [{ scopeId: second, account: 'Game_Name', addressAs: 'Blue' }]);
  assert.deepEqual(pubgGroupNames('999@g.us', accounts), []);
  assert.deepEqual(pubgGroupNames('whatsapp:direct:1', accounts), []);
  assert.deepEqual(pubgGroupNames(first, []), []);
});
