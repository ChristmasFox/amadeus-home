import { memoryHealth } from './memory-health.js';
import type { OpenClawPluginApi } from 'openclaw/plugin-sdk/core';
import type { AmadeusConfig } from './config.js';
import { prepareFacts } from './group-fact-vectors.js';
import { safeGroupEvidence } from './group-recall.js';
import { readGroupRows } from './memory-store.js';
import { fitsPage, prepareGroupVectors } from './group-vectors.js';
import { reconcileGroupIndex, registerGroupIndex } from './group-index.js';
import { registerDmDigest } from './dm-digest.js';
import { registerMemoryOwnerOnly } from './memory-owner-only.js';
import { registerPrivateMemoryGuard } from './private-memory.js';

export function registerMemoryServices(api: OpenClawPluginApi, config: AmadeusConfig) {
  registerDmDigest(api, { config });
  registerMemoryOwnerOnly(api);
  registerPrivateMemoryGuard(api);
  registerGroupIndex(api, config, async (host, settings, active) => {
    let ready = false;
    const state = await reconcileGroupIndex(host, settings, active, undefined, undefined, async (scope,trusted) => {
      ready = await prepareGroupVectors(host,active).catch(() => false);
      if (!ready) return;
      const {dir,path,key,origin} = scope;
      const rows = readGroupRows(dir,path,key,origin,Date.now())
        .filter(row => safeGroupEvidence(row.text));
      const facts = await prepareFacts(host,scope,fitsPage(rows) ? [] : rows,trusted).catch(() => undefined);
      if (active()) memoryHealth(host,'facts',facts === undefined ? 'error' : facts ? 'ok' : 'pending');
    }).catch(() => 'unavailable' as const);
    if (active() && state === 'synced') ready = await prepareGroupVectors(host,active).catch(() => false);
    if (active()) memoryHealth(host,'index',ready && (state === 'current' || state === 'synced') ? 'ok' : 'error');
    return !ready && (state === 'current' || state === 'synced') ? 'unavailable' : state;
  });
}
