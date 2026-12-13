#!/usr/bin/env node
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import {
  MARKER,
  MARK_FUNCTION,
  PIN,
  patchProvenanceModuleSource,
  patchSdkModuleSource,
} from './patch-openclaw-memory-provenance.mjs';

const runtimeRoot = path.resolve('node_modules/.pnpm/openclaw@2026.9.4/node_modules/openclaw/dist');
const provenance = fs.readFileSync(path.join(runtimeRoot, PIN.module), 'utf8');
const sdk = fs.readFileSync(path.join(runtimeRoot, PIN.sdkModule), 'utf8');
const sha = (value) => createHash('sha256').update(value).digest('hex');
assert.equal(sha(provenance), PIN.moduleSha256);
assert.equal(sha(sdk), PIN.sdkModuleSha256);

const patchedProvenance = patchProvenanceModuleSource(provenance);
const patchedSdk = patchSdkModuleSource(sdk);
assert.equal(patchedProvenance.split(MARKER).length - 1, 1);
const hashOnly = patchedProvenance.replace(/\t\tif \(address\.relativePath\.startsWith[\s\S]+?\t\t\}\n/u, '');
const legacy = hashOnly.replace(/\t\tif \(params\.contentBefore !== void 0[\s\S]+?\t\t\}\n/u, '');
assert.equal(sha(hashOnly), '09588b628a2fdb1a89fc8979c2dfef3975e3290100bcd6aae85d6320b6016965');
assert.equal(sha(legacy), '8a5e05c650f7f4b8d31fbd1f23e664c6671a6dd713aea9a0bf424533d64966f4');
for (const source of [legacy, hashOnly, patchedProvenance]) {
  assert.equal(patchProvenanceModuleSource(source), patchedProvenance);
  assert.throws(() => patchProvenanceModuleSource(source.replace('async function markMemoryArtifactAgentWrite(params)', 'changed')), /previous provenance writer/u);
  assert.throws(() => patchProvenanceModuleSource(source.replace('params.contentAfter),\n\t\t\toriginClass: "agent"', 'changed')), /previous provenance writer/u);
  assert.throws(() => patchProvenanceModuleSource(source.replace('markMemoryArtifactAgentWrite as o', 'markMemoryArtifactAgentWrite as x')));
  assert.throws(() => patchProvenanceModuleSource(source + MARKER), /digest mismatch/u);
}
assert.equal(patchSdkModuleSource(patchedSdk), patchedSdk, 'idempotent');
assert.throws(() => patchSdkModuleSource(patchedSdk.replace('markMemoryArtifactAgentWrite, parseAgentSessionKey', 'parseAgentSessionKey')));
assert.match(patchedProvenance, /markMemoryArtifactAgentWrite as o \};/u);
assert.match(patchedSdk, /o as markMemoryArtifactAgentWrite \} from/u);
assert.match(patchedSdk, /markMemoryArtifactAgentWrite, parseAgentSessionKey/u);
assert.throws(() => patchProvenanceModuleSource(provenance.replace('//#endregion\nexport {', '//#endregion\nexport  {')), /anchor count=0/u);
assert.throws(() => patchSdkModuleSource(sdk.replace('listMemoryCorpusSupplements, parseAgentSessionKey,', 'x')), /anchor count=0/u);

// The new function must overwrite a poisoned or stale record with a fresh agent record, and roll back.
const store = new Map();
const harness = new Function('store', 'sha256', `
  const randomUUID = () => 'r' + (++globalThis.__n);
  const resolveAddress = (p) => ['MEMORY.md', 'USER.md', 'memory/sessions/group.md'].includes(p.relativePath) ? { workspaceKey: 'w', relativePath: p.relativePath, storeKey: 'w:' + p.relativePath } : undefined;
  const openStore = () => ({
    update(key, fn) { const next = fn(store.get(key)); if (next === undefined) store.delete(key); else store.set(key, next); },
    deleteIf(key, pred) { const cur = store.get(key); if (cur && pred(cur)) store.delete(key); },
  });
  const normalizeStoredProvenance = (v) => v;
  ${MARK_FUNCTION}
  return markMemoryArtifactAgentWrite;
`);
globalThis.__n = 0;
const mark = harness.call({}, store, sha);
store.set('w:MEMORY.md', { originClass: 'untrusted', fileHash: 'stale', reservationId: 'old' });
const rollback = await mark({ relativePath: 'MEMORY.md', contentAfter: 'abc', observedAt: 1, sessionKey: 'k' });
assert.equal(store.get('w:MEMORY.md').originClass, 'agent');
assert.equal(store.get('w:MEMORY.md').fileHash, sha('abc'));
await rollback();
assert.equal(store.get('w:MEMORY.md').originClass, 'untrusted', 'rollback restores the previous record');
assert.equal(await mark({ relativePath: 'elsewhere.md', contentAfter: 'x', observedAt: 1 }), undefined);
const observe = { relativePath: 'MEMORY.md', contentBefore: 'abc', contentAfter: 'abcd', observedAt: 2 };
for (const previous of [
  { originClass: 'untrusted', fileHash: sha('abc'), reservationId: 'tainted' },
  { originClass: 'agent', fileHash: sha('different'), reservationId: 'stale' },
]) {
  store.set('w:MEMORY.md', previous);
  await assert.rejects(mark(observe), /unverified memory source/u);
  assert.deepEqual(store.get('w:MEMORY.md'), previous);
}
const prior = { originClass: 'agent', fileHash: sha('abc'), reservationId: 'prior' };
store.set('w:MEMORY.md', prior);
const restore = await mark(observe);
assert.equal(store.get('w:MEMORY.md').fileHash, sha('abcd'));
await restore();
assert.deepEqual(store.get('w:MEMORY.md'), prior);
store.delete('w:MEMORY.md');
await assert.rejects(mark({ ...observe, requirePriorRecord: true }), /unverified memory source/u);
const remove = await mark({ ...observe, contentBefore: '' });
assert.equal(store.get('w:MEMORY.md').originClass, 'agent');
await remove();
assert.equal(store.has('w:MEMORY.md'), false);

const group = { ...observe, relativePath: 'memory/sessions/group.md', sessionKey: 'group-one', requirePriorRecord: true };
const groupKey = 'w:' + group.relativePath;
for (const previous of [prior, { ...prior, sessionKey: 'group-two' }]) {
  store.set(groupKey, previous);
  await assert.rejects(mark(group), /unverified memory source/u);
  assert.deepEqual(store.get(groupKey), previous);
}
const local = { ...prior, sessionKey: group.sessionKey };
store.set(groupKey, local);
const undo = await mark(group);
assert.equal(store.get(groupKey).fileHash, sha(group.contentAfter));
await undo();
assert.deepEqual(store.get(groupKey), local);
store.set('w:MEMORY.md', { ...prior, sessionKey: 'direct-one' });
await mark({ ...observe, sessionKey: 'direct-two' });
assert.equal(store.get('w:MEMORY.md').sessionKey, 'direct-two');

for (const [name, source] of [['provenance', patchedProvenance], ['sdk', patchedSdk]]) {
  const temporary = path.join(os.tmpdir(), `openclaw-memory-provenance-${name}-${process.pid}.mjs`);
  try {
    fs.writeFileSync(temporary, source, { flag: 'wx' });
    const check = spawnSync(process.execPath, ['--check', temporary], { encoding: 'utf8' });
    assert.equal(check.status, 0, check.stderr);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}

console.log('OPENCLAW_MEMORY_PROVENANCE_PATCH=passed');
