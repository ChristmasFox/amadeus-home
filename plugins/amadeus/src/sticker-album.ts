import { validateAnimatedSticker } from './animated-sticker.js';
import type { StickerOptions } from './sticker-render.js';
import { sanitizeEntry } from './memory-store.js';
import { createHash } from 'node:crypto';
import { closeSync, existsSync, mkdirSync, openSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

type Draft = { source: Buffer; options: StickerOptions };
type StickerInfo = { description: string; source: 'member' | 'main' | 'okabe' | 'mayuri' | 'spontaneous' };
type Entry = StickerInfo & { id: string; uses: number; lastUsed: number };
const capacity = 120;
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
    const suffix = createHash('sha256').update(group).digest('hex').slice(0, 16);
    this.path = lifeFile + '.stickers-' + suffix + '.sqlite';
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
    if (!staticWebP(bytes)) throw Error('invalid_static_sticker');
    return this.store(bytes, info, now, draft);
  }

  async saveAnimated(bytes: Buffer, info: StickerInfo, now = Date.now(), draft?: Draft) {
    await validateAnimatedSticker(bytes);
    return this.store(bytes, info, now, draft);
  }

  private store(bytes: Buffer, info: StickerInfo, now: number, draft?: Draft) {
    const safe = sanitizeEntry(info.description, 'public');
    if (!('text' in safe)) throw Error('invalid_sticker_description');
    const description = [...safe.text.replace(/[\p{C}\s]+/gu, ' ').trim()].slice(0, 100).join('');
    if (!description || !['member', 'main', 'okabe', 'mayuri', 'spontaneous'].includes(info.source))
      throw Error('invalid_sticker_info');
    const id = createHash('sha256').update(bytes).digest('hex').slice(0, 8);
    return this.write((db) => {
      const storeDraft = () => {
        if (!draft || info.source === 'member' || !draft.source.length || draft.source.length > 16 * 1024 * 1024) return;
        const { text, color, style, layout, keepBackground } = draft.options;
        db.prepare('INSERT OR IGNORE INTO drafts(id,source,options) VALUES(?,?,?)')
          .run(id, draft.source, JSON.stringify({ text, color, style, layout, keepBackground }));
      };
      const old = db.prepare('SELECT bytes FROM stickers WHERE id=?').get(id);
      if (old) {
        if (!bytes.equals(old.bytes as Uint8Array)) throw Error('sticker_id_collision');
        if (info.source === 'member') {
          db.prepare("UPDATE stickers SET description=?,source='member',added=? WHERE id=?").run(
            description,
            now,
            id,
          );
        }
        storeDraft();
        return id;
      }
      const count = db.prepare('SELECT count(*) AS n FROM stickers').get()!;
      if (Number(count.n) >= capacity) {
        const evicted = db
          .prepare(
            `DELETE FROM stickers WHERE id=(
          SELECT id FROM stickers WHERE source!='member' ORDER BY uses, max(added,lastUsed), rowid LIMIT 1
        )`,
          )
          .run();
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
    const id = createHash('sha256').update(bytes).digest('hex').slice(0, 8);
    return this.query(db => {
      if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name='drafts'").get()) return;
      const row = db.prepare(`SELECT d.source,d.options,s.description FROM drafts d JOIN stickers s USING(id)
        WHERE d.id=? AND s.bytes=?`).get(id, bytes);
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

  markUsed(id: string, now = Date.now()): void {
    this.write((db) => {
      db.prepare('UPDATE stickers SET uses=uses+1,lastUsed=max(lastUsed,?) WHERE id=?').run(now, id);
    });
  }

  claimCreation(now = Date.now()): boolean {
    return this.write((db) => {
      db.prepare('DELETE FROM reservations WHERE at<=?').run(now - 24 * hour);
      if (db.prepare("SELECT 1 FROM reservations WHERE kind='create' AND at>?").get(now - 12 * hour)) return false;
      db.prepare("INSERT INTO reservations VALUES('create',NULL,?)").run(now);
      return true;
    });
  }
}
