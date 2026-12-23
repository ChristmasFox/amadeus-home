import { createHash } from 'node:crypto';
import { closeSync, lstatSync, mkdirSync, openSync, readdirSync, unlinkSync, writeFile } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { OpenClawPluginApi } from 'openclaw/plugin-sdk/core';
import { configFor } from './config.js';
import { sniffMime } from './delivery-assets.js';

const write = promisify(writeFile);
const lifetime = 30 * 60_000;
const limit = 4;
const digest = (value: string) => createHash('sha256').update(value).digest('hex').slice(0, 16);
const folder = (file: string) => join(tmpdir(), 'lab-rejected-sheets-' + digest(file));

function trim(dir: string, now: number, keep: number) {
  const info = lstatSync(dir, { throwIfNoEntry: false });
  if (!info) return;
  if (!info.isDirectory() || info.uid !== process.getuid?.() || (info.mode & 0o077)) throw Error('unsafe_diagnostics');
  const files = readdirSync(dir).filter(name => /^\d{13}-[0-9a-f]{16}-(original|redraw)$/u.test(name)).sort().reverse();
  for (const [index, name] of files.entries()) {
    if (index >= keep || now - Number(name.slice(0, 13)) >= lifetime) unlinkSync(join(dir, name));
  }
}

export function pruneRejectedSheets(file: string, now = Date.now()) {
  trim(folder(file), now, limit);
}

export async function retainRejectedSheet(api: OpenClawPluginApi, scope: string, runId: string,
  pass: 'original' | 'redraw', bytes: Buffer) {
  if (!scope || !runId || bytes.length < 24 || bytes.length > 16 * 1024 * 1024 || !sniffMime(bytes)) return;
  try {
    const dir = folder(configFor(api).labLifeStateFile);
    const now = Date.now();
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    trim(dir, now, limit - 1);
    const key = digest(JSON.stringify([scope, runId]));
    const fd = openSync(join(dir, now + '-' + key + '-' + pass), 'wx', 0o600);
    try { await write(fd, bytes); }
    finally { closeSync(fd); }
  } catch {
    api.logger.warn('amadeus rejected sheet diagnostics unavailable');
  }
}
