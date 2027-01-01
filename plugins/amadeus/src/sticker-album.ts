import { christmasDay } from './lab-christmas.js';
import { validateAnimatedSticker } from './animated-sticker.js';
import { lettering, type StickerOptions } from './sticker-render.js';
import { stickerLimit } from './mayuri-art.js';
import { sanitizeEntry } from './memory-store.js';
import { createHash, randomBytes } from 'node:crypto';
import { closeSync, existsSync, mkdirSync, openSync, readdirSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

type Draft = { source: Buffer; options: StickerOptions; stockDay?: string; embedded?: boolean };
export type StickerSource = 'member' | 'main' | 'okabe' | 'mayuri' | 'spontaneous';
type StickerInfo = { description: string; source: StickerSource };
type Entry = StickerInfo & { id: string; uses: number; lastUsed: number };
export type DetailedEntry = Entry & { added: number; animated: boolean; sizeBytes: number; hasDraft: boolean };
export type StickerCollection = { id: string; name: string; stickerIds: string[]; updatedAt: number; lastPublishedAt: number };
export type AlbumSummary = { key: string; label: string; isMain: boolean; count: number; file: string };
const validSources: readonly StickerSource[] = ['member', 'main', 'okabe', 'mayuri', 'spontaneous'];

export function albumSuffix(group: string): string {
  return createHash('sha256').update(group).digest('hex').slice(0, 16);
}

function isAnimatedHeader(header: Uint8Array | Buffer): boolean {
  const buf = Buffer.isBuffer(header) ? header : Buffer.from(header);
  return buf.length >= 9 && buf.toString('ascii', 0, 4) === 'VP8X' && !!(buf[8]! & 2);
}

export function discoverStickerAlbums(
  lifeFile: string,
  knownScopes: readonly { scope: string; label: string; isMain?: boolean }[],
): AlbumSummary[] {
  const dir = dirname(lifeFile);
  const prefix = basename(lifeFile) + '.stickers-';
  const suffixMap = new Map<string, { label: string; isMain: boolean; file: string }>();
  for (const item of knownScopes) {
    if (!item.scope.trim()) continue;
    const suffix = albumSuffix(item.scope);
    if (!suffixMap.has(suffix)) {
      suffixMap.set(suffix, { label: item.label, isMain: item.isMain === true, file: lifeFile + '.stickers-' + suffix + '.sqlite' });
    }
  }
  const files = existsSync(dir) ? readdirSync(dir) : [];
  for (const name of files) {
    if (!name.startsWith(prefix) || !name.endsWith('.sqlite')) continue;
    const suffix = name.slice(prefix.length, -'.sqlite'.length);
    if (!/^[0-9a-f]{16}$/u.test(suffix)) continue;
    if (!suffixMap.has(suffix)) {
      suffixMap.set(suffix, { label: '会话 ' + suffix.slice(0, 6), isMain: false, file: join(dir, name) });
    }
  }
  const results: AlbumSummary[] = [];
  for (const [key, info] of suffixMap) {
    const album = StickerAlbum.fromFile(info.file);
    const count = album.count();
    if (!info.isMain && count === 0 && !existsSync(info.file)) continue;
    results.push({ key, label: info.label, isMain: info.isMain, count, file: info.file });
  }
  results.sort((a, b) => Number(b.isMain) - Number(a.isMain) || b.count - a.count || a.key.localeCompare(b.key));
  return results;
}
export type FreshRequest = {
  action: 'fresh'; count?: number; animated?: boolean; period?: 'today' | 'recent' | 'any';
  ids?: readonly string[]; packName?: string; aside?: string; emoji?: string;
};
export const draftLimit = 16 * 1024 * 1024;
const capacity = 1000;
const packAndRevisions = 2 * stickerLimit(false);
const hour = 3_600_000;

function staticWebP(bytes: Buffer): boolean {
  if (
    !Buffer.isBuffer(bytes) ||
    bytes.length < 26 ||
    bytes.length > 100_000 ||
    bytes.toString('latin1', 0, 4) !== 'RIFF' ||
    bytes.readUInt32LE(4) !== bytes.length - 8 ||
    bytes.toString('latin1', 8, 12) !== 'WEBP'
  )
    return false;
  let image = false;
  let canvas: [number, number] | undefined;
  for (let offset = 12; offset < bytes.length;) {
    if (offset + 8 > bytes.length) return false;
    const kind = bytes.toString('latin1', offset, offset + 4);
    const size = bytes.readUInt32LE(offset + 4);
    const start = offset + 8;
    offset = start + size + (size & 1);
    if (offset > bytes.length || kind === 'ANIM' || kind === 'ANMF') return false;
    if (kind === 'VP8X') {
      if (start !== 20 || size !== 10 || bytes.readUInt8(start) & 2) return false;
      canvas = [bytes.readUIntLE(start + 4, 3) + 1, bytes.readUIntLE(start + 7, 3) + 1];
      continue;
    }
    let width, height;
    if (kind === 'VP8L') {
      if (size <= 5 || bytes[start] !== 0x2f) return false;
      const bits = bytes.readUInt32LE(start + 1);
      if (bits >>> 29) return false;
      width = (bits & 0x3fff) + 1;
      height = ((bits >>> 14) & 0x3fff) + 1;
    } else if (kind === 'VP8 ') {
      if (size <= 10 || bytes.readUIntBE(start + 3, 3) !== 0x9d012a) return false;
      width = bytes.readUInt16LE(start + 6) & 0x3fff;
      height = bytes.readUInt16LE(start + 8) & 0x3fff;
    } else continue;
    if (image || !width || !height || width > 512 || height > 512) return false;
    if (canvas && (canvas[0] !== width || canvas[1] !== height)) return false;
    image = true;
  }
  return image;
}

export class StickerAlbum {
  private readonly path: string;
  constructor(lifeFile: string, group: string) {
    if (!lifeFile || !group.trim()) throw Error('missing_album_scope');
    this.path = lifeFile + '.stickers-' + albumSuffix(group) + '.sqlite';
  }

  static fromFile(filePath: string): StickerAlbum {
    const album = Object.create(StickerAlbum.prototype) as StickerAlbum;
    (album as unknown as { path: string }).path = filePath;
    return album;
  }

  private write<T>(fn: (db: DatabaseSync) => T): T {
    mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 });
    closeSync(openSync(this.path, 'a', 0o600));
    const db = new DatabaseSync(this.path);
    try {
      db.exec(`
        PRAGMA busy_timeout=500;
        PRAGMA foreign_keys=ON;
        BEGIN IMMEDIATE;
        CREATE TABLE IF NOT EXISTS stickers(
          id TEXT PRIMARY KEY, bytes BLOB NOT NULL, description TEXT NOT NULL, source TEXT NOT NULL,
          added INTEGER NOT NULL, uses INTEGER DEFAULT 0, lastUsed INTEGER DEFAULT 0
        );
        CREATE TABLE IF NOT EXISTS drafts(
          id TEXT PRIMARY KEY REFERENCES stickers(id) ON DELETE CASCADE,
          source BLOB NOT NULL, options TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS reservations(kind TEXT, id TEXT, at INTEGER);
      `);
      const result = fn(db);
      db.exec('COMMIT');
      return result;
    } finally {
      db.close();
    }
  }

  save(bytes: Buffer, info: StickerInfo, now = Date.now(), draft?: Draft): string {
    return this.store(bytes, info, now, draft, 'save');
  }

  archive(bytes: Buffer, info: StickerInfo, draft?: Draft): string | undefined {
    return this.store(bytes, info, Date.now(), draft, 'archive');
  }

  async saveAnimated(bytes: Buffer, info: StickerInfo, now = Date.now(), draft?: Draft) {
    await validateAnimatedSticker(bytes);
    return this.store(bytes, info, now, draft, 'animated');
  }

  private store(bytes: Buffer, info: StickerInfo, now: number, draft: Draft | undefined, mode: 'save' | 'animated'): string;
  private store(bytes: Buffer, info: StickerInfo, now: number, draft: Draft | undefined, mode: 'archive'): string | undefined;
  private store(bytes: Buffer, info: StickerInfo, now: number, draft: Draft | undefined, mode: 'save' | 'archive' | 'animated') {
    if (mode !== 'animated' && !staticWebP(bytes)) throw Error('invalid_static_sticker');
    const safe = sanitizeEntry(info.description, 'public');
    if (!('text' in safe)) throw Error('invalid_sticker_description');
    const description = [...safe.text.replace(/[\p{C}\s]+/gu, ' ').trim()].slice(0, 100).join('');
    if (!description || !['member', 'main', 'okabe', 'mayuri', 'spontaneous'].includes(info.source))
      throw Error('invalid_sticker_info');
    const hash = createHash('sha256').update(bytes).digest('hex');
    const id = hash.slice(0, 8);
    const clean = draft && !draft.embedded && info.source !== 'member' && draft.source.length && draft.source.length <= draftLimit
      ? { source: draft.source, options: JSON.stringify({ ...lettering(draft.options), keepBackground: draft.options.keepBackground }) }
      : undefined;
    const interactive = clean && mode !== 'animated' && !draft?.stockDay && info.source !== 'spontaneous';
    return this.write((db) => {
      const old = db.prepare('SELECT bytes,source,description FROM stickers WHERE id=?').get(id);
      if (old && !bytes.equals(old.bytes as Uint8Array)) throw Error('sticker_id_collision');
      let quoted = false;
      if (mode === 'archive' && interactive && old?.source !== 'member') {
        const members = Number(db.prepare("SELECT count(*) n FROM stickers WHERE source='member'").get()!.n);
        if (members > capacity - packAndRevisions) {
          // Quotes must survive even when member saves leave no room in the visible album.
          db.exec(`CREATE TABLE IF NOT EXISTS quote_drafts(
            hash TEXT PRIMARY KEY, source BLOB NOT NULL, options TEXT NOT NULL, description TEXT NOT NULL
          )`);
          const prior = old && db.prepare('SELECT source,options FROM drafts WHERE id=?').get(id);
          db.prepare(`INSERT INTO quote_drafts(hash,source,options,description) VALUES(?,?,?,?)
            ON CONFLICT(hash) DO UPDATE SET rowid=excluded.rowid`)
            .run(hash, prior?.source ?? clean.source, prior?.options ?? clean.options, old?.description ?? description);
          db.prepare(`DELETE FROM quote_drafts WHERE rowid NOT IN (
            SELECT rowid FROM quote_drafts ORDER BY rowid DESC LIMIT ?
          )`).run(packAndRevisions);
          if (members >= capacity) return;
          quoted = true;
        }
      }
      const storeDraft = () => {
        if (!clean) return;
        if (quoted) db.prepare(`INSERT OR IGNORE INTO drafts(id,source,options)
          SELECT ?,source,options FROM quote_drafts WHERE hash=?`).run(id, hash);
        else db.prepare('INSERT OR IGNORE INTO drafts(id,source,options) VALUES(?,?,?)').run(id, clean.source, clean.options);
      };
      if (old) {
        if (info.source === 'member') {
          db.prepare("UPDATE stickers SET description=?,source='member',added=? WHERE id=?").run(
            description,
            now,
            id,
          );
        } else if (interactive && old.source !== 'member') {
          db.prepare(`UPDATE stickers SET rowid=(SELECT max(rowid)+1 FROM stickers),
            source=CASE WHEN source='spontaneous' THEN ? ELSE source END WHERE id=?`).run(info.source, id);
        }
        storeDraft();
        return id;
      }
      if (draft?.stockDay) {
        const field = draft.options.animated ? 'motion' : 'still';
        const result = db.prepare(`UPDATE stock SET ${field}=${field}+1
          WHERE day=? AND still+motion<target AND ${field}<(target+1)/2`).run(draft.stockDay);
        if (!result.changes) throw Error('stock_limit');
        db.prepare('INSERT INTO stock_sources(hash,id) VALUES(?,?)')
          .run(createHash('sha256').update(draft.source).digest('hex'), id);
      }
      const count = db.prepare('SELECT count(*) AS n FROM stickers').get()!;
      if (Number(count.n) >= capacity) {
        const evicted = db
          .prepare(
            `DELETE FROM stickers WHERE id=(
              SELECT id FROM stickers WHERE source!='member'
              ORDER BY source!='spontaneous',
                CASE WHEN rowid IN (
                  SELECT rowid FROM stickers WHERE source NOT IN ('member','spontaneous')
                  ORDER BY rowid DESC LIMIT ?
                ) THEN rowid ELSE 0 END,
                uses, max(added,lastUsed), rowid
              LIMIT 1
            )`,
          )
          .run(packAndRevisions);
        if (!evicted.changes) throw Error('sticker_album_full');
      }
      db.prepare('INSERT INTO stickers(id,bytes,description,source,added) VALUES(?,?,?,?,?)').run(
        id,
        bytes,
        description,
        info.source,
        now,
      );
      storeDraft();
      return id;
    });
  }

  draft(bytes: Buffer): (Draft & { description: string }) | undefined {
    const hash = createHash('sha256').update(bytes).digest('hex');
    return this.query(db => {
      if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name='drafts'").get()) return;
      let row = db.prepare(`SELECT d.source,d.options,s.description FROM drafts d JOIN stickers s USING(id)
        WHERE d.id=? AND s.bytes=?`).get(hash.slice(0, 8), bytes);
      if (!row && db.prepare("SELECT 1 FROM sqlite_master WHERE name='quote_drafts'").get())
        row = db.prepare('SELECT source,options,description FROM quote_drafts WHERE hash=?').get(hash);
      if (row) return { source: Buffer.from(row.source as Uint8Array), description: String(row.description),
        options: JSON.parse(String(row.options)) as StickerOptions };
    });
  }

  private entries(db: DatabaseSync, now?: number): Entry[] {
    const rows = db
      .prepare(
        `SELECT id,description,source,uses,lastUsed FROM stickers
      ORDER BY max(added,lastUsed) DESC, rowid DESC`,
      )
      .all() as Entry[];
    if (now === undefined) return rows;
    const recent = db.prepare("SELECT id,at FROM reservations WHERE kind='send' AND at>?").all(now - 24 * hour);
    if (recent.length >= 3 || recent.some((r) => Number(r.at) > now - 0.75 * hour)) return [];
    const cutoff = now - 12 * hour;
    return rows.filter(
      (row) =>
        (!row.uses || row.lastUsed <= cutoff) && !recent.some((r) => r.id === row.id && Number(r.at) > cutoff),
    );
  }

  private query<T>(fn: (db: DatabaseSync) => T): T | undefined {
    if (!existsSync(this.path)) return;
    const db = new DatabaseSync(this.path, { readOnly: true });
    try {
      db.exec('PRAGMA busy_timeout=500');
      if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name='stickers'").get()) return;
      return fn(db);
    } finally {
      db.close();
    }
  }

  list(limit = capacity): Entry[] {
    return (this.query((db) => this.entries(db)) ?? []).slice(0, Math.max(0, limit)).map((row) => ({ ...row }));
  }

  count(): number {
    return this.query((db) => Number(db.prepare('SELECT count(*) AS n FROM stickers').get()?.n ?? 0)) ?? 0;
  }

  listDetailed(): DetailedEntry[] {
    return this.query((db) => {
      const hasDraftsTable = !!db.prepare("SELECT 1 FROM sqlite_master WHERE name='drafts'").get();
      const sql = hasDraftsTable
        ? `SELECT s.id, s.description, s.source, s.added, s.uses, s.lastUsed,
             length(s.bytes) AS sizeBytes, substr(s.bytes, 13, 9) AS header,
             (d.id IS NOT NULL) AS hasDraft
           FROM stickers s LEFT JOIN drafts d ON d.id = s.id
           ORDER BY s.added DESC, s.rowid DESC`
        : `SELECT id, description, source, added, uses, lastUsed,
             length(bytes) AS sizeBytes, substr(bytes, 13, 9) AS header,
             0 AS hasDraft
           FROM stickers
           ORDER BY added DESC, rowid DESC`;
      return (db.prepare(sql).all() as Record<string, unknown>[]).map((row) => ({
        id: String(row.id),
        description: String(row.description),
        source: String(row.source) as StickerSource,
        added: Number(row.added),
        uses: Number(row.uses ?? 0),
        lastUsed: Number(row.lastUsed ?? 0),
        sizeBytes: Number(row.sizeBytes ?? 0),
        animated: isAnimatedHeader(row.header as Uint8Array),
        hasDraft: Boolean(row.hasDraft),
      }));
    }) ?? [];
  }

  update(id: string, patch: { description?: string; source?: StickerSource }): DetailedEntry | undefined {
    if (!/^[0-9a-f]{8}$/u.test(id)) throw Error('invalid_sticker_id');
    let nextDescription: string | undefined;
    if (patch.description !== undefined) {
      const safe = sanitizeEntry(patch.description, 'public');
      if (!('text' in safe)) throw Error('invalid_sticker_description');
      nextDescription = [...safe.text.replace(/[\p{C}\s]+/gu, ' ').trim()].slice(0, 100).join('');
      if (!nextDescription) throw Error('invalid_sticker_description');
    }
    if (patch.source !== undefined && !validSources.includes(patch.source)) {
      throw Error('invalid_sticker_info');
    }
    if (nextDescription === undefined && patch.source === undefined) throw Error('empty_update');
    return this.write((db) => {
      const existing = db.prepare('SELECT id, description, source FROM stickers WHERE id=?').get(id) as
        { id: string; description: string; source: StickerSource } | undefined;
      if (!existing) return undefined;
      db.prepare('UPDATE stickers SET description=?, source=? WHERE id=?').run(
        nextDescription ?? existing.description,
        patch.source ?? existing.source,
        id,
      );
      const hasDraftsTable = !!db.prepare("SELECT 1 FROM sqlite_master WHERE name='drafts'").get();
      const row = db.prepare(hasDraftsTable
        ? `SELECT s.id, s.description, s.source, s.added, s.uses, s.lastUsed,
             length(s.bytes) AS sizeBytes, substr(s.bytes, 13, 9) AS header,
             (d.id IS NOT NULL) AS hasDraft
           FROM stickers s LEFT JOIN drafts d ON d.id = s.id WHERE s.id=?`
        : `SELECT id, description, source, added, uses, lastUsed,
             length(bytes) AS sizeBytes, substr(bytes, 13, 9) AS header,
             0 AS hasDraft
           FROM stickers WHERE id=?`).get(id) as Record<string, unknown>;
      return {
        id: String(row.id),
        description: String(row.description),
        source: String(row.source) as StickerSource,
        added: Number(row.added),
        uses: Number(row.uses ?? 0),
        lastUsed: Number(row.lastUsed ?? 0),
        sizeBytes: Number(row.sizeBytes ?? 0),
        animated: isAnimatedHeader(row.header as Uint8Array),
        hasDraft: Boolean(row.hasDraft),
      };
    });
  }

  remove(ids: readonly string[]): string[] {
    const unique = [...new Set(ids)].filter((id) => /^[0-9a-f]{8}$/u.test(id));
    if (!unique.length) return [];
    return this.write((db) => {
      const del = db.prepare('DELETE FROM stickers WHERE id=?');
      const deleted: string[] = [];
      for (const id of unique) {
        if (del.run(id).changes) deleted.push(id);
      }
      if (deleted.length && db.prepare("SELECT 1 FROM sqlite_master WHERE name='collections'").get()) {
        const removed = new Set(deleted);
        const rows = db.prepare('SELECT id, stickerIds FROM collections').all() as { id: string; stickerIds: string }[];
        const updateCol = db.prepare('UPDATE collections SET stickerIds=? WHERE id=?');
        for (const row of rows) {
          const items = (JSON.parse(row.stickerIds) as string[]).filter((item) => !removed.has(item));
          updateCol.run(JSON.stringify(items), row.id);
        }
      }
      return deleted;
    });
  }

  listCollections(): StickerCollection[] {
    return this.query((db) => {
      if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name='collections'").get()) return [];
      const existing = new Set(
        (db.prepare('SELECT id FROM stickers').all() as { id: string }[]).map((row) => row.id),
      );
      return (db.prepare('SELECT id, name, stickerIds, updatedAt, lastPublishedAt FROM collections ORDER BY updatedAt DESC')
        .all() as Record<string, unknown>[]).map((row) => ({
          id: String(row.id),
          name: String(row.name),
          stickerIds: (JSON.parse(String(row.stickerIds)) as string[]).filter((sid) => existing.has(sid)),
          updatedAt: Number(row.updatedAt ?? 0),
          lastPublishedAt: Number(row.lastPublishedAt ?? 0),
        }));
    }) ?? [];
  }

  saveCollection(input: { id?: string; name: string; stickerIds: readonly string[] }, now = Date.now()): StickerCollection {
    const safe = sanitizeEntry(input.name, 'public');
    if (!('text' in safe)) throw Error('invalid_collection_name');
    const name = [...safe.text.replace(/[\p{C}\s]+/gu, ' ').trim()].slice(0, 32).join('');
    if ([...name].length < 2) throw Error('invalid_collection_name');
    const uniqueIds = [...new Set(input.stickerIds)].filter((sid) => /^[0-9a-f]{8}$/u.test(sid));
    if (!uniqueIds.length || uniqueIds.length > 30) throw Error('invalid_collection_stickers');
    const id = input.id && /^[0-9a-f]{12}$/u.test(input.id) ? input.id : randomBytes(6).toString('hex');
    return this.write((db) => {
      db.exec(`CREATE TABLE IF NOT EXISTS collections(
        id TEXT PRIMARY KEY, name TEXT NOT NULL, stickerIds TEXT NOT NULL,
        updatedAt INTEGER NOT NULL, lastPublishedAt INTEGER DEFAULT 0
      )`);
      const validIds = uniqueIds.filter((sid) => !!db.prepare('SELECT 1 FROM stickers WHERE id=?').get(sid));
      if (!validIds.length) throw Error('invalid_collection_stickers');
      const prev = db.prepare('SELECT lastPublishedAt FROM collections WHERE id=?').get(id) as { lastPublishedAt: number } | undefined;
      const lastPublishedAt = Number(prev?.lastPublishedAt ?? 0);
      db.prepare(`INSERT INTO collections(id, name, stickerIds, updatedAt, lastPublishedAt) VALUES(?,?,?,?,?)
        ON CONFLICT(id) DO UPDATE SET name=excluded.name, stickerIds=excluded.stickerIds, updatedAt=excluded.updatedAt`)
        .run(id, name, JSON.stringify(validIds), now, lastPublishedAt);
      return { id, name, stickerIds: validIds, updatedAt: now, lastPublishedAt };
    });
  }

  markCollectionPublished(id: string, now = Date.now()): void {
    if (!/^[0-9a-f]{12}$/u.test(id)) return;
    this.write((db) => {
      if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name='collections'").get()) return;
      db.prepare('UPDATE collections SET lastPublishedAt=? WHERE id=?').run(now, id);
    });
  }

  deleteCollection(id: string): boolean {
    if (!/^[0-9a-f]{12}$/u.test(id)) return false;
    return this.write((db) => {
      if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name='collections'").get()) return false;
      return !!db.prepare('DELETE FROM collections WHERE id=?').run(id).changes;
    });
  }

  available(now = Date.now()): Entry[] {
    return (this.query((db) => this.entries(db, now)) ?? []).map((row) => ({ ...row }));
  }

  take(id: string): Buffer | undefined {
    return this.query((db) => this.read(db, id));
  }

  private read(db: DatabaseSync, id: string): Buffer | undefined {
    const row = db.prepare('SELECT bytes FROM stickers WHERE id=?').get(id);
    if (row?.bytes instanceof Uint8Array) return Buffer.from(row.bytes);
  }

  reserve(id: string, now = Date.now()): Buffer | undefined {
    return this.write((db) => {
      if (!this.entries(db, now).some((row) => row.id === id)) return;
      const bytes = this.read(db, id);
      if (!bytes) return;
      db.prepare('DELETE FROM reservations WHERE at<=?').run(now - 24 * hour);
      db.prepare("INSERT INTO reservations VALUES('send',?,?)").run(id, now);
      return bytes;
    });
  }

  markUsed(ids: string | string[], now = Date.now()): void {
    this.write((db) => {
      const update = db.prepare('UPDATE stickers SET uses=uses+1,lastUsed=max(lastUsed,?) WHERE id=?');
      for (const id of typeof ids === 'string' ? [ids] : ids) update.run(now, id);
    });
  }

  dailyCards(day: string) {
    return this.query(db => {
      if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name='stock_sources'").get()) return [];
      const start = Date.parse(day + 'T00:00:00+08:00');
      return db.prepare(`SELECT description,bytes FROM stickers WHERE id IN (SELECT id FROM stock_sources)
        AND source='spontaneous' AND added>=? AND added<? ORDER BY added,stickers.rowid LIMIT 6`)
        .all(start, start + 24 * hour).map(row => ({
          description: String(row.description), bytes: Buffer.from(row.bytes as Uint8Array),
        }));
    }) ?? [];
  }

  shareStatus(key: string) {
    return this.query(db => {
      if (db.prepare("SELECT 1 FROM sqlite_master WHERE name='stock_shares'").get())
        return db.prepare('SELECT status FROM stock_shares WHERE day=?').get(key)?.status;
    });
  }

  // Claim before the first network send. An uncertain receipt must survive a restart.
  claimShare(key: string) {
    return this.write(db => {
      db.exec('CREATE TABLE IF NOT EXISTS stock_shares(day TEXT PRIMARY KEY,status TEXT NOT NULL)');
      return !!db.prepare("INSERT OR IGNORE INTO stock_shares VALUES(?, 'sending')").run(key).changes;
    });
  }

  recordShare(key: string, status: 'pack_sent' | 'complete') {
    this.write(db => db.prepare('UPDATE stock_shares SET status=? WHERE day=?').run(status, key));
  }

  // Reserve the session separately from individual image calls. An interrupted
  // series spends only the calls started, and a restart cannot replay the slot.
  beginStock(day: string, now: number, random = Math.random): boolean[] {
    return this.write(db => {
      db.exec(`CREATE TABLE IF NOT EXISTS stock(day TEXT PRIMARY KEY,target INTEGER,attempts INTEGER,nextAt INTEGER,
        still INTEGER DEFAULT 0,motion INTEGER DEFAULT 0);
        CREATE TABLE IF NOT EXISTS stock_sources(hash TEXT PRIMARY KEY,id TEXT REFERENCES stickers(id) ON DELETE CASCADE
          DEFERRABLE INITIALLY DEFERRED)`);
      const state = db.prepare('SELECT * FROM stock WHERE day=?').get(day);
      if (state && (Number(state.nextAt) > now || Number(state.attempts) >= Number(state.target) + 2 ||
          Number(state.motion) + Number(state.still) >= Number(state.target))) return [];
      const { n, members } = db.prepare("SELECT count(*) n,sum(source='member') members FROM stickers").get()!;
      if (Number(members) >= capacity) return [];
      const festive = day === christmasDay;
      const target = state ? Number(state.target) : festive ? 24 : Number(n) < 100 ? 12 + Math.floor(random() * 9)
        : (Number(n) < 300 ? 8 : 4) + Math.floor(random() * 5);
      db.prepare(`INSERT INTO stock(day,target,attempts,nextAt) VALUES(?,?,0,?) ON CONFLICT(day) DO UPDATE SET nextAt=excluded.nextAt`)
        .run(day, target, now + (festive ? 45 : 90) * 60_000);
      let motion = Number(state?.motion ?? 0);
      let still = Number(state?.still ?? 0);
      const count = Math.min(target - motion - still, target + 2 - Number(state?.attempts ?? 0), 2 + Math.floor(random() * 4));
      return Array.from({ length: count }, () => {
        const animated = motion === still ? random() < 0.5 : motion < still;
        if (animated) motion++;
        else still++;
        return animated;
      });
    });
  }

  spendStock(day: string): boolean {
    return this.write(db => !!db.prepare('UPDATE stock SET attempts=attempts+1 WHERE day=? AND attempts<target+2 AND still+motion<target').run(day).changes);
  }

  recentStock(): string[] {
    return this.query(db => db.prepare("SELECT description FROM stickers WHERE source='spontaneous' ORDER BY added DESC LIMIT 30")
      .all().map(row => String(row.description))) ?? [];
  }

  fresh(input: FreshRequest, now = Date.now()): string[] {
    const since = input.period === 'today' ? Math.floor((now + 8 * hour) / (24 * hour)) * 24 * hour - 8 * hour
      : input.period === 'any' ? 0 : now - 7 * 24 * hour;
    return this.query(db => db.prepare(`SELECT id,substr(bytes,13,9) header FROM stickers
      WHERE added>=?
      AND (source!='member' OR ?=1) ORDER BY uses>0, random()`)
      .all(since, Number(input.period === 'any'))
      .filter(row => {
        const header = Buffer.from(row.header as Uint8Array);
        return input.animated === undefined ||
          (header.toString('ascii', 0, 4) === 'VP8X' && !!(header[8]! & 2)) === input.animated;
      }).slice(0, input.count ?? 1).map(row => String(row.id))) ?? [];
  }
}
