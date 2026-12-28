import { createHash, randomBytes } from 'node:crypto';
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const VALID_SOURCES = ['member', 'main', 'okabe', 'mayuri', 'spontaneous'];
const CAPACITY = 1000;
const PACK_AND_REVISIONS = 18;

export function albumSuffix(group) {
  return createHash('sha256').update(group).digest('hex').slice(0, 16);
}

export function isAnimatedHeader(header) {
  if (!header) return false;
  const buf = Buffer.isBuffer(header) ? header : Buffer.from(header);
  return buf.length >= 9 && buf.toString('ascii', 0, 4) === 'VP8X' && !!(buf[8] & 2);
}

export function sanitizeDescription(raw, maxLen = 100) {
  if (typeof raw !== 'string') return '';
  const cleaned = raw.replace(/[\p{C}\s]+/gu, ' ').trim();
  if (!cleaned || /[<>/\\{}]|https?:|NO_REPLY|HEARTBEAT_OK/iu.test(cleaned)) return '';
  return [...cleaned].slice(0, maxLen).join('');
}

export function readMainGroup(targetFile) {
  try {
    const raw = readFileSync(targetFile, 'utf8').trim();
    return /@g\.us$/u.test(raw) ? raw : undefined;
  } catch {
    return undefined;
  }
}

export function readOwnerDigits(ownerFile) {
  try {
    const raw = readFileSync(ownerFile, 'utf8').trim();
    const digits = raw.replace(/\D+/g, '');
    return /^[1-9]\d{6,14}$/u.test(digits) ? digits : undefined;
  } catch {
    return undefined;
  }
}

export class WorkshopAlbum {
  constructor(filePath) {
    this.path = filePath;
  }

  query(fn) {
    if (!existsSync(this.path)) return undefined;
    const db = new DatabaseSync(this.path, { readOnly: true });
    try {
      db.exec('PRAGMA busy_timeout=5000');
      if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name='stickers'").get()) return undefined;
      return fn(db);
    } finally {
      db.close();
    }
  }

  write(fn) {
    mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 });
    closeSync(openSync(this.path, 'a', 0o600));
    const db = new DatabaseSync(this.path);
    try {
      db.exec(`
        PRAGMA busy_timeout=5000;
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
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch {}
      throw err;
    } finally {
      db.close();
    }
  }

  count() {
    return this.query((db) => Number(db.prepare('SELECT count(*) AS n FROM stickers').get()?.n ?? 0)) ?? 0;
  }

  take(id) {
    if (!/^[0-9a-f]{8}$/u.test(id)) return undefined;
    return this.query((db) => {
      const row = db.prepare('SELECT bytes FROM stickers WHERE id=?').get(id);
      if (row?.bytes instanceof Uint8Array) return Buffer.from(row.bytes);
      return undefined;
    });
  }

  listDetailed() {
    return this.query((db) => {
      const hasDrafts = !!db.prepare("SELECT 1 FROM sqlite_master WHERE name='drafts'").get();
      const sql = hasDrafts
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
      return db.prepare(sql).all().map((row) => ({
        id: String(row.id),
        description: String(row.description),
        source: String(row.source),
        added: Number(row.added),
        uses: Number(row.uses ?? 0),
        lastUsed: Number(row.lastUsed ?? 0),
        sizeBytes: Number(row.sizeBytes ?? 0),
        animated: isAnimatedHeader(row.header),
        hasDraft: Boolean(row.hasDraft),
      }));
    }) ?? [];
  }

  save(bytes, info, now = Date.now()) {
    const description = sanitizeDescription(info.description, 100);
    if (!description || !VALID_SOURCES.includes(info.source)) throw Error('invalid_sticker_info');
    const hash = createHash('sha256').update(bytes).digest('hex');
    const id = hash.slice(0, 8);
    return this.write((db) => {
      const old = db.prepare('SELECT bytes FROM stickers WHERE id=?').get(id);
      if (old) {
        if (!bytes.equals(old.bytes)) throw Error('sticker_id_collision');
        db.prepare('UPDATE stickers SET description=?, source=?, added=? WHERE id=?').run(
          description, info.source, now, id,
        );
        return id;
      }
      const total = Number(db.prepare('SELECT count(*) AS n FROM stickers').get()?.n ?? 0);
      if (total >= CAPACITY) {
        const evicted = db.prepare(`DELETE FROM stickers WHERE id=(
          SELECT id FROM stickers WHERE source!='member'
          ORDER BY source!='spontaneous',
            CASE WHEN rowid IN (
              SELECT rowid FROM stickers WHERE source NOT IN ('member','spontaneous')
              ORDER BY rowid DESC LIMIT ?
            ) THEN rowid ELSE 0 END,
            uses, max(added,lastUsed), rowid
          LIMIT 1
        )`).run(PACK_AND_REVISIONS);
        if (!evicted.changes) throw Error('sticker_album_full');
      }
      db.prepare('INSERT INTO stickers(id, bytes, description, source, added) VALUES(?,?,?,?,?)').run(
        id, bytes, description, info.source, now,
      );
      return id;
    });
  }

  update(id, patch) {
    if (!/^[0-9a-f]{8}$/u.test(id)) throw Error('invalid_sticker_id');
    const nextDesc = patch.description !== undefined ? sanitizeDescription(patch.description, 100) : undefined;
    if (patch.description !== undefined && !nextDesc) throw Error('invalid_sticker_description');
    if (patch.source !== undefined && !VALID_SOURCES.includes(patch.source)) throw Error('invalid_sticker_info');
    if (nextDesc === undefined && patch.source === undefined) throw Error('empty_update');
    return this.write((db) => {
      const existing = db.prepare('SELECT id, description, source FROM stickers WHERE id=?').get(id);
      if (!existing) return undefined;
      db.prepare('UPDATE stickers SET description=?, source=? WHERE id=?').run(
        nextDesc ?? existing.description,
        patch.source ?? existing.source,
        id,
      );
      const row = db.prepare(`SELECT id, description, source, added, uses, lastUsed,
        length(bytes) AS sizeBytes, substr(bytes, 13, 9) AS header FROM stickers WHERE id=?`).get(id);
      return {
        id: String(row.id),
        description: String(row.description),
        source: String(row.source),
        added: Number(row.added),
        uses: Number(row.uses ?? 0),
        lastUsed: Number(row.lastUsed ?? 0),
        sizeBytes: Number(row.sizeBytes ?? 0),
        animated: isAnimatedHeader(row.header),
        hasDraft: false,
      };
    });
  }

  remove(ids) {
    const unique = [...new Set(ids)].filter((id) => /^[0-9a-f]{8}$/u.test(id));
    if (!unique.length) return [];
    return this.write((db) => {
      const del = db.prepare('DELETE FROM stickers WHERE id=?');
      const deleted = [];
      for (const id of unique) {
        if (del.run(id).changes) deleted.push(id);
      }
      if (deleted.length && db.prepare("SELECT 1 FROM sqlite_master WHERE name='collections'").get()) {
        const removed = new Set(deleted);
        const rows = db.prepare('SELECT id, stickerIds FROM collections').all();
        const upd = db.prepare('UPDATE collections SET stickerIds=? WHERE id=?');
        for (const row of rows) {
          const items = JSON.parse(row.stickerIds).filter((sid) => !removed.has(sid));
          upd.run(JSON.stringify(items), row.id);
        }
      }
      return deleted;
    });
  }

  listCollections() {
    return this.query((db) => {
      if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name='collections'").get()) return [];
      const existing = new Set(db.prepare('SELECT id FROM stickers').all().map((r) => String(r.id)));
      return db.prepare('SELECT id, name, stickerIds, updatedAt, lastPublishedAt FROM collections ORDER BY updatedAt DESC')
        .all()
        .map((row) => ({
          id: String(row.id),
          name: String(row.name),
          stickerIds: JSON.parse(String(row.stickerIds)).filter((sid) => existing.has(sid)),
          updatedAt: Number(row.updatedAt ?? 0),
          lastPublishedAt: Number(row.lastPublishedAt ?? 0),
        }));
    }) ?? [];
  }

  saveCollection(input, now = Date.now()) {
    const name = sanitizeDescription(input.name, 20);
    if ([...name].length < 2) throw Error('invalid_collection_name');
    const uniqueIds = [...new Set(input.stickerIds || [])].filter((sid) => /^[0-9a-f]{8}$/u.test(sid));
    if (!uniqueIds.length || uniqueIds.length > 30) throw Error('invalid_collection_stickers');
    const id = input.id && /^[0-9a-f]{12}$/u.test(input.id) ? input.id : randomBytes(6).toString('hex');
    return this.write((db) => {
      db.exec(`CREATE TABLE IF NOT EXISTS collections(
        id TEXT PRIMARY KEY, name TEXT NOT NULL, stickerIds TEXT NOT NULL,
        updatedAt INTEGER NOT NULL, lastPublishedAt INTEGER DEFAULT 0
      )`);
      const validIds = uniqueIds.filter((sid) => !!db.prepare('SELECT 1 FROM stickers WHERE id=?').get(sid));
      if (!validIds.length) throw Error('invalid_collection_stickers');
      const prev = db.prepare('SELECT lastPublishedAt FROM collections WHERE id=?').get(id);
      const lastPublishedAt = Number(prev?.lastPublishedAt ?? 0);
      db.prepare(`INSERT INTO collections(id, name, stickerIds, updatedAt, lastPublishedAt) VALUES(?,?,?,?,?)
        ON CONFLICT(id) DO UPDATE SET name=excluded.name, stickerIds=excluded.stickerIds, updatedAt=excluded.updatedAt`)
        .run(id, name, JSON.stringify(validIds), now, lastPublishedAt);
      return { id, name, stickerIds: validIds, updatedAt: now, lastPublishedAt };
    });
  }

  markCollectionPublished(id, now = Date.now()) {
    if (!/^[0-9a-f]{12}$/u.test(id)) return;
    this.write((db) => {
      if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name='collections'").get()) return;
      db.prepare('UPDATE collections SET lastPublishedAt=? WHERE id=?').run(now, id);
    });
  }

  deleteCollection(id) {
    if (!/^[0-9a-f]{12}$/u.test(id)) return false;
    return this.write((db) => {
      if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name='collections'").get()) return false;
      return !!db.prepare('DELETE FROM collections WHERE id=?').run(id).changes;
    });
  }
}

export function discoverAlbums(lifeFile, knownScopes) {
  const dir = dirname(lifeFile);
  const prefix = basename(lifeFile) + '.stickers-';
  const map = new Map();
  for (const item of knownScopes) {
    if (!item.scope?.trim()) continue;
    const suffix = albumSuffix(item.scope);
    if (!map.has(suffix)) {
      map.set(suffix, { label: item.label, isMain: item.isMain === true, file: lifeFile + '.stickers-' + suffix + '.sqlite' });
    }
  }
  const files = existsSync(dir) ? readdirSync(dir) : [];
  for (const name of files) {
    if (!name.startsWith(prefix) || !name.endsWith('.sqlite')) continue;
    const suffix = name.slice(prefix.length, -'.sqlite'.length);
    if (!/^[0-9a-f]{16}$/u.test(suffix)) continue;
    if (!map.has(suffix)) {
      map.set(suffix, { label: '会话 ' + suffix.slice(0, 6), isMain: false, file: join(dir, name) });
    }
  }
  const results = [];
  for (const [key, info] of map) {
    const count = new WorkshopAlbum(info.file).count();
    if (!info.isMain && count === 0 && !existsSync(info.file)) continue;
    results.push({ key, label: info.label, isMain: info.isMain, count, file: info.file });
  }
  results.sort((a, b) => Number(b.isMain) - Number(a.isMain) || b.count - a.count || a.key.localeCompare(b.key));
  return results;
}
