import assert from 'node:assert/strict';
import test from 'node:test';
import { SteamApiError, SteamClient } from '../src/steam/client.js';

const KEY = 'TEST-KEY-PLACEHOLDER';
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const player = (id: string, extra: Record<string, unknown> = {}) => ({ steamid: id, personaname: `p${id.slice(-2)}`, communityvisibilitystate: 3, personastate: 1, ...extra });

function client(handler: (url: URL, call: number) => Response | Promise<Response>, extra: Record<string, unknown> = {}) {
  const urls: URL[] = [];
  const instance = new SteamClient({
    apiKey: KEY, baseUrl: 'https://steam.example', minIntervalMs: 0, sleep: async () => {},
    fetchImpl: (async (input: URL) => { urls.push(input); return handler(input, urls.length); }) as never,
    ...extra,
  });
  return { instance, urls };
}

test('summaries are batched by 100 and carry the key only in the query', async () => {
  const ids = Array.from({ length: 101 }, (_, index) => `7656119${String(index).padStart(10, '0')}`);
  const { instance, urls } = client((url) => json({ response: { players: url.searchParams.get('steamids')!.split(',').map((id) => player(id)) } }));
  const result = await instance.playerSummaries(ids);
  assert.equal(result.size, 101);
  assert.equal(urls.length, 2);
  assert.equal(urls[0]!.searchParams.get('steamids')!.split(',').length, 100);
  assert.equal(urls[0]!.searchParams.get('key'), KEY);
});

test('server errors are retried, then reported without leaking the key', async () => {
  const flaky = client((_url, call) => (call < 3 ? json({}, 502) : json({ response: { players: [player('76561190000000001')] } })));
  assert.equal((await flaky.instance.playerSummaries(['76561190000000001'])).size, 1);
  assert.equal(flaky.urls.length, 3);
  const limited = client(() => json({}, 429));
  await assert.rejects(limited.instance.playerSummaries(['76561190000000001']), (error: unknown) => {
    assert.ok(error instanceof SteamApiError);
    assert.equal(error.code, 'rate_limited');
    assert.ok(!String(error.message).includes(KEY));
    return true;
  });
  assert.equal(limited.urls.length, 3);
  await assert.rejects(client(() => json({}, 403)).instance.ownedGames('1'), { code: 'forbidden' });
});

test('network failures surface as a bounded error code', async () => {
  const failing = new SteamClient({ apiKey: KEY, minIntervalMs: 0, sleep: async () => {}, fetchImpl: (async () => { throw new TypeError(`fetch failed ${KEY}`); }) as never });
  await assert.rejects(failing.playerSummaries(['1']), (error: unknown) => error instanceof SteamApiError && error.code === 'network' && !error.message.includes(KEY));
});

test('a missing key file is reported, not guessed', async () => {
  const none = new SteamClient({ keyFile: '/nonexistent/steam-key' });
  assert.equal(await none.hasKey(), false);
  await assert.rejects(none.resolveVanity('x'), { code: 'key_missing' });
});

test('private profiles come back as unknown, never as zero', async () => {
  const { instance } = client((url) => {
    if (url.pathname.includes('GetOwnedGames')) return json({ response: {} });
    if (url.pathname.includes('GetRecentlyPlayedGames')) return json({ response: {} });
    return json({ response: { players: [] } });
  });
  assert.deepEqual(await instance.ownedGames('1'), { known: false, reason: 'profile_private' });
  assert.deepEqual(await instance.recentGames('1'), { known: false, reason: 'profile_private' });
  const none = client(() => json({ response: { total_count: 0 } }));
  assert.deepEqual(await none.instance.recentGames('1'), { known: true, value: [] });
});

test('games and vanity resolution parse the documented shapes', async () => {
  const { instance } = client((url) => {
    if (url.pathname.includes('ResolveVanityURL')) return json({ response: url.searchParams.get('vanityurl') === 'known' ? { success: 1, steamid: '76561190000000001' } : { success: 42 } });
    return json({ response: { game_count: 1, games: [{ appid: 10, name: 'Placeholder Game', playtime_forever: 125, playtime_2weeks: 30 }] } });
  });
  assert.equal(await instance.resolveVanity('known'), '76561190000000001');
  assert.equal(await instance.resolveVanity('nope'), undefined);
  assert.deepEqual(await instance.ownedGames('1'), { known: true, value: [{ appId: 10, name: 'Placeholder Game', totalMinutes: 125, recentMinutes: 30 }] });
});

test('friend list: ids when public, unknown for a private list (401), other failures still raise', async () => {
  const open = client(() => json({ friendslist: { friends: [{ steamid: '76561190000000009', relationship: 'friend' }] } }));
  assert.deepEqual(await open.instance.friendList('1'), { known: true, value: ['76561190000000009'] });
  assert.equal(open.urls[0]!.searchParams.get('relationship'), 'friend');
  assert.deepEqual(await client(() => json({}, 401)).instance.friendList('1'), { known: false, reason: 'profile_private' });
  assert.deepEqual(await client(() => json({})).instance.friendList('1'), { known: false, reason: 'profile_private' });
  await assert.rejects(client(() => json({}, 403)).instance.friendList('1'), { code: 'forbidden' });
});

test('public games share a Chinese store lookup across presence and recent games', async () => {
  const { instance, urls } = client((url) => {
    if (url.pathname.includes('GetItems')) return json({ response: { store_items: [
      { appid: 1091500, name: '赛博朋克 2077' }, { appid: 367520, name: 'Hollow Knight' },
    ] } });
    if (url.pathname.includes('GetRecentlyPlayedGames')) return json({ response: { games: [{ appid: 1091500, name: 'Cyberpunk 2077' }] } });
    return json({ response: { players: [
      player('1', { gameid: '1091500', gameextrainfo: 'Cyberpunk 2077' }),
      player('2', { gameid: '1091500' }),
      player('3', { gameid: '367520', gameextrainfo: '空洞骑士' }),
      player('4', { gameid: '431960', gameextrainfo: 'Wallpaper Engine' }),
      player('5', { gameid: '42', communityvisibilitystate: 1 }),
      player('6', { gameid: '99999999999999999' }),
    ] } });
  });
  const players = await instance.playerSummaries(['1', '2', '3', '4', '5', '6']);
  assert.equal(players.get('1')?.gameName, '赛博朋克 2077');
  assert.equal(players.get('2')?.gameName, '赛博朋克 2077');
  assert.equal(players.get('3')?.gameName, '空洞骑士');
  assert.equal(players.get('4')?.gameName, 'Wallpaper Engine');
  const recent = await instance.recentGames('1');
  assert.equal(recent.known && recent.value[0]?.name, '赛博朋克 2077');
  assert.equal(urls.length, 3);
  const input = JSON.parse(urls[1]!.searchParams.get('input_json')!);
  assert.equal(input.context.language, 'schinese');
  assert.deepEqual(input.ids, [{ appid: 1091500 }, { appid: 367520 }]);
});

test('store outages keep presence available and back off before retrying', async () => {
  let now = 0;
  let calls = 0;
  const { instance } = client((url) => {
    if (url.pathname.includes('GetItems')) return ++calls === 1 ? json({}, 503) : json({ response: { store_items: [{ appid: 42, name: '游戏名' }] } });
    return json({ response: { players: [player('1', { gameid: '42', gameextrainfo: 'Original' })] } });
  }, { now: () => now });
  const read = async () => (await instance.playerSummaries(['1'])).get('1')?.gameName;
  assert.equal(await read(), 'Original');
  assert.equal(await read(), 'Original');
  assert.equal(calls, 1);
  now += 300_001;
  assert.equal(await read(), '游戏名');
});
