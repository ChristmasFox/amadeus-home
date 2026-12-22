import { allowsLabAutomation } from '@agent/identity';
import { copyFileSync, existsSync, mkdirSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { createRequire } from 'node:module';
import type { StoredPresence } from './domain.js';

type Row = Record<string, unknown>;
interface Statement { run(...args: unknown[]): unknown; get(...args: unknown[]): Row | undefined; all(...args: unknown[]): Row[] }
interface Database { exec(sql: string): void; prepare(sql: string): Statement; close(): void }

const require = createRequire(import.meta.url);
const { DatabaseSync } = require('node:sqlite') as { DatabaseSync: new (path: string) => Database };

export interface SteamLink {
  /** Stable key of the WhatsApp sender, from the host's trusted sender metadata (never message text). */
  senderKey: string;
  steamId: string;
  personaName: string;
  personId?: string;
  /** Default on: a linked account is announced until the owner of the account turns it off. */
  broadcast: boolean;
  linkedAt: number;
}

/** A play session that was just closed by an observation. `gap` (outage / long silence) and restarts are not real stops. */
export interface ClosedPlay {
  appId: string;
  gameName?: string;
  startedAt: number;
  endedAt: number;
  reason: 'stopped' | 'switched' | 'gap';
}

export interface GroupSettings {
  groupId: string;
  enabled: boolean;
}

/** The old schema allowed one account per sender (sender_key was the primary key); copy the file aside before changing it. */
function backUpBeforeMigration(filename: string): void {
  if (!existsSync(filename)) return;
  let old = false;
  try {
    const probe = new DatabaseSync(filename);
    old = /sender_key\s+TEXT\s+PRIMARY\s+KEY/iu.test(String(probe.prepare(`SELECT sql FROM sqlite_master WHERE name = 'steam_links'`).get()?.sql ?? ''));
    if (old) probe.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    probe.close();
  } catch { return; }
  if (!old) return;
  const dir = join(dirname(filename), 'backups');
  mkdirSync(dir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[-:]/gu, '').replace(/\..*/u, '');
  copyFileSync(filename, join(dir, `${basename(filename)}.before-multi-account-${stamp}`));
}

/**
 * Steam state (links, group switches, the presence ledger and the announcement log). Account links are mirrored into
 * the identity store's external_accounts when the sender is a known person, but this database is what the poller reads.
 */
export class SteamStore {
  private readonly db: Database;

  constructor(filename = ':memory:') {
    if (filename !== ':memory:') mkdirSync(dirname(filename), { recursive: true });
    if (filename !== ':memory:') backUpBeforeMigration(filename);
    this.db = new DatabaseSync(filename);
    this.migrateSingleAccountSchema();
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS steam_links (
        steam_id TEXT PRIMARY KEY,
        sender_key TEXT NOT NULL,
        persona_name TEXT NOT NULL,
        person_id TEXT,
        broadcast INTEGER NOT NULL DEFAULT 1,
        linked_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_steam_links_sender ON steam_links(sender_key);
      CREATE INDEX IF NOT EXISTS idx_steam_links_person ON steam_links(person_id);
      CREATE TABLE IF NOT EXISTS steam_group_members (
        group_id TEXT NOT NULL,
        sender_key TEXT NOT NULL,
        PRIMARY KEY (group_id, sender_key)
      );
      CREATE TABLE IF NOT EXISTS steam_group_settings (
        group_id TEXT PRIMARY KEY,
        enabled INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS steam_presence (
        steam_id TEXT PRIMARY KEY,
        record TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS steam_play_sessions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        steam_id TEXT NOT NULL,
        app_id TEXT NOT NULL,
        game_name TEXT,
        started_at INTEGER NOT NULL,
        ended_at INTEGER,
        last_seen INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_steam_play_steam ON steam_play_sessions(steam_id, started_at);
      CREATE TABLE IF NOT EXISTS steam_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS steam_achievement_state (
        steam_id TEXT NOT NULL,
        app_id TEXT NOT NULL,
        unlocked TEXT NOT NULL,
        PRIMARY KEY (steam_id, app_id)
      );
      CREATE TABLE IF NOT EXISTS steam_announcements (
        idempotency_key TEXT PRIMARY KEY,
        group_id TEXT NOT NULL,
        sent_at INTEGER NOT NULL,
        outcome TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_steam_announcements_group ON steam_announcements(group_id, sent_at);
    `);
    this.db.prepare(`INSERT OR IGNORE INTO steam_meta (key, value) VALUES ('play_tracking_started_at', ?)`).run(String(Date.now()));
  }

  /** One-time upgrade from "one account per sender" to many accounts per person; rows and group lists are kept as they are. */
  private migrateSingleAccountSchema(): void {
    const sql = String(this.db.prepare(`SELECT sql FROM sqlite_master WHERE name = 'steam_links'`).get()?.sql ?? '');
    if (!/sender_key\s+TEXT\s+PRIMARY\s+KEY/iu.test(sql)) return;
    this.db.exec(`
      PRAGMA foreign_keys = OFF;
      BEGIN IMMEDIATE;
      ALTER TABLE steam_links RENAME TO steam_links_old;
      ALTER TABLE steam_group_members RENAME TO steam_group_members_old;
      CREATE TABLE steam_links (
        steam_id TEXT PRIMARY KEY,
        sender_key TEXT NOT NULL,
        persona_name TEXT NOT NULL,
        person_id TEXT,
        broadcast INTEGER NOT NULL DEFAULT 1,
        linked_at INTEGER NOT NULL
      );
      INSERT INTO steam_links (steam_id, sender_key, persona_name, person_id, broadcast, linked_at)
        SELECT steam_id, sender_key, persona_name, person_id, broadcast, linked_at FROM steam_links_old;
      CREATE TABLE steam_group_members (group_id TEXT NOT NULL, sender_key TEXT NOT NULL, PRIMARY KEY (group_id, sender_key));
      INSERT INTO steam_group_members (group_id, sender_key) SELECT group_id, sender_key FROM steam_group_members_old;
      DROP TABLE steam_group_members_old;
      DROP TABLE steam_links_old;
      COMMIT;
      PRAGMA foreign_keys = ON;
    `);
  }

  close(): void { this.db.close(); }

  private linkFrom(row: Row): SteamLink {
    return {
      senderKey: String(row.sender_key), steamId: String(row.steam_id), personaName: String(row.persona_name),
      ...(typeof row.person_id === 'string' ? { personId: row.person_id } : {}),
      broadcast: row.broadcast === 1, linkedAt: Number(row.linked_at),
    };
  }

  /** Adds an account (never replaces another one). A SteamID held under a different sender key is a conflict. */
  link(input: { senderKey: string; steamId: string; personaName: string; personId?: string; now: number }): { status: 'linked' | 'conflict'; link?: SteamLink } {
    const holder = this.linkBySteamId(input.steamId);
    if (holder && holder.senderKey !== input.senderKey) return { status: 'conflict' };
    this.db.prepare(`INSERT INTO steam_links (steam_id, sender_key, persona_name, person_id, broadcast, linked_at) VALUES (?, ?, ?, ?, 1, ?)
      ON CONFLICT(steam_id) DO UPDATE SET persona_name = excluded.persona_name, person_id = COALESCE(excluded.person_id, steam_links.person_id)`)
      .run(input.steamId, input.senderKey, input.personaName, input.personId ?? null, input.now);
    return { status: 'linked', link: this.linkBySteamId(input.steamId)! };
  }

  /** Removes one account, or every account of the sender when no SteamID is given. Returns how many were removed. */
  unlink(senderKey: string, steamId?: string): number {
    const links = this.linksBySender(senderKey).filter((link) => !steamId || link.steamId === steamId);
    for (const link of links) {
      this.db.prepare('DELETE FROM steam_links WHERE steam_id = ?').run(link.steamId);
      this.db.prepare('DELETE FROM steam_presence WHERE steam_id = ?').run(link.steamId);
      this.db.prepare('DELETE FROM steam_achievement_state WHERE steam_id = ?').run(link.steamId);
      this.db.prepare('DELETE FROM steam_play_sessions WHERE steam_id = ?').run(link.steamId);
    }
    if (links.length && this.linksBySender(senderKey).length === 0) this.db.prepare('DELETE FROM steam_group_members WHERE sender_key = ?').run(senderKey);
    return links.length;
  }

  linksBySender(senderKey: string): SteamLink[] {
    return this.db.prepare('SELECT * FROM steam_links WHERE sender_key = ? ORDER BY linked_at, steam_id').all(senderKey).map((row) => this.linkFrom(row));
  }

  /** Accounts whose play time is recorded: announcements on and enrolled in some group. */
  trackedLinks(): SteamLink[] {
    return this.db.prepare(`SELECT DISTINCT l.* FROM steam_links l JOIN steam_group_members m ON m.sender_key = l.sender_key WHERE l.broadcast = 1 ORDER BY l.linked_at, l.steam_id`).all().map((row) => this.linkFrom(row));
  }

  linksByPerson(personId: string): SteamLink[] {
    return this.db.prepare('SELECT * FROM steam_links WHERE person_id = ? ORDER BY linked_at, steam_id').all(personId).map((row) => this.linkFrom(row));
  }

  linkBySteamId(steamId: string): SteamLink | undefined {
    const row = this.db.prepare('SELECT * FROM steam_links WHERE steam_id = ?').get(steamId);
    return row ? this.linkFrom(row) : undefined;
  }

  setBroadcast(steamId: string, enabled: boolean): boolean {
    const changed = this.db.prepare('UPDATE steam_links SET broadcast = ? WHERE steam_id = ?').run(enabled ? 1 : 0, steamId) as { changes?: number };
    return (changed.changes ?? 0) > 0;
  }

  enroll(groupId: string, senderKey: string): void {
    this.db.prepare('INSERT OR IGNORE INTO steam_group_members (group_id, sender_key) VALUES (?, ?)').run(groupId, senderKey);
  }

  leaveGroup(groupId: string, senderKey: string): void {
    this.db.prepare('DELETE FROM steam_group_members WHERE group_id = ? AND sender_key = ?').run(groupId, senderKey);
  }

  setGroup(groupId: string, enabled: boolean): void {
    this.db.prepare('INSERT INTO steam_group_settings (group_id, enabled) VALUES (?, ?) ON CONFLICT(group_id) DO UPDATE SET enabled = excluded.enabled').run(groupId, enabled ? 1 : 0);
  }

  groupEnabled(groupId: string): boolean {
    // No row means the default: announcements are on until the owner switches the group off.
    return allowsLabAutomation(groupId) && this.db.prepare('SELECT enabled FROM steam_group_settings WHERE group_id = ?').get(groupId)?.enabled !== 0;
  }

  /**
   * Enrols every linked person of `personIds` in the group, except those who switched their own announcements off.
   * Returns how many were newly added.
   */
  enrollPeople(groupId: string, personIds: string[]): number {
    let added = 0;
    for (const personId of new Set(personIds)) {
      for (const row of this.db.prepare('SELECT DISTINCT sender_key FROM steam_links WHERE person_id = ? AND broadcast = 1').all(personId)) {
        const changed = this.db.prepare('INSERT OR IGNORE INTO steam_group_members (group_id, sender_key) VALUES (?, ?)').run(groupId, String(row.sender_key)) as { changes?: number };
        added += changed.changes ?? 0;
      }
    }
    return added;
  }

  /** How many accounts the same person (or, without a person, the same sender) has linked. */
  accountCount(link: SteamLink): number {
    return link.personId ? this.linksByPerson(link.personId).length : this.linksBySender(link.senderKey).length;
  }

  enabledGroups(): GroupSettings[] {
    return this.db.prepare('SELECT group_id, enabled FROM steam_group_settings WHERE enabled = 1 ORDER BY group_id').all().filter(row => allowsLabAutomation(String(row.group_id))).map((row) => ({ groupId: String(row.group_id), enabled: true }));
  }

  /** Groups with at least one enrolled member whose announcements are on (a group the owner switched off is left out). */
  activeGroups(): string[] {
    return this.db.prepare(`SELECT DISTINCT m.group_id FROM steam_group_members m LEFT JOIN steam_group_settings g ON g.group_id = m.group_id WHERE COALESCE(g.enabled, 1) = 1 ORDER BY m.group_id`).all().map((row) => String(row.group_id)).filter(allowsLabAutomation);
  }

  /** Links announced in a group: enrolled in it and not switched off by their owner. */
  broadcastMembers(groupId: string): SteamLink[] {
    return this.db.prepare(`SELECT l.* FROM steam_links l JOIN steam_group_members m ON m.sender_key = l.sender_key WHERE m.group_id = ? AND l.broadcast = 1 ORDER BY l.linked_at`)
      .all(groupId).map((row) => this.linkFrom(row));
  }

  groupsOf(senderKey: string): string[] {
    return this.db.prepare('SELECT group_id FROM steam_group_members WHERE sender_key = ?').all(senderKey).map((row) => String(row.group_id));
  }

  /** Every SteamID that some enabled group may announce: what the poller needs to watch. */
  watchedSteamIds(): string[] {
    return this.db.prepare(`SELECT DISTINCT l.steam_id FROM steam_links l JOIN steam_group_members m ON m.sender_key = l.sender_key
      LEFT JOIN steam_group_settings g ON g.group_id = m.group_id WHERE l.broadcast = 1 AND COALESCE(g.enabled, 1) = 1`).all().map((row) => String(row.steam_id));
  }

  presence(steamId: string): StoredPresence | undefined {
    const row = this.db.prepare('SELECT record FROM steam_presence WHERE steam_id = ?').get(steamId);
    if (!row) return undefined;
    try { return JSON.parse(String(row.record)) as StoredPresence; } catch { return undefined; }
  }

  savePresence(steamId: string, record: StoredPresence): void {
    this.db.prepare('INSERT INTO steam_presence (steam_id, record) VALUES (?, ?) ON CONFLICT(steam_id) DO UPDATE SET record = excluded.record').run(steamId, JSON.stringify(record));
  }

  /** When play-time tracking began: nothing before this moment can be reported. */
  playTrackingStartedAt(): number {
    return Number(this.db.prepare(`SELECT value FROM steam_meta WHERE key = 'play_tracking_started_at'`).get()?.value ?? Date.now());
  }

  /**
   * Maintains one play session per account from the one-minute observations: the same game keeps extending the open
   * session, a different game or leaving a game closes it. A long gap with no observation (outage, restart) closes the
   * session at the last time it was actually seen, never later.
   */
  recordPlay(steamId: string, game: { appId: string; name?: string } | undefined, now: number, options: { startHint?: number; gapMs?: number } = {}): { closed?: ClosedPlay } {
    const gapMs = options.gapMs ?? 5 * 60_000;
    const open = this.db.prepare('SELECT id, app_id, game_name, started_at, last_seen FROM steam_play_sessions WHERE steam_id = ? AND ended_at IS NULL ORDER BY id DESC LIMIT 1').get(steamId);
    let closed: ClosedPlay | undefined;
    if (open) {
      const stale = now - Number(open.last_seen) > gapMs;
      if (!stale && game && String(open.app_id) === game.appId) {
        this.db.prepare('UPDATE steam_play_sessions SET last_seen = ?, game_name = COALESCE(?, game_name) WHERE id = ?').run(now, game.name ?? null, open.id);
        return {};
      }
      const endedAt = stale ? Number(open.last_seen) : now;
      this.db.prepare('UPDATE steam_play_sessions SET ended_at = ? WHERE id = ?').run(endedAt, open.id);
      closed = {
        appId: String(open.app_id), ...(typeof open.game_name === 'string' ? { gameName: open.game_name } : {}),
        startedAt: Number(open.started_at), endedAt,
        // Only a session that ended in what we saw is a real stop; an outage or restart is not.
        reason: stale ? 'gap' : game ? 'switched' : 'stopped',
      };
    }
    if (!game) return closed ? { closed } : {};
    // The hint (when the poller last saw this play begin) only backdates a first-ever sighting, never across a recorded gap.
    const covered = options.startHint !== undefined && Number(this.db.prepare('SELECT COUNT(*) AS n FROM steam_play_sessions WHERE steam_id = ? AND last_seen >= ?').get(steamId, options.startHint)?.n ?? 0) > 0;
    const started = options.startHint !== undefined && !covered && options.startHint <= now && now - options.startHint < 24 * 3_600_000 ? options.startHint : now;
    this.db.prepare('INSERT INTO steam_play_sessions (steam_id, app_id, game_name, started_at, ended_at, last_seen) VALUES (?, ?, ?, ?, NULL, ?)').run(steamId, game.appId, game.name ?? null, started, now);
    return closed ? { closed } : {};
  }

  /** At service start: sessions left open by the previous run end at the last moment they were seen. */
  closeStalePlaySessions(): number {
    const changed = this.db.prepare('UPDATE steam_play_sessions SET ended_at = last_seen WHERE ended_at IS NULL').run() as { changes?: number };
    return changed.changes ?? 0;
  }

  /** Sessions of these accounts that overlap [from, to); an open session counts up to its last sighting (or `now` when fresh). */
  playSessions(steamIds: string[], from: number, to: number, now: number, gapMs = 5 * 60_000): Array<{ steamId: string; appId: string; gameName?: string; start: number; end: number }> {
    if (!steamIds.length) return [];
    const marks = steamIds.map(() => '?').join(',');
    const rows = this.db.prepare(`SELECT steam_id, app_id, game_name, started_at, ended_at, last_seen FROM steam_play_sessions WHERE steam_id IN (${marks}) AND started_at < ? AND COALESCE(ended_at, ?) > ? ORDER BY started_at`)
      .all(...steamIds, to, to, from);
    return rows.map((row) => {
      const lastSeen = Number(row.last_seen);
      const end = row.ended_at !== null && row.ended_at !== undefined ? Number(row.ended_at) : now - lastSeen <= gapMs ? now : lastSeen;
      return { steamId: String(row.steam_id), appId: String(row.app_id), ...(typeof row.game_name === 'string' ? { gameName: row.game_name } : {}), start: Number(row.started_at), end };
    });
  }

  /** The unlocked achievements last seen for this account in this game; undefined means no baseline yet. */
  achievementBaseline(steamId: string, appId: string): string[] | undefined {
    const row = this.db.prepare('SELECT unlocked FROM steam_achievement_state WHERE steam_id = ? AND app_id = ?').get(steamId, appId);
    if (!row) return undefined;
    try { const parsed = JSON.parse(String(row.unlocked)) as unknown; return Array.isArray(parsed) ? parsed.filter((name): name is string => typeof name === 'string') : undefined; } catch { return undefined; }
  }

  saveAchievementBaseline(steamId: string, appId: string, unlocked: string[]): void {
    this.db.prepare('INSERT INTO steam_achievement_state (steam_id, app_id, unlocked) VALUES (?, ?, ?) ON CONFLICT(steam_id, app_id) DO UPDATE SET unlocked = excluded.unlocked').run(steamId, appId, JSON.stringify(unlocked));
  }

  announcedInLastHour(groupId: string, now: number): number {
    const row = this.db.prepare(`SELECT COUNT(*) AS n FROM steam_announcements WHERE group_id = ? AND outcome = 'sent' AND sent_at > ?`).get(groupId, now - 3_600_000);
    return Number(row?.n ?? 0);
  }

  alreadyAnnounced(key: string): boolean {
    return this.db.prepare('SELECT 1 AS x FROM steam_announcements WHERE idempotency_key = ?').get(key) !== undefined;
  }

  recordAnnouncement(key: string, groupId: string, now: number, outcome: 'sent' | 'compose_failed' | 'send_failed' | 'skipped'): void {
    this.db.prepare('INSERT OR REPLACE INTO steam_announcements (idempotency_key, group_id, sent_at, outcome) VALUES (?, ?, ?, ?)').run(key, groupId, now, outcome);
  }
}
