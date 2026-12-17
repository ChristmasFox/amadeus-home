import type { BusinessCalendar } from './business-day.js';
import { gameLabel } from './game-aliases.js';
import { notificationHeader, withNotificationBody } from '../notification-layout.js';
import { SIGN_OFF } from './layout.js';
import { minutesText } from './notify.js';
import type { SteamLink, SteamStore } from './store.js';
import { aggregatePlay } from './tools.js';

/** How long after 09:30 a late start may still send that morning's message. */
export const DAILY_PLAYTIME_CATCH_UP_MINUTES = 180;

const RANK_BADGE = ['🥇', '🥈', '🥉'] as const;

/**
 * The 游戏时长 block of the 09:30 report, as a deterministic Amadeus message (no model): for the business day that just
 * ended (06:00 → 06:00) each recorded member's time per game and in total, accounts of one person merged, sorted by
 * total playtime descending. Nothing is sent when nobody played, or when recording only began after the day ended.
 */
export function steamPlaytimeSection(calendar: BusinessCalendar, store: SteamStore, links: SteamLink[], window: { startMs: number; endMs: number }, now: number, nameOf: (personId: string | undefined, fallback: string) => string): string | undefined {
  if (!links.length) return undefined;
  const trackingSince = store.playTrackingStartedAt();
  if (window.endMs <= trackingSince) return undefined;
  const people = new Map<string, { name: string; ids: string[] }>();
  for (const link of links) {
    const key = link.personId ?? link.senderKey;
    const entry = people.get(key) ?? { name: nameOf(link.personId, link.personaName), ids: [] };
    entry.ids.push(link.steamId);
    people.set(key, entry);
  }
  const rows: Array<{ name: string; totalMinutes: number; games: Array<{ appId?: string; name: string; minutes: number }> }> = [];
  for (const { name, ids } of people.values()) {
    const { games, totalMinutes } = aggregatePlay(calendar, store.playSessions(ids, window.startMs, window.endMs, now), window.startMs, window.endMs);
    if (!totalMinutes) continue;
    rows.push({
      name,
      totalMinutes,
      games: [...games].sort((left, right) => right.minutes - left.minutes || left.name.localeCompare(right.name)),
    });
  }
  if (!rows.length) return undefined;
  rows.sort((left, right) => right.totalMinutes - left.totalMinutes || left.name.localeCompare(right.name));

  const partial = window.startMs < trackingSince;
  const lines = [
    `业务日 ${calendar.label(window.startMs)}（${calendar.timezone} ${calendar.start} → 次日 ${calendar.start}）`,
  ];
  if (partial) lines.push(`⚠️ 记录起点：${calendar.format(trackingSince)}，之前的部分没有数据`);

  rows.forEach((row, index) => {
    const badge = RANK_BADGE[index] ?? '•';
    lines.push('', `${badge} **${row.name}** · ${minutesText(row.totalMinutes)}`);
    for (const game of row.games) {
      lines.push(`  └ ${gameLabel(game.appId, game.name) ?? game.name}：${minutesText(game.minutes)}`);
    }
  });
  lines.push('', SIGN_OFF);
  return withNotificationBody(notificationHeader('昨日游戏时长汇总', 'D-Mail'), lines.join('\n'));
}

export interface DailyPlaytimeDependencies {
  store: SteamStore;
  /** The same business-day calendar the PUBG daily review uses. */
  calendar: BusinessCalendar;
  now: number;
  nameOf: (personId: string | undefined, fallback: string) => string;
  send: (groupId: string, text: string, idempotencyKey: string) => Promise<void>;
  log?: (message: string) => void;
}

/**
 * The standalone 09:30 message, scheduled like the PUBG daily review (09:30 in the shared business time zone, for the
 * business day that just ended): per member and game, one message per announcing group, built only from that group's
 * members. It runs from the presence loop every minute, acts only inside a catch-up window after 09:30, and records each
 * (group, day) once, so a restart never repeats it and a late deploy never sends an old day. Nothing is sent when
 * nobody played.
 */
export async function runDailyPlaytime(deps: DailyPlaytimeDependencies): Promise<{ sent: number; skipped: number; failed: number }> {
  const { store, now, calendar } = deps;
  const report = { sent: 0, skipped: 0, failed: 0 };
  const day = calendar.latestComplete(now);
  const dueAt = calendar.dueAt(day);
  if (now < dueAt || now >= dueAt + DAILY_PLAYTIME_CATCH_UP_MINUTES * 60_000) return report;
  const window = calendar.windowOf(day);
  if (!window) return report;
  for (const groupId of store.activeGroups()) {
    const key = `steam:daily-playtime:${groupId}:${day}`;
    if (store.alreadyAnnounced(key)) continue;
    const text = steamPlaytimeSection(calendar, store, store.broadcastMembers(groupId), window, now, deps.nameOf);
    if (!text) { store.recordAnnouncement(key, groupId, now, 'skipped'); report.skipped += 1; continue; }
    try {
      await deps.send(groupId, text, key);
      store.recordAnnouncement(key, groupId, now, 'sent');
      report.sent += 1;
    } catch {
      store.recordAnnouncement(key, groupId, now, 'send_failed');
      report.failed += 1;
      deps.log?.('steam daily playtime send failed');
    }
  }
  return report;
}
