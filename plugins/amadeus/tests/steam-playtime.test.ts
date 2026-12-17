import assert from 'node:assert/strict';
import test from 'node:test';
import type { PlayerSummary } from '../src/steam/client.js';
import { runDailyPlaytime, steamPlaytimeSection } from '../src/steam/daily.js';
import { PresencePoller, type AnnouncementPerson } from '../src/steam/poller.js';
import { SteamStore } from '../src/steam/store.js';
import { renderSteamNotifications } from '../src/steam/notify.js';
import { BUSINESS_DAY_START, DEFAULT_TIMEZONE, businessCalendar, businessCalendarFromConfig, DAILY_PLAYTIME_CLOCK } from '../src/steam/business-day.js';
import { aggregatePlay, playtimeRangeWindow, playtimeWindow, steamGetPlaytime, type SteamCaller, type SteamToolDependencies } from '../src/steam/tools.js';

const CAL = businessCalendar();
const MIN = 60_000;
const HOUR = 3_600_000;
const ID1 = '76561190000000001';
const ID2 = '76561190000000002';
const ID3 = '76561190000000003';
const GROUP = '120363000000000000@g.us';
// Singapore 06:00 on 2026-11-09 (= 2026-11-08T22:00Z): the start of business day 2026-11-09.
const D9 = Date.parse('2026-11-08T22:00:00Z');

test('the business day starts at 06:00 Asia/Shanghai (PUBG\'s own) and is labelled by its start date', () => {
  assert.equal(CAL.windowAt(D9 + 5 * HOUR).startMs, D9);
  assert.equal(CAL.windowAt(D9 - 1).startMs, D9 - 24 * HOUR);
  assert.equal(CAL.label(D9), '2026-11-09');
  assert.equal(CAL.label(D9 - 1), '2026-11-08'); // 05:59 still belongs to the previous day
  const now = D9 + 3 * HOUR; // 09:00 on the 9th
  assert.deepEqual([playtimeWindow(CAL, 'today', undefined, now)!.from, playtimeWindow(CAL, 'yesterday', undefined, now)!.from], [D9, D9 - 24 * HOUR]);
  assert.equal(playtimeWindow(CAL, 'date', '2026-11-05', now)!.from, D9 - 4 * 24 * HOUR);
  assert.equal(playtimeWindow(CAL, 'date', '2026-02-31', now), undefined);
  // 2026-11-09 is a Monday: the week starts that business day; a Wednesday looks back to the same Monday.
  assert.equal(playtimeWindow(CAL, 'this_week', undefined, now)!.from, D9);
  assert.equal(playtimeWindow(CAL, 'this_week', undefined, D9 + 2 * 24 * HOUR + 3 * HOUR)!.from, D9);
  const wednesday = D9 + 16 * 24 * HOUR + 3 * HOUR; // Wednesday 2026-11-25, 09:00 Asia/Shanghai
  const lastWeek = playtimeWindow(CAL, 'last_week', undefined, wednesday)!;
  assert.deepEqual([lastWeek.from, lastWeek.to], [D9 + 7 * 24 * HOUR, D9 + 14 * 24 * HOUR]);
  assert.deepEqual([CAL.label(lastWeek.from), CAL.label(lastWeek.to)], ['2026-11-16', '2026-11-23']);
  assert.equal(lastWeek.label, '上周（2026-11-16 06:00 → 2026-11-23 06:00）');
});

test('Steam and PUBG share one business day: same defaults, same configuration, same day arithmetic, same clock', async () => {
  const { readFileSync } = await import('node:fs');
  const pubgIndex = readFileSync(new URL('../../pubg/src/index.ts', import.meta.url), 'utf8');
  const pubgService = readFileSync(new URL('../../pubg/src/daily-review-service.ts', import.meta.url), 'utf8');
  const pubgReview = readFileSync(new URL('../../pubg/src/daily-review.ts', import.meta.url), 'utf8');
  // PUBG's fallbacks are literal in its sources; Steam must resolve to exactly those when nothing is configured.
  assert.match(pubgIndex, new RegExp(`'timezone', 'PUBG_TIMEZONE'\\) \\?\\? '${DEFAULT_TIMEZONE}'`, 'u'));
  assert.match(pubgIndex, new RegExp(`'businessDayStart', 'PUBG_BUSINESS_DAY_START'\\) \\?\\? '${BUSINESS_DAY_START}'`, 'u'));
  assert.match(pubgService, new RegExp(`config\\.timezone \\?\\? '${DEFAULT_TIMEZONE}'`, 'u'));
  assert.match(pubgReview, new RegExp(`DAILY_REVIEW_TIME = '${DAILY_PLAYTIME_CLOCK}'`, 'u'));
  assert.deepEqual([DEFAULT_TIMEZONE, BUSINESS_DAY_START, DAILY_PLAYTIME_CLOCK], ['Asia/Shanghai', '06:00', '09:30']);
  const bare = businessCalendarFromConfig({}, {});
  assert.deepEqual([bare.timezone, bare.start], ['Asia/Shanghai', '06:00']);
  // the pubg plugin's configuration (and its environment fallbacks) drive Steam too
  const configured = businessCalendarFromConfig({ plugins: { entries: { pubg: { config: { timezone: 'Asia/Tokyo', businessDayStart: '05:00' } } } } }, {});
  assert.deepEqual([configured.timezone, configured.start], ['Asia/Tokyo', '05:00']);
  const fromEnv = businessCalendarFromConfig({}, { PUBG_TIMEZONE: 'Europe/Paris', PUBG_BUSINESS_DAY_START: '04:30' } as NodeJS.ProcessEnv);
  assert.deepEqual([fromEnv.timezone, fromEnv.start], ['Europe/Paris', '04:30']);
  // the same business day boundaries as the PUBG domain gives the daily review for the same instants
  const domain = await import('@rine-kit/pubg-domain/core');
  for (const at of [D9 - 1, D9, D9 + 3 * HOUR, D9 + 20 * HOUR, D9 + 30 * HOUR]) {
    assert.equal(CAL.label(at), domain.businessDayLabel(at, 'Asia/Shanghai', '06:00'));
    const window = domain.businessDayWindow(CAL.label(at), 'Asia/Shanghai', '06:00');
    assert.deepEqual(CAL.windowAt(at), { startMs: window.startMs, endMs: window.endMs });
  }
  assert.equal(CAL.latestComplete(D9 + 3 * HOUR + 30 * MIN), domain.latestCompleteBusinessDay(new Date(D9 + 3 * HOUR + 30 * MIN), 'Asia/Shanghai', '06:00'));
  assert.equal(CAL.dueAt('2026-11-08'), D9 + 3 * HOUR + 30 * MIN, '09:30 local on the morning after the business day');
  // no leftover hard-coded Singapore anywhere in the Steam wording or code
  const { readdirSync } = await import('node:fs');
  const dir = new URL('../src/steam/', import.meta.url);
  for (const file of readdirSync(dir)) assert.doesNotMatch(readFileSync(new URL(file, dir), 'utf8'), /Singapore|新加坡/u, file);
});

test('sessions: one per game, a game change or leaving closes it, and a long gap ends it at the last sighting', () => {
  const store = new SteamStore(':memory:');
  const t0 = D9 + 10 * HOUR;
  store.recordPlay(ID1, { appId: '10', name: 'Game A' }, t0);
  store.recordPlay(ID1, { appId: '10', name: 'Game A' }, t0 + MIN);
  store.recordPlay(ID1, { appId: '10', name: 'Game A' }, t0 + 2 * MIN);
  store.recordPlay(ID1, { appId: '20', name: 'Game B' }, t0 + 3 * MIN);   // switch
  store.recordPlay(ID1, undefined, t0 + 5 * MIN);                           // stopped
  const sessions = store.playSessions([ID1], t0 - HOUR, t0 + HOUR, t0 + 6 * MIN);
  assert.deepEqual(sessions.map((s) => [s.appId, s.start - t0, s.end - t0]), [['10', 0, 3 * MIN], ['20', 3 * MIN, 5 * MIN]]);
  // an outage: next sighting 30 minutes later ends the old session at its last sighting, not at the new time
  store.recordPlay(ID2, { appId: '10' }, t0);
  store.recordPlay(ID2, { appId: '10' }, t0 + MIN);
  store.recordPlay(ID2, { appId: '10' }, t0 + 31 * MIN);
  const two = store.playSessions([ID2], t0 - HOUR, t0 + 2 * HOUR, t0 + 32 * MIN);
  assert.deepEqual(two.map((s) => [s.start - t0, s.end - t0]), [[0, MIN], [31 * MIN, 32 * MIN]]);
  // restart: a session left open ends where it was last seen
  store.recordPlay('3', { appId: '30' }, t0);
  store.recordPlay('3', { appId: '30' }, t0 + 2 * MIN);
  assert.equal(store.closeStalePlaySessions() >= 1, true);
  assert.equal(store.playSessions(['3'], t0 - HOUR, t0 + 2 * HOUR, t0 + HOUR)[0]!.end, t0 + 2 * MIN);
});

test('a session crossing 06:00 is split between the two business days; a game filter and totals work', () => {
  const sessions = [{ appId: '10', gameName: 'Game A', start: D9 - HOUR, end: D9 + 2 * HOUR }, { appId: '20', gameName: 'Game B', start: D9 + 3 * HOUR, end: D9 + 3 * HOUR + 30 * MIN }];
  const day9 = aggregatePlay(CAL, sessions, D9, D9 + 24 * HOUR);
  assert.deepEqual(day9.games.map((g) => [g.name, g.minutes]), [['Game A', 120], ['Game B', 30]]);
  assert.equal(day9.totalMinutes, 150);
  const day8 = aggregatePlay(CAL, sessions, D9 - 24 * HOUR, D9);
  assert.deepEqual(day8.games.map((g) => [g.name, g.minutes]), [['Game A', 60]]);
  const week = aggregatePlay(CAL, sessions, D9 - 24 * HOUR, D9 + 24 * HOUR);
  assert.deepEqual(week.days.map((d) => [d.date, d.minutes]), [['2026-11-08', 60], ['2026-11-09', 150]]);
  assert.deepEqual(aggregatePlay(CAL, sessions, D9, D9 + 24 * HOUR, 'game b').games.map((g) => g.name), ['Game B']);
});

function toolEnv(now: number) {
  const store = new SteamStore(':memory:');
  store.link({ senderKey: 'whatsapp:1', steamId: ID1, personaName: 'Main', personId: 'p1', now: 1 });
  store.link({ senderKey: 'whatsapp:1', steamId: ID2, personaName: 'Alt', personId: 'p1', now: 2 });
  store.enroll(GROUP, 'whatsapp:1');
  const deps = { store, calendar: CAL, now: () => now, client: { hasKey: async () => true } } as unknown as SteamToolDependencies;
  const caller: SteamCaller = { senderKey: 'whatsapp:1', groupId: GROUP, isOwner: false, mentions: [], selfPerson: () => 'p1' };
  return { store, deps, caller };
}

/** Records a play the way the poller does: one sighting a minute, then one without the game. */
function play(store: SteamStore, id: string, game: { appId: string; name: string }, start: number, minutes: number): void {
  for (let minute = 0; minute <= minutes; minute += 1) store.recordPlay(id, minute === minutes ? undefined : game, start + minute * MIN);
}

function setTrackingSince(store: SteamStore, at: number): void {
  (store as unknown as { db: { prepare(sql: string): { run(...args: unknown[]): unknown } } }).db
    .prepare(`UPDATE steam_meta SET value = ? WHERE key = 'play_tracking_started_at'`).run(String(at));
}

test('the tool answers per game and in total for yesterday, merging a person\'s accounts, and says when there is no data', async () => {
  const now = D9 + 3 * HOUR;
  const { store, deps, caller } = toolEnv(now);
  const startedTracking = store.playTrackingStartedAt();
  // tracking began before yesterday: backdate the meta so yesterday is fully covered
  (store as unknown as { db: { prepare(sql: string): { run(...args: unknown[]): unknown } } }).db.prepare(`UPDATE steam_meta SET value = ? WHERE key = 'play_tracking_started_at'`).run(String(D9 - 3 * 24 * HOUR));
  play(store, ID1, { appId: '578080', name: 'PUBG' }, D9 - 10 * HOUR, 200);
  play(store, ID2, { appId: '271590', name: 'GTA5' }, D9 - 8 * HOUR, 65);
  const answer = await steamGetPlaytime(deps, caller, { person: { reference: 'self' }, period: 'yesterday' }) as { known: boolean; games: Array<{ name: string; text: string }>; totalText: string; dayBoundary: string; accountCount: number };
  assert.equal(answer.known, true);
  assert.deepEqual(answer.games.map((g) => [g.name, g.text]), [['PUBG', '3小时20分钟'], ['GTA5', '1小时5分钟']]);
  assert.equal(answer.totalText, '4小时25分钟');
  assert.match(answer.dayBoundary, /06:00/u);
  assert.equal(answer.accountCount, 2);
  // a day before tracking began is reported as such, never as zero
  const early = await steamGetPlaytime(deps, caller, { person: { reference: 'self' }, period: 'date', date: '2026-11-01' }) as { known: boolean; reason: string };
  assert.deepEqual([early.known, early.reason], [false, 'before_tracking']);
  // a partial window says so
  (store as unknown as { db: { prepare(sql: string): { run(...args: unknown[]): unknown } } }).db.prepare(`UPDATE steam_meta SET value = ? WHERE key = 'play_tracking_started_at'`).run(String(D9 - 12 * HOUR));
  const partial = await steamGetPlaytime(deps, caller, { person: { reference: 'self' }, period: 'yesterday' }) as { partial?: boolean; note?: string };
  assert.equal(partial.partial, true);
  assert.match(partial.note ?? '', /没有数据/u);
  assert.ok(startedTracking > 0);
  assert.deepEqual(await steamGetPlaytime(deps, caller, { person: { reference: 'self' }, period: 'date', date: 'nope' }), { status: 'invalid_date', reason: 'date_must_be_YYYY-MM-DD' });
});

test('playtime remains readable from stored sessions when personal announcements are off, including multi-person queries', async () => {
  const now = D9 + 3 * HOUR;
  const { store, deps } = toolEnv(now);
  store.link({ senderKey: 'whatsapp:2', steamId: ID3, personaName: 'Member Placeholder', personId: 'p2', now: 3 });
  store.enroll(GROUP, 'whatsapp:2');
  const other: SteamCaller = {
    senderKey: 'whatsapp:9', groupId: GROUP, isOwner: false, mentions: ['whatsapp:1', 'whatsapp:2'],
    mentionPerson: (index) => index === 0 ? 'p1' : 'p2',
  };
  (store as unknown as { db: { prepare(sql: string): { run(...args: unknown[]): unknown } } }).db
    .prepare(`UPDATE steam_meta SET value = ? WHERE key = 'play_tracking_started_at'`).run(String(D9 - HOUR));
  play(store, ID1, { appId: '10', name: 'Game A' }, D9 + 10 * MIN, 30);
  play(store, ID2, { appId: '20', name: 'Game B' }, D9 + 10 * MIN, 15);
  play(store, ID3, { appId: '30', name: 'Game C' }, D9 + 10 * MIN, 10);
  store.setBroadcast(ID1, false);
  store.setBroadcast(ID2, false);
  store.leaveGroup(GROUP, 'whatsapp:1');

  const week = await steamGetPlaytime(deps, other, { person: { reference: 'mention' }, period: 'this_week' }) as { status: string; totalMinutes?: number; games?: Array<{ name: string }> };
  assert.equal(week.status, 'ok');
  assert.equal(week.totalMinutes, 45);
  assert.deepEqual(week.games?.map((entry) => entry.name), ['Game A', 'Game B']);
  const day = await steamGetPlaytime(deps, other, { person: { reference: 'mention' }, period: 'date', date: '2026-11-09' }) as { status: string; totalMinutes?: number };
  assert.deepEqual([day.status, day.totalMinutes], ['ok', 45]);

  const group = await steamGetPlaytime(deps, other, {
    people: [{ reference: 'mention', mentionIndex: 0 }, { reference: 'mention', mentionIndex: 1 }], period: 'this_week',
  }) as { status: string; people?: Array<{ games: Array<{ name: string }> }> };
  assert.equal(group.status, 'ok');
  assert.equal(group.people?.length, 2);
  assert.deepEqual(group.people?.map((member) => member.games.map((entry) => entry.name)), [['Game A', 'Game B'], ['Game C']]);
});

test('last_week reads only the previous complete week for one person and sorts one-call group results by recorded time', async () => {
  const now = D9 + 16 * 24 * HOUR + 3 * HOUR;
  const { store, deps, caller } = toolEnv(now);
  store.link({ senderKey: 'member:second', steamId: ID3, personaName: 'Member C', personId: 'p2', now: 3 });
  store.enroll(GROUP, 'member:second');
  const start = D9 + 7 * 24 * HOUR;
  const end = D9 + 14 * 24 * HOUR;
  (store as unknown as { db: { prepare(sql: string): { run(...args: unknown[]): unknown } } }).db
    .prepare(`UPDATE steam_meta SET value = ? WHERE key = 'play_tracking_started_at'`).run(String(start - HOUR));
  play(store, ID1, { appId: '10', name: 'Prior A' }, start + 10 * MIN, 30);
  play(store, ID2, { appId: '20', name: 'Prior B' }, start + 20 * MIN, 15);
  play(store, ID1, { appId: '11', name: 'Current A' }, end + 10 * MIN, 60);
  play(store, ID3, { appId: '30', name: 'Prior C' }, start + 30 * MIN, 20);
  play(store, ID3, { appId: '31', name: 'Current C' }, end + 20 * MIN, 5);

  const single = await steamGetPlaytime(deps, caller, { person: { reference: 'self' }, period: 'last_week' }) as { period: string; label: string; totalMinutes: number; games: Array<{ name: string }> };
  assert.deepEqual([single.period, single.label, single.totalMinutes], ['last_week', '上周（2026-11-16 06:00 → 2026-11-23 06:00）', 45]);
  assert.deepEqual(single.games.map((game) => game.name), ['Prior A', 'Prior B']);
  const current = await steamGetPlaytime(deps, caller, { person: { reference: 'self' }, period: 'this_week' }) as { totalMinutes: number; games: Array<{ name: string }> };
  assert.equal(current.totalMinutes, 60);
  assert.deepEqual(current.games.map((game) => game.name), ['Current A']);

  const groupCaller: SteamCaller = {
    senderKey: 'member:requester', groupId: GROUP, isOwner: false, mentions: ['member:first', 'member:second'],
    mentionPerson: (index) => index === 0 ? 'p1' : 'p2',
  };
  const group = await steamGetPlaytime(deps, groupCaller, {
    people: [{ reference: 'mention', mentionIndex: 1 }, { reference: 'mention', mentionIndex: 0 }], period: 'last_week',
  }) as { status: string; period: string; people: Array<{ totalText?: string; games: Array<{ name: string }> }>; displayText: string };
  assert.equal(group.status, 'ok');
  assert.equal(group.period, 'last_week');
  assert.deepEqual(group.people.map((member) => member.games.map((game) => game.name)), [['Prior A', 'Prior B'], ['Prior C']]);
  assert.deepEqual(group.people.map((member) => member.totalText), ['45分钟', '20分钟']);
  assert.ok(group.displayText.indexOf('Prior A') < group.displayText.indexOf('Prior C'));
});

test('custom date ranges are inclusive business dates and use the shared 06:00 calendar', () => {
  const result = playtimeRangeWindow(CAL, '2026-11-16', '2026-11-17');
  assert.equal(result.valid, true);
  if (!result.valid) return;
  assert.deepEqual([result.range.window.from, result.range.window.to], [D9 + 7 * 24 * HOUR, D9 + 9 * 24 * HOUR]);
  assert.deepEqual([CAL.label(result.range.window.from), CAL.label(result.range.window.to)], ['2026-11-16', '2026-11-18']);
  assert.equal(result.range.window.label, '自定义区间（2026-11-16 06:00 → 2026-11-18 06:00，含首尾业务日）');
});

test('custom start/end takes precedence over period and date, and one group card sorts local range totals descending', async () => {
  const now = D9 + 16 * 24 * HOUR + 3 * HOUR;
  const store = new SteamStore(':memory:');
  store.link({ senderKey: 'member:first', steamId: ID1, personaName: 'Game A', personId: 'p1', now: 1 });
  store.link({ senderKey: 'member:first', steamId: ID2, personaName: 'Game B', personId: 'p1', now: 2 });
  store.link({ senderKey: 'member:second', steamId: ID3, personaName: 'Game C', personId: 'p2', now: 3 });
  store.enroll(GROUP, 'member:first'); store.enroll(GROUP, 'member:second');
  const deps = { store, calendar: CAL, now: () => now, client: { hasKey: async () => true } } as unknown as SteamToolDependencies;
  const caller: SteamCaller = {
    senderKey: 'member:requester', groupId: GROUP, isOwner: false, mentions: ['member:first', 'member:second'],
    mentionPerson: (index) => index === 0 ? 'p1' : 'p2',
  };
  const start = D9 + 7 * 24 * HOUR; // 2026-11-16 06:00
  const end = D9 + 9 * 24 * HOUR; // exclusive 2026-11-18 06:00
  setTrackingSince(store, start - HOUR);
  play(store, ID1, { appId: '10', name: 'Range A' }, start + 10 * MIN, 60);
  play(store, ID2, { appId: '20', name: 'Range B' }, start + 20 * MIN, 30);
  play(store, ID3, { appId: '30', name: 'Range C' }, start + 30 * MIN, 45);
  play(store, ID1, { appId: '11', name: 'Outside This Week' }, D9 + 14 * 24 * HOUR + 10 * MIN, 90);

  const result = await steamGetPlaytime(deps, caller, {
    people: [{ reference: 'mention', mentionIndex: 0 }, { reference: 'mention', mentionIndex: 1 }],
    period: 'today', date: '2026-11-25', start: '2026-11-16', end: '2026-11-17',
  }) as { status: string; period: string; start?: string; end?: string; label?: string; people?: Array<{ totalText?: string; games: Array<{ name: string }> }>; displayText?: string };
  assert.equal(result.status, 'ok');
  assert.deepEqual([result.period, result.start, result.end], ['range', '2026-11-16', '2026-11-17']);
  assert.equal(result.label, '自定义区间（2026-11-16 06:00 → 2026-11-18 06:00，含首尾业务日）');
  assert.deepEqual(result.people?.map((member) => member.totalText), ['1小时30分钟', '45分钟']);
  assert.deepEqual(result.people?.map((member) => member.games.map((game) => game.name)), [['Range A', 'Range B'], ['Range C']]);
  assert.match(result.displayText ?? '', /2026-11-16 06:00 → 2026-11-18 06:00/u);
  assert.match(result.displayText ?? '', /Game A  1小时30分钟\n└ Range A/u);
  assert.ok((result.displayText ?? '').indexOf('Range A') < (result.displayText ?? '').indexOf('Range C'));
  assert.doesNotMatch(result.displayText ?? '', /^[- ]/mu, 'no dash list or foldable leading spaces');
});

test('custom date ranges reject missing, invalid, reversed and over-limit inputs while allowing 366 business days', async () => {
  const now = D9 + 16 * 24 * HOUR + 3 * HOUR;
  const { deps, caller } = toolEnv(now);
  const query = (start?: string, end?: string) => steamGetPlaytime(deps, caller, {
    person: { reference: 'self' }, ...(start !== undefined ? { start } : {}), ...(end !== undefined ? { end } : {}),
  }) as Promise<Record<string, unknown>>;
  assert.deepEqual(await query('2026-11-01'), { status: 'invalid_range', reason: 'start_and_end_required', note: '自定义区间必须同时提供 start 和 end。' });
  assert.deepEqual(await query('2026-02-30', '2026-03-01'), { status: 'invalid_range', reason: 'invalid_start_date', note: 'start 必须是有效的 YYYY-MM-DD 业务日期。' });
  assert.deepEqual(await query('2026-11-17', '2026-11-16'), { status: 'invalid_range', reason: 'start_after_end', note: 'start 不能晚于 end。' });
  const max = await query('2025-01-01', '2026-01-01');
  assert.deepEqual([max.status, max.period, max.start, max.end, max.known], ['ok', 'range', '2025-01-01', '2026-01-01', false]);
  assert.deepEqual(await query('2025-01-01', '2026-01-02'), {
    status: 'invalid_range', reason: 'range_exceeds_limit', maxBusinessDays: 366,
    note: '自定义区间最多 366 个业务日；当前请求有 367 个业务日。',
  });
});

test('custom ranges before sampling return known:false; overlap is clipped and marked partial', async () => {
  const now = D9 + 3 * 24 * HOUR + 3 * HOUR;
  const { store, deps, caller } = toolEnv(now);
  const trackingSince = D9 + 24 * HOUR; // 2026-11-10 06:00
  setTrackingSince(store, trackingSince);
  play(store, ID1, { appId: '10', name: 'Before Tracking' }, D9 + 10 * HOUR, 30);
  play(store, ID1, { appId: '20', name: 'After Tracking' }, trackingSince + 10 * HOUR, 20);

  const early = await steamGetPlaytime(deps, caller, {
    person: { reference: 'self' }, start: '2026-11-07', end: '2026-11-08',
  }) as { status: string; known: boolean; reason?: string; trackingSince?: string; note?: string; displayText?: string };
  assert.equal(early.status, 'ok');
  assert.equal(early.known, false);
  assert.equal(early.reason, 'before_tracking');
  assert.equal(early.trackingSince, `${CAL.format(trackingSince)}（${CAL.timezone}）`);
  assert.match(early.note ?? '', /整个统计区间都早于采样开始/u);
  assert.match(early.displayText ?? '', /记录起点/u);
  assert.match(early.displayText ?? '', /覆盖说明：整个统计区间早于采样起点/u);

  const partial = await steamGetPlaytime(deps, caller, {
    person: { reference: 'self' }, start: '2026-11-09', end: '2026-11-11',
  }) as { known: boolean; partial?: boolean; trackingSince?: string; totalMinutes?: number; games?: Array<{ name: string }>; displayText?: string };
  assert.equal(partial.known, true);
  assert.equal(partial.partial, true);
  assert.equal(partial.trackingSince, `${CAL.format(trackingSince)}（${CAL.timezone}）`);
  assert.equal(partial.totalMinutes, 20);
  assert.deepEqual(partial.games?.map((game) => game.name), ['After Tra…']);
  assert.match(partial.displayText ?? '', /记录起点/u);
  assert.match(partial.displayText ?? '', /覆盖说明：只统计采样开始后的重叠部分/u);
});

test('the poller records the play sessions it observes, including a first sighting already in progress', async () => {
  const store = new SteamStore(':memory:');
  store.link({ senderKey: 'whatsapp:1', steamId: ID1, personaName: 'Main', personId: 'p1', now: D9 });
  store.enroll(GROUP, 'whatsapp:1');
  // The presence ledger already knows the game began 20 minutes ago: the first session is backdated to it.
  store.savePresence(ID1, { state: 'in_game', since: D9 + 100 * MIN, gameId: '10', gameName: 'Game A' });
  let now = D9 + 120 * MIN;
  let game: { id: string; name: string } | undefined = { id: '10', name: 'Game A' };
  const poller = new PresencePoller({
    store,
    client: { playerSummaries: async (ids) => new Map(ids.map((id): [string, PlayerSummary] => [id, { steamId: id, name: 'x', profilePublic: true, personaState: 1, ...(game ? { gameId: game.id, gameName: game.name } : {}) }])) },
    compose: async () => 'x', send: async () => undefined, now: () => now,
  });
  await poller.tick(); now += MIN; await poller.tick();
  game = undefined; now += MIN; await poller.tick();
  const sessions = store.playSessions([ID1], D9, D9 + 24 * HOUR, now);
  assert.deepEqual(sessions.map((s) => [s.appId, s.start - D9, s.end - D9]), [['10', 100 * MIN, 122 * MIN]]);
});

function dailyEnv() {
  const store = new SteamStore(':memory:');
  store.link({ senderKey: 'whatsapp:1', steamId: ID1, personaName: 'MainNick', personId: 'p1', now: 1 });
  store.link({ senderKey: 'whatsapp:1', steamId: ID2, personaName: 'AltNick', personId: 'p1', now: 2 });
  store.link({ senderKey: 'whatsapp:2', steamId: '76561190000000003', personaName: 'IdleNick', personId: 'p2', now: 3 });
  store.link({ senderKey: 'whatsapp:3', steamId: '76561190000000004', personaName: 'Other', personId: 'p3', now: 4 });
  store.enroll(GROUP, 'whatsapp:1'); store.enroll(GROUP, 'whatsapp:2');
  store.enroll('120363000000000999@g.us', 'whatsapp:3');            // a different group with its own member
  const db = (store as unknown as { db: { prepare(sql: string): { run(...args: unknown[]): unknown } } }).db;
  const setTracking = (at: number) => db.prepare(`UPDATE steam_meta SET value = ? WHERE key = 'play_tracking_started_at'`).run(String(at));
  setTracking(D9 - 5 * 24 * HOUR);
  const names = (personId: string | undefined, fallback: string) => (personId === 'p1' ? 'Member A' : personId === 'p2' ? 'Member B' : personId === 'p3' ? 'Member C' : fallback);
  return { store, setTracking, names };
}

test('the standalone morning message: Amadeus shape, sorted descending by total playtime with per-game breakdown', () => {
  const { store, setTracking, names } = dailyEnv();
  const window = { startMs: D9 - 24 * HOUR, endMs: D9 };
  const links = store.broadcastMembers(GROUP);
  assert.equal(steamPlaytimeSection(CAL, store, links, window, D9 + 4 * HOUR, names), undefined, 'nobody played: nothing is sent');
  play(store, ID3, { appId: '578080', name: 'PUBG: BATTLEGROUNDS' }, D9 - 4 * HOUR, 240);
  play(store, ID1, { appId: '578080', name: 'PUBG: BATTLEGROUNDS' }, D9 - 10 * HOUR, 130);
  play(store, ID2, { appId: '271590', name: 'Grand Theft Auto V' }, D9 - 5 * HOUR, 95);
  assert.equal(steamPlaytimeSection(CAL, store, links, window, D9 + 4 * HOUR, names), [
    'Amadeus 昨日游戏时长汇总',
    '',
    '*「D-Mail」*',
    '🕒 业务日 2026-11-08（Asia/Shanghai 06:00 → 次日 06:00）',
    '',
    '🥇 **Member B** · 4 小时',
    '  └ PUBG：4 小时',
    '',
    '🥈 **Member A** · 3 小时 45 分钟',
    '  └ PUBG：2 小时 10 分钟',
    '  └ GTA5：1 小时 35 分钟',
    '',
    'El Psy Kongroo.',
  ].join('\n'));
  setTracking(D9 - 12 * HOUR);
  assert.match(steamPlaytimeSection(CAL, store, links, window, D9 + 4 * HOUR, names)!, /⚠️ 记录起点：.*，之前的部分没有数据/u);
  setTracking(D9 + HOUR);
  assert.equal(steamPlaytimeSection(CAL, store, links, window, D9 + 4 * HOUR, names), undefined, 'recording began after the day: nothing invented');
  assert.equal(steamPlaytimeSection(CAL, new SteamStore(':memory:'), [], window, D9, names), undefined);
});

test('the 09:30 Singapore job: once per group per day, only that group\'s members, skipped when nobody played, no old days after a late start', async () => {
  const { store, names } = dailyEnv();
  const sent: Array<{ group: string; text: string }> = [];
  const run = (now: number) => runDailyPlaytime({ store, calendar: CAL, now, nameOf: names, send: async (group, text) => { sent.push({ group, text }); } });
  play(store, ID1, { appId: '578080', name: 'PUBG' }, D9 - 10 * HOUR, 130);                    // yesterday (business day 2026-11-08)
  const other = '76561190000000004';
  play(store, other, { appId: '271590', name: 'GTA5' }, D9 - 6 * HOUR, 60);
  const at0930 = D9 + 3 * HOUR + 30 * MIN;                                                       // 09:30 on the 9th
  assert.deepEqual(await run(at0930 - MIN), { sent: 0, skipped: 0, failed: 0 });                 // 09:29: not yet
  assert.deepEqual(await run(at0930), { sent: 2, skipped: 0, failed: 0 });
  assert.equal(sent.length, 2);
  const window = { startMs: D9 - 24 * HOUR, endMs: D9 };
  const otherGroup = '120363000000000999@g.us';
  const mine = sent.find((entry) => entry.group === GROUP)?.text;
  assert.ok(typeof mine === 'string' && mine.trim());
  assert.equal(mine, steamPlaytimeSection(CAL, store, store.broadcastMembers(GROUP), window, at0930, names));
  assert.doesNotMatch(mine, /Member C|GTA5/u, 'another group\'s member does not leak into this group');
  const others = sent.find((entry) => entry.group === otherGroup)?.text;
  assert.ok(typeof others === 'string' && others.trim());
  assert.equal(others, steamPlaytimeSection(CAL, store, store.broadcastMembers(otherGroup), window, at0930, names));
  assert.doesNotMatch(others, /Member A|PUBG/u);
  assert.deepEqual(await run(at0930 + 5 * MIN), { sent: 0, skipped: 0, failed: 0 });             // already done today
  // the next day nobody played: skipped once, not sent
  const next = at0930 + 24 * HOUR;
  assert.deepEqual(await run(next), { sent: 0, skipped: 2, failed: 0 });
  assert.deepEqual(await run(next + MIN), { sent: 0, skipped: 0, failed: 0 });
  // a start 4 hours after 09:30 does not send anything for an old day
  assert.deepEqual(await run(at0930 + 48 * HOUR + 4 * HOUR), { sent: 0, skipped: 0, failed: 0 });
  // a failing send is recorded once and not retried in a loop
  const failing = dailyEnv();
  play(failing.store, ID1, { appId: '578080', name: 'PUBG' }, D9 - 10 * HOUR, 130);
  const result = await runDailyPlaytime({ store: failing.store, calendar: CAL, now: at0930, nameOf: failing.names, send: async () => { throw new Error('down'); } });
  assert.deepEqual(result, { sent: 0, skipped: 1, failed: 1 });
  assert.deepEqual(await runDailyPlaytime({ store: failing.store, calendar: CAL, now: at0930 + MIN, nameOf: failing.names, send: async () => undefined }), { sent: 0, skipped: 0, failed: 0 });
});

function stopEnv(people: Array<[string, string]> = [[ID1, 'p1']]) {
  const store = new SteamStore(':memory:');
  for (const [id, person] of people) store.link({ senderKey: `whatsapp:${person}`, steamId: id, personaName: 'nick', personId: person, now: D9 });
  store.enroll(GROUP, 'whatsapp:p1');
  let now = D9 + 10 * HOUR;
  let game: { id: string; name: string } | undefined;
  const sent: string[] = [];
  const announcements: AnnouncementPerson[] = [];
  const poller = new PresencePoller({
    store,
    client: { playerSummaries: async (ids) => new Map(ids.map((id): [string, PlayerSummary] => [id, { steamId: id, name: 'nick', profilePublic: true, personaState: 1, ...(game ? { gameId: game.id, gameName: game.name } : {}) }])) },
    compose: (facts) => {
      announcements.push(...facts.people);
      return renderSteamNotifications(facts, new Date(now));
    },
    send: async (_group, text) => { sent.push(text); },
    displayName: () => 'Member Placeholder',
    now: () => now,
  });
  const run = async (minutes: number, next: typeof game) => {
    game = next;
    for (let i = 0; i < minutes; i += 1) {
      await poller.tick();
      now += MIN;
    }
    assert.equal(sent.length, announcements.length);
  };
  return { store, announcements, run, setNow: (value: number) => { now = value; }, getNow: () => now, poller };
}

test('stopped_playing: a real stop of a long session is announced once with the length; short ones and switches are not doubled', async () => {
  const { announcements, run } = stopEnv();
  await run(1, undefined);                                   // baseline: offline-ish (online, no game)
  await run(90, { id: '578080', name: 'PUBG: BATTLEGROUNDS' });
  await run(6, undefined);                                   // stops; merge window then flush
  const stops = announcements.filter(({ kind }) => kind === 'stopped_playing');
  assert.equal(stops.length, 1);
  assert.equal(stops[0]?.game, 'PUBG');
  const duration = stops[0]?.durationMinutes;
  assert.ok(duration !== undefined && duration >= 89 && duration <= 90);
  // A short session does not produce a stop notice.
  await run(3, { id: '10', name: 'Quick Game' });
  await run(6, undefined);
  assert.equal(announcements.filter(({ kind }) => kind === 'stopped_playing').length, 1);
});

test('switching games sends only the switch notice, carrying the length of the game just left', async () => {
  const { announcements, run } = stopEnv();
  await run(1, undefined);
  await run(40, { id: '10', name: 'Game A' });
  await run(40, { id: '20', name: 'Game B' });
  await run(5, { id: '20', name: 'Game B' });
  const switches = announcements.filter(({ kind }) => kind === 'switched_game');
  assert.equal(switches.length, 1);
  assert.equal(switches[0]?.game, 'Game B');
  assert.equal(switches[0]?.previous?.gameName, 'Game A');
  assert.ok((switches[0]?.previous?.minutes ?? 0) > 0);
  assert.equal(announcements.filter(({ kind }) => kind === 'stopped_playing').length, 0);
});

test('an outage or a restart that closes a session is not announced as the player stopping', async () => {
  const env = stopEnv();
  await env.run(1, undefined);
  await env.run(40, { id: '10', name: 'Game A' });
  // 30 minutes of nothing observed, then the game is gone: the old session ends where it was last seen, no stop notice
  env.setNow(env.getNow() + 30 * MIN);
  await env.run(8, undefined);
  assert.equal(env.announcements.filter(({ kind }) => kind === 'stopped_playing').length, 0);
  // a restart closes whatever was left open without any notice either
  await env.run(40, { id: '30', name: 'Game C' });
  const restarted = new PresencePoller({ store: env.store, client: { playerSummaries: async () => new Map() }, compose: () => 'x', send: async () => undefined, now: () => env.getNow() });
  assert.ok(restarted);
  assert.equal(env.announcements.filter(({ kind }) => kind === 'stopped_playing').length, 0);
});

test('repeated alias references and game aliases select one sampled member or their live accounts', async () => {
  const { deps, store } = toolEnv(D9 + 3 * HOUR);
  const caller: SteamCaller = { isOwner: false, groupId: GROUP, mentions: [], personForAlias: alias => alias === '小王' ? 'p1' : undefined };
  const person = { reference: 'alias', alias: '小王' } as const;
  const params = { person, people: [person, person], game: 'CS2' };
  setTrackingSince(store, D9);
  play(store, ID1, { appId: '730', name: 'Counter-Strike 2' }, D9 + HOUR, 12);
  const today = await steamGetPlaytime(deps, caller, {
    ...params, period: 'today', date: '2026-11-09', start: '2026-11-09', end: '2026-11-09',
  }) as Record<string, unknown>;
  assert.deepEqual([today.period, today.totalMinutes], ['range', 12]);
  deps.client.ownedGames = async id => id === ID1
    ? { known: true, value: [{ appId: 730, name: 'Counter-Strike 2', totalMinutes: 150 }] }
    : { known: false, reason: 'profile_private' };
  const answer = await steamGetPlaytime(deps, caller, { ...params, period: 'lifetime' }) as { accounts: { result: unknown }[] };
  assert.deepEqual(answer.accounts.map(account => account.result), [
    { status: 'ok', found: true, game: [{ appId: 730, name: 'CS2', totalHours: 2.5 }] },
    { status: 'ok', games: { known: false, reason: 'profile_private' } },
  ]);
});

test('a group alias must still resolve to the same member after a lifetime lookup', async () => {
  const { deps } = toolEnv(D9);
  let approved = true;
  const caller: SteamCaller = { isOwner: false, groupId: GROUP, mentions: [], personForAlias: () => approved ? 'p1' : undefined };
  deps.client.ownedGames = async () => {
    approved = false;
    return { known: true, value: [{ appId: 730, name: 'Counter-Strike 2', totalMinutes: 150 }] };
  };
  const person = { reference: 'alias', alias: '小王' } as const;
  const answer = await steamGetPlaytime(deps, caller, { person, people: [person, person], period: 'lifetime', game: 'CS2' });
  assert.deepEqual(answer, { status: 'refused', reason: 'access_changed' });
});
