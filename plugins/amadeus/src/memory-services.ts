import type { OpenClawPluginApi } from 'openclaw/plugin-sdk/core';
import type { AmadeusConfig } from './config.js';
import { prepareGroupVectors } from './group-vectors.js';
import { reconcileGroupIndex, registerGroupIndex } from './group-index.js';
import { registerDmDigest } from './dm-digest.js';
import { registerMemoryOwnerOnly } from './memory-owner-only.js';
import { registerPrivateMemoryGuard } from './private-memory.js';

export function registerMemoryServices(api: OpenClawPluginApi, config: AmadeusConfig) {
  registerDmDigest(api, { config });
  registerMemoryOwnerOnly(api);
  registerPrivateMemoryGuard(api);
  registerGroupIndex(api, config, async (host, settings, active) => {
    const state = await reconcileGroupIndex(host, settings, active);
    if (active() && (state === 'current' || state === 'synced')) {
      if (!await prepareGroupVectors(host, active)) return 'unavailable';
    }
    return state;
  });
}
