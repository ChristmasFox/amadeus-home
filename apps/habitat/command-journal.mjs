import { DatabaseSync } from 'node:sqlite';

const retentionMs = 7 * 24 * 60 * 60 * 1000;
const maximumRows = 100_000;

export function openCommandJournal(path) {
  const database = new DatabaseSync(path);
  database.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = FULL;
    PRAGMA busy_timeout = 5000;
    CREATE TABLE IF NOT EXISTS commands (
      id TEXT PRIMARY KEY,
      fingerprint TEXT NOT NULL,
      updated_at INTEGER NOT NULL,
      response TEXT
    ) STRICT;
    CREATE INDEX IF NOT EXISTS commands_updated ON commands(updated_at);
  `);
  const find = database.prepare('SELECT fingerprint, response FROM commands WHERE id = ?');
  const insert = database.prepare('INSERT OR IGNORE INTO commands VALUES (?, ?, ?, NULL)');
  const finish = database.prepare('UPDATE commands SET response = ?, updated_at = ? WHERE id = ?');
  const prune = database.prepare('DELETE FROM commands WHERE updated_at < ?');
  const count = database.prepare('SELECT COUNT(*) AS count FROM commands');
  let nextPrune = 0;

  return {
    claim(id, fingerprint) {
      let record = find.get(id);
      if (!record) {
        const now = Date.now();
        if (now >= nextPrune) {
          prune.run(now - retentionMs);
          nextPrune = now + 60_000;
        }
        if (count.get().count >= maximumRows) return { kind: 'full' };
        if (insert.run(id, fingerprint, now).changes) return { kind: 'new' };
        record = find.get(id);
      }
      if (record.fingerprint !== fingerprint) return { kind: 'conflict' };
      if (record.response) return { kind: 'completed', response: JSON.parse(record.response) };
      return { kind: 'pending' };
    },
    finish(id, response) {
      finish.run(JSON.stringify(response), Date.now(), id);
      return response;
    },
    close() {
      database.close();
    },
  };
}
