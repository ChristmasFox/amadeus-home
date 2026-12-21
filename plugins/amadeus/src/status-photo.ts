import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import type { AmadeusConfig } from './config.js';
import type { PostedStatusRecord } from './lab-life-state.js';
import { labArtist } from './drawing-theater.js';
import { createAttachmentPart, type AttachmentPart } from './delivery-envelope.js';
import { sniffMime, readRegisteredAsset } from './delivery-assets.js';

export const PHOTO_TTL = 24 * 60 * 60_000;
export const photoPrefix = 'status-photo:';
const hash = (data: string | Buffer) => createHash('sha256').update(data).digest('hex');
const folder = (file: string) => file + '.photos';

export function savePhoto(file: string, group: string, record: PostedStatusRecord, bytes: Buffer) {
  const mimeType = sniffMime(bytes);
  if (!mimeType || bytes.length > 20 * 1024 * 1024) throw Error('invalid_status_image');
  const sha256 = hash(bytes);
  const key = hash(JSON.stringify([record.agentId, record.accountId, record.id, record.postedAt, group, sha256])).slice(0, 16);
  mkdirSync(folder(file), { recursive: true, mode: 0o700 });
  writeFileSync(folder(file) + '/' + record.postedAt + '-' + key, bytes, { flag: 'wx', mode: 0o600 });
  return { key, sha256, mimeType, byteSize: bytes.length, group: hash(group) };
}

export function prunePhotos(file: string, now = Date.now()) {
  const dir = folder(file);
  if (!existsSync(dir)) return;
  for (const name of readdirSync(dir)) {
    const match = /^(\d+)-[a-f0-9]{16}$/u.exec(name);
    if (match && now - Number(match[1]) >= PHOTO_TTL) unlinkSync(dir + '/' + name);
  }
}

export function statusRoute(config: AmadeusConfig, session?: string) {
  if (!session) return;
  const agent = session.split(':')[1];
  const account = agent === 'main' ? 'secondary' : agent;
  if (!account) return;
  try {
    const group = readFileSync(config.labChatterGroupTargetFile, 'utf8').trim();
    if (group.endsWith('@g.us') && labArtist(session, account, group)) return { agent, account, group };
  } catch { /* no configured main group */ }
}

export function resolvePhoto(config: AmadeusConfig, session: string, records: PostedStatusRecord[], key?: string, now = Date.now()) {
  const route = statusRoute(config, session);
  if (!route) return;
  const record = records.slice().reverse().find(r => r.agentId === route.agent && r.accountId === route.account
    && (key === undefined || r.photo?.key === key));
  if (!record?.photo || record.postedAt > now || now - record.postedAt >= PHOTO_TTL ||
      record.photo.group !== hash(route.group) || !/^[a-f0-9]{16}$/u.test(record.photo.key) || !Number.isSafeInteger(record.postedAt)) return;
  const { mimeType, sha256, byteSize } = record.photo;
  const storageKey = record.postedAt + '-' + record.photo.key;
  const root = folder(config.labLifeStateFile);
  if (!existsSync(root + '/' + storageKey)) return;
  const part: AttachmentPart = createAttachmentPart({ assetId: photoPrefix + record.photo.key, disposition: 'inline',
    fileName: 'status.' + mimeType.split('/')[1], mimeType, sha256, byteSize });
  return { part, route, key: record.photo.key, read: () => readRegisteredAsset(root, part, {
    imageId: part.assetId, storageKey, mimeType, byteSize, sha256, status: 'ready',
  }) };
}
