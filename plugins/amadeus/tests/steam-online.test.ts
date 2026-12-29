import assert from 'node:assert/strict';
import test from 'node:test';
import type { PlayerSummary } from '../src/steam/client.js';
import { PresencePoller, type AnnouncementPerson } from '../src/steam/poller.js';
import { SteamStore } from '../src/steam/store.js';
import { renderSteamNotifications } from '../src/steam/notify.js';

const MIN = 60_000;
const ID = 'steam:placeholder-a';
const GROUP = 'group:placeholder';

type Seen = { state: 0 | 1; game?: { id: string; name: string } };

function env() {
  const store = new SteamStore(':memory:');
  store.link({ senderKey: 'whatsapp:p1', steamId: ID, personaName: 'nick', personId: 'p1', now: 0 });
  store.enroll(GROUP, 'whatsapp:p1');
  let now = Date.parse('2026-11-09T12:00:00Z');
  let seen: Seen = { state: 0 };
  const sent: string[] = [];
  const announcements: AnnouncementPerson[] = [];
  const poller = new PresencePoller({
    store,
    client: { playerSummaries: async (ids) => new Map(ids.map((id): [string, PlayerSummary] => [id, { steamId: id, name: 'nick', profilePublic: true, personaState: seen.state, ...(seen.game ? { gameId: seen.game.id, gameName: seen.game.name } : {}) }])) },
    compose: (facts) => {
      announcements.push(...facts.people);
      return renderSteamNotifications(facts, new Date(now));
    },
    send: async (_group, text) => { sent.push(text); },
    displayName: () => '成员甲',
    now: () => now,
  });
  const run = async (minutes: number, next: Seen) => {
    seen = next;
    for (let i = 0; i < minutes; i += 1) {
      await poller.tick();
      now += MIN;
    }
    assert.equal(sent.length, announcements.length);
  };
  return { announcements, run };
}

test('offline -> online stays silent', async () => {
  const { announcements, run } = env();
  await run(1, { state: 0 });
  await run(5, { state: 1 });
  assert.deepEqual(announcements, []);
});

test('offline -> game announces the game start', async () => {
  const { announcements, run } = env();
  await run(1, { state: 0 });
  await run(6, { state: 1, game: { id: '10', name: 'Game A' } });
  assert.deepEqual(announcements.map(({ name, kind, game }) => ({ name, kind, game })), [
    { name: '成员甲', kind: 'started_playing', game: 'Game A' },
  ]);
});

test('coming online and then starting a game announces the start', async () => {
  const { announcements, run } = env();
  await run(1, { state: 0 });
  await run(1, { state: 1 });
  await run(6, { state: 1, game: { id: '10', name: 'Game A' } });
  assert.deepEqual(announcements.map(({ name, kind, game }) => ({ name, kind, game })), [
    { name: '成员甲', kind: 'started_playing', game: 'Game A' },
  ]);
});

test('switching from a launcher during the window announces the switch', async () => {
  const { announcements, run } = env();
  await run(1, { state: 0 });
  await run(1, { state: 1, game: { id: '1', name: 'Launcher' } });
  await run(6, { state: 1, game: { id: '2', name: 'Game B' } });
  assert.deepEqual(announcements.map(({ kind }) => kind), ['switched_game']);
  assert.equal(announcements[0]?.game, 'Game B');
  assert.equal(announcements[0]?.previous?.gameName, 'Launcher');
});

test('a switch after the arrival was announced names both games, even for a short session', async () => {
  const { announcements, run } = env();
  await run(1, { state: 0 });
  await run(6, { state: 1, game: { id: '10', name: 'Game A' } });
  await run(1, { state: 1, game: { id: '20', name: 'Game B' } });
  await run(6, { state: 1, game: { id: '20', name: 'Game B' } });
  assert.deepEqual(announcements.map(({ kind }) => kind), ['started_playing', 'switched_game']);
  assert.equal(announcements[1]?.game, 'Game B');
  assert.equal(announcements[1]?.previous?.gameName, 'Game A');
});

test('known games use short appid labels and unknown Steam titles are shortened', async () => {
  const { gameLabel } = await import('../src/steam/game-aliases.js');
  assert.equal(gameLabel('578080', 'PUBG: BATTLEGROUNDS'), 'PUBG');
  assert.equal(gameLabel('271590', 'Grand Theft Auto V'), 'GTA5');
  assert.equal(gameLabel('730', 'Counter-Strike 2'), 'CS2');
  assert.equal(gameLabel('1551360', 'Forza Horizon 5'), '地平线5');
  assert.equal(gameLabel('1293830', 'Forza Horizon 4'), '地平线4');
  assert.equal(gameLabel('2483190', 'Forza Horizon 6'), '地平线6');
  assert.equal(gameLabel('761600', 'Onimusha: Warlords'), '鬼武者1');
  assert.equal(gameLabel('3046600', "Onimusha 2: Samurai's Destiny"), '鬼武者2');
  assert.equal(gameLabel('2638890', 'Onimusha: Way of the Sword'), '鬼武者·刀剑');
  assert.equal(gameLabel('431960', 'Wallpaper Engine'), 'Wallpaper');
  assert.equal(gameLabel('999999', 'Some Game'), 'Some Game');
  assert.equal(gameLabel('999999', '游戏：续作'), '游戏：续作');
  assert.equal(gameLabel(undefined, 'Some Game'), 'Some Game');
  assert.equal(gameLabel('578080', '绝地求生 PUBG'), 'PUBG', 'appid mapping wins over the incoming name');
  assert.equal(gameLabel('999999', 'Some Long Game: Deluxe Edition'), 'Some Long…');
  assert.equal(gameLabel('578080', undefined), undefined);
  const { announcements, run } = env();
  await run(1, { state: 0 });
  await run(6, { state: 1, game: { id: '578080', name: 'PUBG: BATTLEGROUNDS' } });
  await run(1, { state: 1, game: { id: '271590', name: 'Grand Theft Auto V' } });
  await run(6, { state: 1, game: { id: '271590', name: 'Grand Theft Auto V' } });
  assert.deepEqual(announcements.map(({ kind, game }) => [kind, game]), [
    ['started_playing', 'PUBG'],
    ['switched_game', 'GTA5'],
  ]);
  assert.equal(announcements[1]?.previous?.gameName, 'PUBG');
});

test('guidance: a plain 玩了多久 is today; lifetime only when asked (stated in the tool description and the SKILL, not in code)', async () => {
  const { readFileSync } = await import('node:fs');
  const register = readFileSync(new URL('../src/steam/register.ts', import.meta.url), 'utf8');
  const skill = readFileSync(new URL('../skills/steam/SKILL.md', import.meta.url), 'utf8');
  assert.match(register, /没有说生涯、总共.*用 period=today，不要用不带 period 的总时长顶替/u);
  assert.match(skill, /plain "X 玩了多久[^]*means \*\*today\*\*[^]*do not substitute the lifetime totals/u);
});

test('who is playing and play time come back as finished Amadeus cards with the SteamID64, ready to deliver unchanged', async () => {
  const { renderPlaytimeCard, renderPlayingCard, CARD_REPLY_GUIDE } = await import('../src/steam/cards.js');
  const at = new Date('2026-11-09T12:00:00Z');
  const play = renderPlaytimeCard({ name: '成员甲', label: '今天（2026-11-09 06:00 → 次日 06:00）', games: [{ appId: '9', name: 'Other', minutes: 30, text: '30分钟' }, { appId: '578080', name: 'PUBG: BATTLEGROUNDS', minutes: 125, text: '2小时5分钟' }], totalText: '2小时35分钟' }, at);
  assert.equal(play, 'Amadeus · 成员甲 今日游戏时长 ⏱️\n\n时段：今天（2026-11-09 06:00 → 次日 06:00）\n\n成员甲  2小时35分钟\n└ PUBG  2小时5分钟\n└ Other  30分钟\n\nEl Psy Kongroo.');
  assert.match(renderPlaytimeCard({ name: '成员甲', label: '昨天（x）', games: [], totalMinutes: 0, totalText: '0分钟' }, at), /^Amadeus · 成员甲 昨日游戏时长 ⏱️\n[\s\S]*成员甲  没有记录到游戏时长/u);
  const who = renderPlayingCard({ friends: [{ name: '成员甲', steamId: 'steam:placeholder-a', state: 'in_game', game: 'Forza Horizon 5', appId: '1551360' }, { name: '成员乙', steamId: 'steam:placeholder-b', state: 'online', game: null }] }, at);
  assert.equal(who, 'Amadeus · Steam 在线情况 · 2 位 👥\n\n- 成员甲：地平线5（游戏中）\n- 成员乙：在线\n\nEl Psy Kongroo.');
  assert.match(CARD_REPLY_GUIDE, /原样/u);
});

test('several people asked at once: one merged card with each person\'s games and total, delivered once', async () => {
  const { renderPlaytimeGroupCard } = await import('../src/steam/cards.js');
  const at = new Date('2026-11-09T12:00:00Z');
  const card = renderPlaytimeGroupCard({
    label: '今天（2026-11-09 06:00 → 次日 06:00）',
    members: [
      { name: '成员乙', known: true, games: [{ appId: '578080', name: 'PUBG: BATTLEGROUNDS', minutes: 5, text: '5分钟' }], totalMinutes: 5, totalText: '5分钟' },
      { name: '成员甲', known: true, games: [{ appId: '578080', name: 'PUBG: BATTLEGROUNDS', minutes: 3, text: '3分钟' }, { appId: '4115450', name: 'Phantom Blade Zero', minutes: 139, text: '2小时19分钟' }], totalMinutes: 142, totalText: '2小时22分钟' },
      { name: '成员丙', known: true, games: [], totalMinutes: 0, totalText: '0分钟' },
    ],
  }, at);
  assert.equal(card, 'Amadeus · 成员甲、成员乙、成员丙 今日游戏时长 ⏱️\n\n时段：今天（2026-11-09 06:00 → 次日 06:00）\n\n成员甲  2小时22分钟\n└ Phantom B…  2小时19分钟\n└ PUBG  3分钟\n成员乙  5分钟\n└ PUBG  5分钟\n成员丙  没有记录到游戏时长\n\nEl Psy Kongroo.');
  assert.equal((card.match(/El Psy Kongroo/gu) ?? []).length, 1, 'one card, one sign-off');
});

test('steam_get_playtime with people returns one card for everybody; several people without a period is refused', async () => {
  const { SteamStore } = await import('../src/steam/store.js');
  const { steamGetPlaytime } = await import('../src/steam/tools.js');
  const store = new SteamStore(':memory:');
  const NOW = Date.parse('2026-11-09T12:00:00Z');
  // Tracking began before the fixed clock: the store stamps it with the real time, which drifts past a fixed NOW.
  (store as unknown as { db: { prepare(sql: string): { run(...args: unknown[]): unknown } } }).db.prepare(`UPDATE steam_meta SET value = ? WHERE key = 'play_tracking_started_at'`).run(String(NOW - 10 * 3_600_000));
  const A = 'steam:placeholder-a';
  const B = 'steam:placeholder-b';
  store.link({ senderKey: 'member:first', steamId: A, personaName: 'Alpha', personId: 'p1', now: NOW - 5 * 3_600_000 });
  store.link({ senderKey: 'member:second', steamId: B, personaName: 'Beta', personId: 'p2', now: NOW - 5 * 3_600_000 });
  store.enroll(GROUP, 'member:first'); store.enroll(GROUP, 'member:second');
  for (const [id, game, from] of [[A, { appId: '10', name: 'Game A' }, NOW - 3 * 3_600_000], [B, { appId: '578080', name: 'PUBG: BATTLEGROUNDS' }, NOW - 2 * 3_600_000]] as const) {
    store.recordPlay(id, game, from);
    store.recordPlay(id, game, NOW - 60_000);
    store.recordPlay(id, undefined, NOW);
  }
  const deps = { store, client: {} as never, now: () => NOW };
  const caller = { senderKey: 'member:first', groupId: GROUP, isOwner: true, mentions: ['member:first', 'member:second'], mentionPerson: (index: number) => (index === 0 ? 'p1' : 'p2'), displayName: (id: string) => (id === 'p1' ? '成员甲' : '成员乙') };
  const result = await steamGetPlaytime(deps, caller, { people: [{ reference: 'mention', mentionIndex: 0 }, { reference: 'mention', mentionIndex: 1 }], period: 'today' }) as { status: string; displayText: string; people: unknown[] };
  assert.equal(result.status, 'ok');
  assert.equal(result.people.length, 2);
  assert.equal((result.displayText.match(/El Psy Kongroo/gu) ?? []).length, 1);
  assert.match(result.displayText, /成员甲  1分钟\n└ Game A/u);
  assert.match(result.displayText, /成员乙  1分钟\n└ PUBG/u);
  const refused = await steamGetPlaytime(deps, caller, { people: [{ reference: 'mention', mentionIndex: 0 }, { reference: 'mention', mentionIndex: 1 }] }) as { status: string };
  assert.equal(refused.status, 'invalid_request');
  const single = await steamGetPlaytime(deps, caller, { person: { reference: 'mention', mentionIndex: 0 }, period: 'today' }) as { displayText: string };
  assert.match(single.displayText, /^Amadeus · 成员甲 今日游戏时长 ⏱️/u);
});
