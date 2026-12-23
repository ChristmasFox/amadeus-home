import { createHash } from 'node:crypto';
import { closeSync, lstatSync, mkdirSync, openSync, readdirSync, renameSync, unlinkSync, writeFile } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { OpenClawPluginApi } from 'openclaw/plugin-sdk/core';
import type { ProofReason } from './sticker-sheet.js';
import { configFor } from './config.js';
import { sniffMime } from './delivery-assets.js';

const write = promisify(writeFile);
const lifetime = 30 * 60_000;
const limit = 4;
const digest = (value: string) => createHash('sha256').update(value).digest('hex').slice(0, 16);
const folder = (file: string) => join(tmpdir(), 'lab-rejected-sheets-' + digest(file));

function verifyDirectory(dir: string) {
  const info = lstatSync(dir, { throwIfNoEntry: false });
  if (!info) return false;
  if (!info.isDirectory() || info.uid !== process.getuid?.() || (info.mode & 0o077)) throw Error('unsafe_diagnostics');
  return true;
}

function trim(dir: string, now: number, keep: number) {
  if (!verifyDirectory(dir)) return;
  let sheets = 0, reviews = 0;
  for (const name of readdirSync(dir).sort().reverse()) {
    if (!/^\d{13}-[0-9a-f]{16}-(original|redraw|review-\d+\.json(?:\.tmp)?)$/u.test(name)) continue;
    const expired = now - Number(name.slice(0, 13)) >= lifetime;
    const excess = name.endsWith('.json') ? ++reviews > limit : !name.endsWith('.tmp') && ++sheets > keep;
    if (expired || excess) unlinkSync(join(dir, name));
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

type RejectedProof = { position: number; reason: ProofReason; source: Buffer; variants: Buffer[] };

export async function retainRejectedProofs(api: OpenClawPluginApi, scope: string, runId: string,
  round: number, sheet: Buffer, rejected: RejectedProof[]) {
  if (!scope || !runId || !rejected.length || !sniffMime(sheet)) return;
  try {
    const dir = folder(configFor(api).labLifeStateFile);
    const now = Date.now();
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (!verifyDirectory(dir)) return;
    let remaining = 24 * 1024 * 1024;
    function encode(bytes: Buffer) {
      if (!bytes.length || bytes.length > remaining || !sniffMime(bytes)) return;
      remaining -= bytes.length;
      return bytes.toString('base64');
    }
    const sources = rejected.map(row => encode(row.source));
    const rows = rejected.map(({ position, reason, variants }, i) => ({
      position, reason, source: sources[i], variants: variants.map(encode),
    }));
    const payload = JSON.stringify({ round, rows, sheet: encode(sheet) });
    const key = digest(JSON.stringify([scope, runId]));
    const path = join(dir, now + '-' + key + '-review-' + round + '.json');
    const temp = path + '.tmp';
    const fd = openSync(temp, 'wx', 0o600);
    try {
      await write(fd, payload);
      renameSync(temp, path);
    } catch (error) {
      unlinkSync(temp);
      throw error;
    } finally { closeSync(fd); }
    trim(dir, Date.now(), limit);
  } catch {
    api.logger.warn('amadeus rejected proof diagnostics unavailable');
  }
}
