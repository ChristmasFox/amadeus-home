import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { Value } from 'typebox/value';
import type { AnyAgentTool, OpenClawPluginApi, OpenClawPluginToolContext } from 'openclaw/plugin-sdk/core';
import { configFor } from '../src/config.js';
import { SteamApiError } from '../src/steam/client.js';
import { registerSteamTools, steamRuntime } from '../src/steam/register.js';
import { OWNED_CACHE_MS } from '../src/steam/tools.js';

const steamId = '76561190000000001';
const group = '123@g.us';
const self = { reference: 'self' };
const member = { requesterSenderId: '2', toolBindings: { identity: { mentions: [{ platformUserId: '1' }] } } };
const mention = { person: { reference: 'mention' } };
const library = (minutes: number) => ({ known: true as const, value: [{ appId: 10, name: 'Sample', totalMinutes: minutes }] });

function signal() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

function setup(t: TestContext) {
  const folder = mkdtempSync(join(tmpdir(), 'steam-register-'));
  const calendar = { timezone: 'UTC', businessDayStart: '07:00' };
  type Factory = (context: OpenClawPluginToolContext) => AnyAgentTool;
  const tools = new Map<string, Factory>();
  const api = {
    config: { plugins: { entries: { pubg: { config: calendar } } } },
    pluginConfig: { steamDatabasePath: join(folder, 'steam.db'), identityDatabasePath: ':memory:', identityPresetsFile: '', steamApiKeyFile: '' },
    registerTool(factory: Factory, options: { name: string }) { tools.set(options.name, factory); },
    logger: { warn: assert.fail },
  } as unknown as OpenClawPluginApi;
  registerSteamTools(api);
  const { store, client } = steamRuntime(configFor(api));
  t.after(() => { store.close(); rmSync(folder, { recursive: true }); });
  store.link({ senderKey: 'whatsapp:1', steamId, personaName: 'One', now: 1 });
  store.enroll(group, 'whatsapp:1');
  client.hasKey = async () => true;
  client.storeSearch = async () => assert.fail('unexpected store search');
  async function run(name: string, params = {}, context = {}) {
    const tool = tools.get(name)!({ messageChannel: 'whatsapp', requesterSenderId: '1', sessionKey: `agent:main:whatsapp:group:${group}`, ...context } as OpenClawPluginToolContext);
    const result = await tool.execute('call', params);
    const details = result.details as Record<string, unknown>;
    assert.deepEqual(result.content, [{ type: 'text', text: JSON.stringify(details) }]);
    return details;
  }
  return { run, client, store, calendar, tools, api };
}

for (const mode of ['sequential', 'overlapping']) {
  test(`registered Steam tools reuse source reads for ${mode} calls while rendering each answer`, async (t) => {
    const { run, client } = setup(t);
    const reads = { owned: 0, players: 0, friends: 0, summaries: 0, schema: 0, rarity: 0, personal: 0 };
    client.ownedGames = async () => {
      reads.owned++;
      await new Promise<void>((resolve) => setImmediate(resolve));
      return library(120);
    };
    client.currentPlayers = async () => { reads.players++; return 17; };
    client.friendList = async () => { reads.friends++; return { known: true, value: ['3'] }; };
    client.playerSummaries = async () => {
      reads.summaries++;
      return new Map([['3', { steamId: '3', name: 'Three', personaState: 1, profilePublic: true }]]);
    };
    client.achievementSchema = async () => { reads.schema++; return [{ apiName: 'A', name: 'First', hidden: false }]; };
    client.achievementPercentages = async () => { reads.rarity++; return new Map([['A', 25]]); };
    client.playerAchievements = async () => { reads.personal++; return { known: true, value: [{ apiName: 'A', achieved: true }] }; };
    const ask = async (filter: string) => {
      const owned = await run('steam_get_owned_games');
      assert.deepEqual(owned.top, [{ appId: 10, name: 'Sample', totalHours: 2 }]);
      const game = await run('steam_game_info', { game: 'Sample', info: 'players' });
      assert.deepEqual(game.currentPlayers, { known: true, value: 17 });
      const friends = await run('steam_friends_status', { filter });
      assert.equal(friends.matched, filter === 'playing' ? 0 : 1);
      if (filter === 'online') assert.match(String(friends.displayText), /Three/u);
      const result = await run('steam_get_achievements', { person: self, game: '10', mode: 'rarest' });
      assert.deepEqual(result.achievements, { known: true, value: {
        total: 1, unlocked: 1, completionPercent: 100, hiddenLocked: 0,
        rarestUnlocked: [{ apiName: 'A', name: 'First', hidden: false, unlocked: true, globalPercent: 25 }],
      } });
    };
    if (mode === 'sequential') { await ask('playing'); await ask('online'); }
    else await Promise.all([ask('playing'), ask('online')]);
    t.diagnostic(JSON.stringify(reads));
    assert.deepEqual(reads, { owned: 1, players: 1, friends: 1, summaries: 1, schema: 1, rarity: 1, personal: 2 });
  });
}

test('overlapping failures share one attempt and retry immediately, including unknown answers', async (t) => {
  const { client, run } = setup(t);
  let calls = 0;
  client.ownedGames = async () => {
    calls++;
    throw new SteamApiError('rate_limited');
  };
  const ask = () => run('steam_get_owned_games');
  const errors = await Promise.all([ask(), ask()]);
  for (const result of errors) assert.deepEqual(result, { status: 'unavailable', reason: 'rate_limited' });
  client.ownedGames = async () => ({ known: false, reason: 'profile_private' });
  assert.deepEqual((await ask()).games, { known: false, reason: 'profile_private', note: '游戏详情未公开' });
  client.ownedGames = async () => library(60);
  assert.equal((await ask()).totalHours, 1);
  assert.equal(calls, 1);
});

test('fresh caller, group, sharing, key, expiry, unlink and runtime boundaries apply to warm libraries', async (t) => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const { client, store, run } = setup(t);
  const other = setup(t);
  let hours = 0;
  client.ownedGames = async () => library(++hours * 60);
  other.client.ownedGames = async () => library(600);
  const owned = 'steam_get_owned_games';
  assert.equal((await run(owned, mention, member)).totalHours, 1);
  assert.equal((await other.run(owned)).totalHours, 10);
  assert.equal((await run(owned, {}, member)).status, 'not_linked');
  assert.deepEqual((await run(owned, { all: true }, { sessionKey: 'agent:main:whatsapp:group:456@g.us' })).ranking, []);
  store.setBroadcast(steamId, false);
  assert.deepEqual(await run(owned, mention, member), { status: 'refused', reason: 'sharing_off' });
  client.hasKey = async () => false;
  assert.equal((await run(owned)).reason, 'steam_api_key_missing');
  client.hasKey = async () => true;
  assert.equal((await run(owned)).totalHours, 2);
  assert.equal((await run(owned)).totalHours, 2);
  now += OWNED_CACHE_MS + 1;
  assert.equal((await run(owned)).totalHours, 3);
  assert.equal((await run('steam_unlink')).status, 'unlinked');
  assert.equal((await run(owned)).status, 'not_linked');
  store.link({ senderKey: 'whatsapp:2', steamId, personaName: 'Two', now });
  assert.equal((await run(owned, {}, member)).totalHours, 4);
});

test('registered playtime sees new samples and the current configured day boundary without Steam reads', async (t) => {
  let now = Date.parse('2026-01-01T00:00:00Z');
  t.mock.method(Date, 'now', () => now);
  const { client, store, calendar, run } = setup(t);
  client.hasKey = async () => false;
  now = Date.parse('2026-01-02T07:30:00Z');
  const today = () => run('steam_get_playtime', { person: self, period: 'today' });
  assert.equal((await today()).totalMinutes, 0);
  store.recordPlay(steamId, { appId: '10', name: 'Sample' }, now - 60_000);
  store.recordPlay(steamId, undefined, now);
  assert.equal((await today()).totalMinutes, 1);
  calendar.businessDayStart = '08:00';
  assert.match(String((await today()).dayBoundary), /08:00/u);
  now += 3_600_000;
  assert.equal((await today()).totalMinutes, 0);
});

test('a late result cannot populate a new account binding after unlink', async (t) => {
  const { client, run, store } = setup(t);
  const { promise: waiting, resolve: release } = signal();
  const { promise: start, resolve: started } = signal();
  client.ownedGames = async () => { started(); await waiting; return library(60); };
  const owned = 'steam_get_owned_games';
  let score = 1;
  client.userStats = async () => ({ known: true, value: { stats: [{ name: 'wins', value: score }] } });
  const pending = run('steam_get_game_stats', { game: 'Sample' });
  await start;
  await run('steam_unlink');
  store.link({ senderKey: 'whatsapp:2', steamId, personaName: 'Two', now: 2 });
  client.ownedGames = async () => library(120);
  const next = run(owned, {}, member);
  release();
  assert.equal((await pending).status, 'refused');
  score = 2;
  const latest = await run('steam_get_game_stats', { game: '10' }, member);
  assert.deepEqual(latest.stats, { known: true, total: 1, shown: 1, items: [{ name: 'wins', value: 2 }] });
  assert.equal((await next).totalHours, 2);
  assert.equal((await run(owned, {}, member)).totalHours, 2);
});

test('achievement details retry after failure while player unlocks remain live', async (t) => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const { client, run } = setup(t);
  let unlocked = false;
  client.playerAchievements = async () => ({ known: true, value: [{ apiName: 'A', achieved: unlocked }] });
  client.achievementSchema = async () => { throw new SteamApiError('network'); };
  client.achievementPercentages = async () => new Map([['A', 25]]);
  const ask = async () => (await run('steam_get_achievements', { person: self, game: '10', mode: 'rarest' })).achievements;
  assert.deepEqual(await ask(), { known: true, value: { total: 1, unlocked: 0, completionPercent: 0, hiddenLocked: 0, rarestUnlocked: [] } });
  unlocked = true;
  client.achievementSchema = async () => [{ apiName: 'A', name: 'New', hidden: true }];
  const unlockedResult = { known: true, value: {
    total: 1, unlocked: 1, completionPercent: 100, hiddenLocked: 0,
    rarestUnlocked: [{ apiName: 'A', name: 'New', hidden: true, unlocked: true, globalPercent: 25 }],
  } };
  assert.deepEqual(await ask(), unlockedResult);
  now += 24 * 3_600_000 + 1;
  client.achievementSchema = async () => { throw new SteamApiError('network'); };
  assert.deepEqual(await ask(), unlockedResult);
  client.achievementSchema = async () => [{ apiName: 'A', name: 'Updated', hidden: true }];
  assert.match(JSON.stringify(await ask()), /Updated/u);
});

test('a cold achievement lookup can load both public sources while the schema is pending', async (t) => {
  const { client, run } = setup(t);
  const completed: string[] = [];
  client.playerAchievements = async () => ({ known: true, value: [{ apiName: 'A', achieved: true }] });
  client.achievementSchema = async () => {
    await new Promise<void>((resolve) => setImmediate(resolve));
    completed.push('schema');
    return [{ apiName: 'A', name: 'First', hidden: false }];
  };
  client.achievementPercentages = async () => { completed.push('rarity'); return new Map([['A', 25]]); };
  const answer = await run('steam_get_achievements', { person: self, game: '10', mode: 'rarest' });
  assert.match(JSON.stringify(answer.achievements), /First/u);
  assert.deepEqual(completed, ['rarity', 'schema']);
});

test('unavailable game counts retry and a stream of unique games evicts old reads', async (t) => {
  const { client, run } = setup(t);
  const ask = async (game: string) => (await run('steam_game_info', { game, info: 'players' })).currentPlayers;
  client.currentPlayers = async () => undefined;
  assert.deepEqual(await ask('1'), { known: false, reason: 'not_available' });
  let count = 0;
  client.currentPlayers = async () => count++;
  assert.deepEqual(await ask('1'), { known: true, value: 0 });
  assert.deepEqual(await ask('1'), { known: true, value: 0 });
  for (let game = 2; game <= 129; game++) await ask(String(game));
  assert.deepEqual(await ask('1'), { known: true, value: 129 });
});

test('warm tools still read live profiles and lifetime hours', async (t) => {
  const { client, run } = setup(t);
  let minutes = 60;
  client.ownedGames = async () => library(minutes);
  client.playerSummaries = async () => new Map([[steamId, { steamId, name: 'One', personaState: 1, profilePublic: true, gameName: String(minutes) }]]);
  assert.equal((await run('steam_get_owned_games')).totalHours, 1);
  for (minutes of [120, 180]) {
    assert.equal((await run('steam_get_playtime', { person: self })).totalHours, minutes / 60);
    assert.deepEqual((await run('steam_get_profile', { person: self })).state, { known: true, personaState: 1, game: String(minutes) });
  }
});

test('group Steam schemas keep identity, playtime and friend filters distinct', (t) => {
  const { tools } = setup(t);
  const accepts = (name: string, input: unknown) => Value.Check(tools.get(name)!({ sessionKey: `agent:main:whatsapp:group:${group}` }).parameters, input);
  for (const name of ['steam_get_profile', 'steam_friends_status', 'steam_get_playtime']) {
    for (const person of [self, { reference: 'reply_sender' }, { reference: 'mention', mentionIndex: 64 }, { reference: 'alias', alias: '小王' }]) {
      assert.equal(accepts(name, { person }), true);
    }
    for (const person of [{ reference: 'alias' }, { ...self, alias: '小王' }, { reference: 'reply_sender', mentionIndex: 1 },
      { reference: 'mention', mentionIndex: 65 }, { reference: 'nickname' }]) {
      assert.equal(accepts(name, { person }), false);
    }
  }
  assert.equal(accepts('steam_get_profile', {}), false);
  assert.equal(accepts('steam_get_playtime', { people: [self, mention.person], period: 'this_week' }), true);
  assert.equal(accepts('steam_get_playtime', { person: self, period: 'online' }), false);
  assert.equal(accepts('steam_friends_status', { filter: 'playing' }), true);
  assert.equal(accepts('steam_friends_status', { filter: 'today' }), false);
});

test('only main WhatsApp groups get direct Steam profile, friends and game info tools alongside playtime', (t) => {
  const { tools } = setup(t);
  const direct = (context: OpenClawPluginToolContext) => [...tools.values()]
    .map((factory) => factory(context)).filter((tool) => tool.catalogMode === 'direct-only').map((tool) => tool.name).sort();
  const sessionKey = `agent:main:whatsapp:group:${group}`;
  const common = ['steam_friends_status', 'steam_game_info', 'steam_get_playtime', 'steam_get_profile'];
  assert.deepEqual(direct({ sessionKey, messageChannel: 'whatsapp' }), common);
  assert.deepEqual(direct({ sessionKey: 'agent:main:whatsapp:group:123-456@g.us' }), common);
  assert.deepEqual(direct({ sessionKey: 'agent:main:whatsapp:group:123-456@g.us:thread:whatsapp-account-secondary' }), common);
  assert.deepEqual(direct({ sessionKey: `${sessionKey}:thread:whatsapp-account-secondary` }), common);
  for (const context of [
    {}, { sessionKey: 'agent:main:whatsapp:direct:1' }, { sessionKey: 'agent:main:telegram:group:123' },
    { sessionKey: `agent:other:whatsapp:group:${group}` }, { sessionKey: `${sessionKey}:subagent:1` },
    { sessionKey, messageChannel: 'telegram' }, { sessionKey, agentId: 'other' },
    { sessionKey: 'agent:main:whatsapp:group:123--456@g.us' }, { sessionKey: 'agent:main:whatsapp:group:123-456-789@g.us' },
  ]) assert.deepEqual(direct(context), ['steam_get_playtime'], JSON.stringify(context));
});

test('count-only friend queries reuse the same visible friends without returning names, cards or IDs', async t => {
  const { run, client, store } = setup(t);
  let reads = 0;
  client.friendList = async () => { reads++; return { known: true, value: ['2', '3', '4', '5'] }; };
  client.playerSummaries = async ids => ids.includes(steamId)
    ? new Map([[steamId, { steamId, name: 'One', personaState: 1, profilePublic: true }]])
    : new Map([
    ['2', { steamId: '2', name: 'Two', personaState: 1, profilePublic: true }],
    ['3', { steamId: '3', name: 'Three', personaState: 1, profilePublic: true, gameId: '730' }],
    ['4', { steamId: '4', name: 'Hidden', personaState: 1, profilePublic: false }],
    ['5', { steamId: '5', name: 'Offline', personaState: 0, profilePublic: true }],
  ]);
  const query = (filter: string) => run('steam_friends_status', { filter, countOnly: true, limit: 1 });
  const counts = { status: 'ok', truncated: false, accountsChecked: 1, accountsWithPrivateFriendList: 0 };
  assert.deepEqual(await query('online'), { ...counts, matched: 2 });
  assert.deepEqual(await query('playing'), { ...counts, matched: 1 });
  const byName = (name: string) => run('steam_friends_status', { name, filter: 'online', countOnly: true });
  assert.deepEqual(await byName(''), { ...counts, matched: 2 });
  assert.deepEqual(await byName('Absent'), { ...counts, matched: 0 });
  assert.deepEqual(await byName('Offline'), { ...counts, matched: 0 });
  for (const ignored of ['x', 'One']) assert.equal((await byName(ignored)).status, 'invalid_request');
  const regular = await run('steam_friends_status', { filter: 'online' });
  assert.match(String(regular.displayText), /Three/u);
  assert.equal(reads, 1);
  store.setBroadcast(steamId, false);
  assert.equal((await run('steam_friends_status', { ...mention, countOnly: true }, member)).status, 'refused');
});

test('direct Steam tools respect sharing and distinguish private profiles from offline users', async (t) => {
  const { run, client, store } = setup(t);
  client.playerSummaries = async () => new Map([[steamId, { steamId, name: 'One', personaState: 0, profilePublic: false }]]);
  client.friendList = async () => ({ known: false, reason: 'profile_private' });
  assert.deepEqual((await run('steam_get_profile', mention, member)).state, { known: false, reason: 'profile_private' });
  assert.deepEqual((await run('steam_friends_status', mention, member)).friends, {
    known: false, reason: 'profile_private', note: '好友列表未公开',
  });
  store.setBroadcast(steamId, false);
  for (const name of ['steam_get_profile', 'steam_friends_status']) {
    assert.deepEqual(await run(name, mention, member), { status: 'refused', reason: 'sharing_off' });
  }
});

test('Steam tool guidance distinguishes members, friends and tracked business days', (t) => {
  const { tools } = setup(t);
  const guidance = (name: string) => {
    const { description, parameters } = tools.get(name)!({ sessionKey: `agent:main:whatsapp:group:${group}` });
    return description + JSON.stringify(parameters);
  };
  const profile = guidance('steam_get_profile');
  assert.match(profile, /本人/u);
  assert.match(profile, /known:false/u);
  const friends = guidance('steam_friends_status');
  assert.match(friends, /filter=all/u);
  assert.match(friends, /逐字母/u);
  assert.match(friends, /禁止爬/u);
  assert.match(friends, /displayText/u);
  const playtime = guidance('steam_get_playtime');
  assert.match(playtime, /period=today/u);
  assert.match(playtime, /period=last_week/u);
  assert.match(playtime, /跨账号/u);
  assert.match(playtime, /displayText/u);
});

const privateProfile = { known: false, reason: 'profile_private' } as const;
const privateGames = { ...privateProfile, note: '游戏详情未公开' };
const dm = { sessionKey: 'agent:main:whatsapp:direct:1' };

test('library reads stay within the same chat, WhatsApp account and requester', async (t) => {
  const { run, client } = setup(t);
  let calls = 0;
  client.ownedGames = async () => library(++calls * 60);
  const owned = 'steam_get_owned_games';
  assert.equal((await run(owned, {}, dm)).totalHours, 1);
  assert.equal((await run(owned)).totalHours, 2);
  assert.equal((await run(owned, {}, { sessionKey: 'agent:main:whatsapp:group:456@g.us' })).totalHours, 3);
  assert.equal((await run(owned, {}, { agentAccountId: 'a' })).totalHours, 4);
  assert.equal((await run(owned, {}, { agentAccountId: 'b' })).totalHours, 5);
  assert.equal((await run(owned, mention, { ...member, agentAccountId: 'b' })).totalHours, 6);
});

test('a private lifetime read retires warm libraries for the same requester and the group ranking', async (t) => {
  const { run, client } = setup(t);
  client.ownedGames = async () => library(120);
  assert.equal((await run('steam_get_owned_games', mention, member)).totalHours, 2);
  client.ownedGames = async () => privateProfile;
  assert.deepEqual((await run('steam_get_playtime', { person: self }, dm)).games, privateProfile);
  assert.deepEqual((await run('steam_get_owned_games', mention, member)).games, privateGames);
  assert.deepEqual((await run('steam_get_owned_games', { all: true }, member)).ranking, []);
});

for (const evict of [false, true]) test(`a late library read cannot undo a newer private lifetime result (evicted=${evict})`, async (t) => {
  const { run, client } = setup(t);
  const { promise: waiting, resolve: release } = signal();
  const { promise: start, resolve: started } = signal();
  client.ownedGames = async () => { started(); await waiting; return library(60); };
  const pending = run('steam_get_owned_games');
  await start;
  if (evict) {
    client.currentPlayers = async () => 1;
    for (let id = 1; id <= 128; id++) await run('steam_game_info', { game: String(id), info: 'players' });
  }
  client.ownedGames = async () => privateProfile;
  assert.deepEqual((await run('steam_get_playtime', { person: self })).games, privateProfile);
  release();
  assert.equal((await pending).top, undefined);
  assert.deepEqual((await run('steam_get_owned_games')).games, privateGames);
});

test('a live private friend list supersedes an overlapping account set', async (t) => {
  const { run, client, store } = setup(t);
  const status = 'steam_friends_status';
  client.friendList = async () => ({ known: true, value: ['3'] });
  client.playerSummaries = async () => new Map([['3', { steamId: '3', name: 'Three', personaState: 1, profilePublic: true }]]);
  assert.equal((await run(status, mention, member)).friendCount, 1);
  const second = '76561190000000002';
  store.link({ senderKey: 'whatsapp:1', steamId: second, personaName: 'Two', now: 2 });
  client.friendList = async () => privateProfile;
  const hidden = { ...privateProfile, note: '好友列表未公开' };
  assert.deepEqual((await run(status, {}, dm)).friends, hidden);
  store.setBroadcast(second, false);
  assert.deepEqual((await run(status, mention, member)).friends, hidden);
});

test('a second runtime can replace a binding in the same database without inheriting reads', async (t) => {
  const { run, client, api } = setup(t);
  const other = steamRuntime({ ...configFor(api), steamApiBaseUrl: 'https://other.invalid' });
  t.after(() => other.store.close());
  const owned = 'steam_get_owned_games';
  client.ownedGames = async () => library(120);
  assert.equal((await run(owned)).totalHours, 2);
  other.store.unlink('whatsapp:1', steamId);
  other.store.link({ senderKey: 'whatsapp:1', steamId, personaName: 'One', now: 2 });
  client.ownedGames = async () => privateProfile;
  assert.deepEqual((await run(owned)).games, privateGames);
  client.ownedGames = async () => library(60);
  assert.equal((await run(owned, mention, member)).totalHours, 1);
  other.store.unlink('whatsapp:1', steamId);
  other.store.link({ senderKey: 'whatsapp:2', steamId, personaName: 'Two', now: 2 });
  client.ownedGames = async () => privateProfile;
  assert.equal((await run(owned)).status, 'not_linked');
  assert.deepEqual((await run(owned, {}, member)).games, privateGames);
});

test('sharing revoked during a lookup blocks the result before delivery', async (t) => {
  const { run, client, store } = setup(t);
  client.friendList = async () => ({ known: true, value: ['3'] });
  client.playerSummaries = async () => {
    store.setBroadcast(steamId, false);
    return new Map([['3', { steamId: '3', name: 'Three', personaState: 1, profilePublic: true }]]);
  };
  assert.equal((await run('steam_friends_status', mention, member)).status, 'refused');
  store.setBroadcast(steamId, true);
  client.ownedGames = async () => { store.leaveGroup(group, 'whatsapp:1'); return library(60); };
  assert.equal((await run('steam_get_owned_games', { all: true }, member)).status, 'refused');
});

test('a public lifetime refresh discards old cache entries without denying an authorized concurrent lookup', async (t) => {
  const { run, client } = setup(t);
  client.ownedGames = async () => library(60);
  const [libraryResult, lifetime] = await Promise.all([
    run('steam_get_owned_games'),
    run('steam_get_playtime', { person: self }),
  ]);
  assert.equal(libraryResult.totalHours, 1);
  assert.equal(lifetime.totalHours, 1);
  client.ownedGames = async () => library(120);
  assert.equal((await run('steam_get_playtime', { person: self })).totalHours, 2);
  assert.equal((await run('steam_get_owned_games')).totalHours, 2);
});

test('private achievements omit the selected game and revoke other readers of the same library', async (t) => {
  const { run, client } = setup(t);
  const paused = signal();
  const started = signal();
  let reads = 0;
  client.ownedGames = async () => {
    reads++;
    return library(60);
  };
  client.playerAchievements = async () => { started.resolve(); await paused.promise; return privateProfile; };
  client.achievementSchema = async () => [];
  client.achievementPercentages = async () => new Map();
  const lookup = run('steam_get_achievements', { ...mention, game: 'Sample' }, member);
  await started.promise;
  assert.equal((await run('steam_get_owned_games', mention, member)).totalHours, 1);
  paused.resolve();
  assert.deepEqual(await lookup, { status: 'ok', achievements: privateProfile });
  client.ownedGames = async () => privateProfile;
  assert.deepEqual((await run('steam_get_owned_games', mention, member)).games, privateGames);
  assert.equal(reads, 1);
  client.playerSummaries = async () => new Map([[steamId, {
    steamId, name: 'One', personaState: 1, profilePublic: true, gameId: '10', gameName: 'Sample',
  }]]);
  assert.deepEqual(await run('steam_get_achievements', mention, member), { status: 'ok', achievements: privateProfile });
});

for (const [tool, params, wholeProfile] of [
  ['steam_get_recent_games', { person: self }, false],
  ['steam_get_game_stats', { person: self, game: '10' }, false],
  ['steam_get_achievements', { person: self, game: '10' }, false],
  ['steam_get_profile', { person: self }, true],
  ['steam_get_account_info', { include: ['level'] }, true],
  ['steam_get_account_info', { include: ['badges'] }, true],
] as const) {
  test(`private ${tool} ${JSON.stringify(params)} retires only affected Steam reads across chats`, async (t) => {
    const { run, client } = setup(t);
    const friends = () => run('steam_friends_status', { ...mention, filter: 'all' }, member);
    const ranking = () => run('steam_get_owned_games', { all: true }, member);
    client.ownedGames = async () => library(120);
    client.friendList = async () => ({ known: true, value: ['3'] });
    client.playerSummaries = async () => new Map([['3', { steamId: '3', name: 'Three', personaState: 1, profilePublic: true }]]);
    assert.equal((await friends()).matched, 1);
    assert.match(JSON.stringify(await ranking()), /Sample/u);
    client.ownedGames = client.friendList = async () => privateProfile;
    client.playerSummaries = async () => new Map([[steamId, { steamId, name: 'One', personaState: 0, profilePublic: false }]]);
    client.recentGames = client.userStats = client.playerAchievements = client.steamLevel = client.badges = async () => privateProfile;
    client.achievementSchema = async () => [];
    client.achievementPercentages = async () => new Map();
    const answer = await run(tool, params, dm);
    assert.match(JSON.stringify(answer), /profile_private/u);
    assert.deepEqual((await ranking()).ranking, []);
    if (wholeProfile) {
      assert.deepEqual((await friends()).friends, { ...privateProfile, note: '好友列表未公开' });
    } else assert.equal((await friends()).matched, 1);
  });
}

test('a newer private result blocks live group hours but an unavailable result does not', async (t) => {
  const { run, client } = setup(t);
  for (const reason of ['not_available', 'profile_private'] as const) {
    const { promise: waiting, resolve: release } = signal();
    const { promise: start, resolve: started } = signal();
    client.ownedGames = async () => { started(); await waiting; return library(60); };
    const pending = run('steam_get_playtime', mention, member);
    await start;
    client.ownedGames = async () => ({ known: false, reason });
    assert.deepEqual((await run('steam_get_playtime', { person: self }, dm)).games, { known: false, reason });
    release();
    if (reason === 'profile_private') assert.deepEqual(await pending, { status: 'refused', reason: 'access_changed' });
    else assert.equal((await pending).totalHours, 1);
  }
});

test('parallel group rankings omit the same private member without denying the public results', async (t) => {
  const { run, client, store } = setup(t);
  store.link({ senderKey: 'whatsapp:2', steamId: '76561190000000002', personaName: 'Two', now: 2 });
  store.enroll(group, 'whatsapp:2');
  client.ownedGames = async (id) => id === steamId ? privateProfile : library(120);
  const ranks = await Promise.all(['2', '9'].map((requesterSenderId) => run('steam_get_owned_games', { all: true }, { requesterSenderId })));
  for (const rank of ranks) {
    assert.equal(rank.status, 'ok');
    assert.deepEqual(rank.gameDetailsNotPublic, ['One']);
    assert.deepEqual(rank.ranking, [{ name: 'Two', gameCount: 1, totalHours: 2, accountCount: 1, topGame: 'Sample' }]);
  }
});

test('parallel mixed friend lists ignore only the hidden account, and still revoke a visible account', async (t) => {
  const { run, client, store } = setup(t);
  store.link({ senderKey: 'whatsapp:1', steamId: '76561190000000002', personaName: 'Two', now: 2 });
  const friends = (requesterSenderId: string) => run('steam_friends_status', { ...mention, filter: 'all' }, { ...member, requesterSenderId });
  client.friendList = async (id) => id === steamId ? privateProfile : { known: true, value: ['3'] };
  client.playerSummaries = async () => new Map([['3', { steamId: '3', name: 'Three', personaState: 1, profilePublic: true }]]);
  for (const result of await Promise.all([friends('2'), friends('9')])) {
    assert.equal(result.accountsWithPrivateFriendList, 1);
    assert.equal(result.matched, 1);
  }
  client.friendList = async () => privateProfile;
  assert.deepEqual((await run('steam_friends_status', {}, dm)).friends, { ...privateProfile, note: '好友列表未公开' });
  assert.deepEqual((await friends('2')).friends, { ...privateProfile, note: '好友列表未公开' });
});

test('an unavailable game query leaves a warm public library untouched', async (t) => {
  const { run, client } = setup(t);
  const ranking = () => run('steam_get_owned_games', { all: true }, member);
  client.ownedGames = async () => library(120);
  const warm = await ranking();
  client.ownedGames = async () => ({ known: false, reason: 'not_available' });
  assert.deepEqual((await run('steam_get_playtime', { person: self }, dm)).games, { known: false, reason: 'not_available' });
  assert.deepEqual(await ranking(), warm);
});

test('a hidden friend profile retires their visible status without revoking the other library', async (t) => {
  const { run, client, store } = setup(t);
  const second = '76561190000000002';
  store.link({ senderKey: 'whatsapp:2', steamId: second, personaName: 'Two', now: 2 });
  const friends = () => run('steam_friends_status', { filter: 'all' });
  client.ownedGames = async () => library(60);
  client.friendList = async () => ({ known: true, value: [second] });
  let profilePublic = true;
  client.playerSummaries = async () => new Map([[second, { steamId: second, name: 'Two', personaState: 1, profilePublic }]]);
  assert.equal((await friends()).matched, 1);
  assert.equal((await run('steam_get_owned_games')).totalHours, 1);
  profilePublic = false;
  assert.deepEqual((await run('steam_get_profile', { person: self }, member)).state, privateProfile);
  assert.deepEqual((await friends()).friends, []);
  client.ownedGames = async () => assert.fail('unrelated account was evicted');
  assert.equal((await run('steam_get_owned_games')).totalHours, 1);
});

for (const duringRead of [false, true]) {
  test(`game privacy retires a friend's ${duringRead ? 'pending' : 'cached'} game without hiding their public presence`, async (t) => {
    const { run, client, store } = setup(t);
    const second = '76561190000000002';
    store.link({ senderKey: 'whatsapp:2', steamId: second, personaName: 'Two', now: 2 });
    const friendDM = { requesterSenderId: '2', sessionKey: 'agent:main:whatsapp:direct:2' };
    const friends = (filter: string) => run('steam_friends_status', { ...mention, filter }, { ...member, requesterSenderId: '9' });
    const started = signal();
    const pause = signal();
    let playing = true;
    client.friendList = async () => ({ known: true, value: [second] });
    client.playerSummaries = async () => {
      const game = playing ? { gameId: '10', gameName: 'Sample' } : {};
      started.resolve();
      if (duringRead) await pause.promise;
      return new Map([[second, { steamId: second, name: 'Two', personaState: 1, profilePublic: true, ...game }]]);
    };
    const first = friends('playing');
    await started.promise;
    if (!duringRead) assert.equal((await first).matched, 1);
    playing = false;
    client.recentGames = async () => privateProfile;
    assert.deepEqual((await run('steam_get_recent_games', { person: self }, friendDM)).recent, privateProfile);
    pause.resolve();
    if (duringRead) assert.deepEqual(await first, { status: 'refused', reason: 'access_changed' });
    assert.equal((await friends('playing')).matched, 0);
    client.playerSummaries = async () => assert.fail('a public online state should still be reusable');
    await run('steam_get_recent_games', { person: self }, friendDM);
    assert.equal((await friends('online')).matched, 1);
  });
}

test('strict playtime calls can select lifetime without fabricating a date or extra people', async (t) => {
  const { tools, run, client } = setup(t);
  const tool = tools.get('steam_get_playtime')!({ sessionKey: `agent:main:whatsapp:group:${group}` });
  const params = { person: self, people: [], game: 'CS2', period: 'lifetime', date: '', start: '', end: '' };
  assert.equal(Value.Check(tool.parameters, params), true);
  assert.equal(Value.Check(tool.parameters, { ...params, game: '', period: 'today' }), true);
  assert.equal(Value.Check(tool.parameters, { ...params, date: 'not-a-date' }), false);
  assert.match(tool.description, /period=lifetime/u);
  client.ownedGames = async () => ({ known: true, value: [
    { appId: 99, name: 'CS2 Guide', totalMinutes: 20 },
    { appId: 730, name: 'Counter-Strike 2', totalMinutes: 150 },
  ] });
  for (const game of ['CS2', 'cs2', '730', 'counter-strike']) {
    const answer = await run('steam_get_playtime', { ...params, game });
    assert.deepEqual(answer.game, [{ appId: 730, name: 'CS2', totalHours: 2.5 }]);
  }
});

test('playtime preserves date precedence and rejects invalid input before any lifetime read', async (t) => {
  const { run, client } = setup(t);
  client.ownedGames = async () => assert.fail('unexpected lifetime lookup');
  const ask = (params: object) => run('steam_get_playtime', params);
  const single = { person: self, people: [], game: '', period: 'lifetime', start: '', end: '', date: '' };
  assert.equal((await ask({ ...single, period: 'today' })).period, 'today');
  assert.equal((await ask({ ...single, period: 'date' })).status, 'invalid_date');
  const range = { start: '2026-11-09', end: '2026-11-10' };
  for (const dates of [range, { date: range.start }, { date: '2026-02-30' }, { start: range.start }]) {
    const conflict = await ask({ ...single, ...dates });
    assert.equal(conflict.status, 'invalid_request');
    assert.match(String(conflict.note), /date.*start.*end.*空串/u);
  }
  assert.equal((await ask({ ...single, period: 'today', ...range })).period, 'range');
  assert.equal((await ask({ person: self, date: '2026-11-09' })).period, 'date');
  assert.equal((await ask({ person: self, date: '' })).status, 'invalid_date');
  assert.equal((await ask({ person: self, start: '', end: '' })).status, 'invalid_range');
  assert.equal((await ask({ ...single, people: [self, mention.person] })).status, 'invalid_request');
  assert.equal((await ask({ ...single, people: [mention.person, mention.person] })).status, 'invalid_request');
  assert.equal((await ask({ period: 'lifetime', people: [] })).status, 'invalid_request');
});

test('a single playtime target cannot contradict the requested person for any period', async t => {
  const { run } = setup(t);
  for (const people of [[mention.person], [mention.person, mention.person]]) {
    for (const fields of [{ period: 'today' }, { start: '2026-11-09', end: '2026-11-10' }, { period: 'lifetime' }]) {
      const result = await run('steam_get_playtime', { person: self, people, ...fields });
      assert.equal(result.status, 'invalid_request');
    }
  }
});
