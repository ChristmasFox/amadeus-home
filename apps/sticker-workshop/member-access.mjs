import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

function sha256(value) {
  return createHash('sha256').update(value).digest();
}

function safeEqual(a, b) {
  return timingSafeEqual(sha256(a), sha256(b));
}

function normalizePermissions(raw) {
  return {
    upload: raw?.upload === true,
    edit: raw?.edit === true,
    delete: raw?.delete === true,
  };
}

function loadRaw(filePath) {
  if (!existsSync(filePath)) return [];
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8'));
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((row) =>
      row && typeof row.id === 'string' && typeof row.token === 'string' && typeof row.label === 'string',
    ).map((row) => ({
      id: row.id,
      label: row.label,
      token: row.token,
      permissions: normalizePermissions(row.permissions),
      createdAt: Number(row.createdAt ?? 0),
    }));
  } catch {
    return [];
  }
}

function saveRaw(filePath, rows) {
  mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
  const tmp = filePath + '.tmp-' + randomBytes(4).toString('hex');
  writeFileSync(tmp, JSON.stringify(rows, null, 2) + '\n', { mode: 0o600 });
  renameSync(tmp, filePath);
}

export function listMemberTokens(filePath) {
  return loadRaw(filePath).sort((a, b) => b.createdAt - a.createdAt);
}

export function createMemberToken(filePath, input, now = Date.now()) {
  const label = typeof input?.label === 'string'
    ? [...input.label.replace(/[\p{C}\s]+/gu, ' ').trim()].slice(0, 32).join('')
    : '';
  if (!label) throw Error('invalid_token_label');
  const rows = loadRaw(filePath);
  if (rows.length >= 50) throw Error('token_limit_reached');
  const entry = {
    id: randomBytes(4).toString('hex'),
    label,
    token: 'sw_' + randomBytes(16).toString('hex'),
    permissions: normalizePermissions(input.permissions),
    createdAt: now,
  };
  rows.push(entry);
  saveRaw(filePath, rows);
  return entry;
}

export function updateMemberToken(filePath, id, patch) {
  if (!/^[0-9a-f]{8}$/u.test(id)) throw Error('invalid_token_id');
  const rows = loadRaw(filePath);
  const target = rows.find((r) => r.id === id);
  if (!target) return undefined;
  if (typeof patch?.label === 'string') {
    const label = [...patch.label.replace(/[\p{C}\s]+/gu, ' ').trim()].slice(0, 32).join('');
    if (!label) throw Error('invalid_token_label');
    target.label = label;
  }
  if (patch?.permissions && typeof patch.permissions === 'object') {
    target.permissions = normalizePermissions({ ...target.permissions, ...patch.permissions });
  }
  saveRaw(filePath, rows);
  return target;
}

export function deleteMemberToken(filePath, id) {
  if (!/^[0-9a-f]{8}$/u.test(id)) return false;
  const rows = loadRaw(filePath);
  const next = rows.filter((r) => r.id !== id);
  if (next.length === rows.length) return false;
  saveRaw(filePath, next);
  return true;
}

export function findMemberTokenBySecret(filePath, secret) {
  if (typeof secret !== 'string' || !secret.trim()) return undefined;
  const rows = loadRaw(filePath);
  let matched;
  for (const row of rows) {
    if (safeEqual(row.token, secret.trim())) matched = row;
  }
  return matched;
}

export function findMemberTokenById(filePath, id) {
  if (!/^[0-9a-f]{8}$/u.test(id)) return undefined;
  return loadRaw(filePath).find((row) => row.id === id);
}
