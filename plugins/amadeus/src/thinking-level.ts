import { TEST_GROUP_IDS } from '@agent/identity';
export { TEST_GROUP_IDS };
import type { OpenClawPluginApi } from 'openclaw/plugin-sdk/core';
import { getSessionEntry, patchSessionEntry } from 'openclaw/plugin-sdk/session-store-runtime';
import { isOwnerDirectSession, ownerDigits } from './dm-digest.js';
import { getIntentCoordinator } from './intent/coordinator.js';

/** All direct and group chat sessions pin low reasoning across resets; synthetic smoke groups and internal sessions stay untouched. */
export const CHAT_THINKING_LEVEL = 'low';
export const OWNER_DM_THINKING_LEVEL = CHAT_THINKING_LEVEL;
export const GROUP_CHAT_THINKING_LEVEL = CHAT_THINKING_LEVEL;
export const OWNER_DM_MODEL = 'kurisu-private-combo';
export const GROUP_CHAT_MODEL = 'arthur-combo';
export const WORKSHOP_MODEL = 'amadeus-workshop-combo';
const ART_WORKER_SESSION = /^agent:mayuri:amadeus-art:[0-9a-f-]{36}$/u;
export function isTestWhatsAppGroup(key: unknown): boolean {
  if (typeof key !== 'string') return false;
  const match = /^agent:[^:]+:whatsapp:group:([^:\s]+@g\.us)(?::|$)/u.exec(key);
  return Boolean(match?.[1] && TEST_GROUP_IDS.has(match[1]));
}

/** Real WhatsApp group JIDs are numeric (excluding synthetic lab-release-* smoke groups and TEST_GROUP_IDS). */
export function isLiveWhatsAppGroup(key: unknown): boolean {
  if (typeof key !== 'string') return false;
  const match = /^agent:[^:]+:whatsapp:group:(\d+(?:-\d+)?@g\.us)(?::|$)/u.exec(key);
  return Boolean(match?.[1] && !TEST_GROUP_IDS.has(match[1]));
}

const CHAT_SESSION = /^agent:[^:]+:(?:whatsapp|telegram|kook):|^agent:[^:]+:main$/u;
const SMOKE_GROUP_SESSION = /^agent:[^:]+:whatsapp:group:lab-release-/u;

export function isChatSessionKey(sessionKey: unknown): sessionKey is string {
  return typeof sessionKey === 'string' && CHAT_SESSION.test(sessionKey) && !SMOKE_GROUP_SESSION.test(sessionKey);
}

export type ThinkingStore = {
  read(sessionKey: string, agentId?: string): { thinkingLevel?: string | undefined } | undefined;
  patch(sessionKey: string, agentId: string | undefined, level: string): Promise<unknown>;
};

export const sdkStore: ThinkingStore = {
  read: (sessionKey, agentId) => getSessionEntry({ sessionKey, ...(agentId ? { agentId } : {}) }),
  patch: (sessionKey, agentId, level) => patchSessionEntry({
    sessionKey, ...(agentId ? { agentId } : {}), preserveActivity: true,
    update: (entry) => (entry.thinkingLevel === level ? null : { thinkingLevel: level }),
  }),
};

/** Brings one session to CHAT_THINKING_LEVEL; resolves true when it had to change it. */
export async function ensureThinkingLevel(store: ThinkingStore, sessionKey: unknown, agentId?: string, level = CHAT_THINKING_LEVEL): Promise<boolean> {
  if (!isChatSessionKey(sessionKey)) return false;
  if (store.read(sessionKey, agentId)?.thinkingLevel === level) return false;
  await store.patch(sessionKey, agentId, level);
  return true;
}

export function registerThinkingLevel(api: OpenClawPluginApi, store: ThinkingStore = sdkStore, resolveOwner: () => Promise<string | undefined> = () => ownerDigits(api)): void {
  const ensure = async (sessionKey: unknown, agentId?: string): Promise<void> => {
    try {
      if (await ensureThinkingLevel(store, sessionKey, agentId, CHAT_THINKING_LEVEL)) {
        api.logger.info(`amadeus chat thinking set to ${CHAT_THINKING_LEVEL}`);
      }
    } catch {
      // Never block a turn on this; the next turn tries again.
      api.logger.warn('amadeus chat thinking not set');
    }
  };
  // Video preprocessing precedes before_model_resolve. Share its routing decision.
  const resolveRoute = async (sessionKey: unknown) => {
    if (typeof sessionKey === 'string' && ART_WORKER_SESSION.test(sessionKey)) {
      return { provider: 'nine_router', model: WORKSHOP_MODEL };
    }
    if (typeof sessionKey === 'string') {
      const bound = getIntentCoordinator().turnIntentFor(sessionKey);
      if (bound?.mode === 'active' && bound.route.kind === 'workshop_model_turn') {
        return { provider: 'nine_router', model: WORKSHOP_MODEL };
      }
    }
    if (isOwnerDirectSession(sessionKey, await resolveOwner()) || isTestWhatsAppGroup(sessionKey)) {
      return { provider: 'nine_router', model: OWNER_DM_MODEL };
    }
    return undefined;
  };
  (globalThis as Record<string, unknown>).__amadeusVideoRouteV1 = resolveRoute;
  api.on('before_model_resolve', async (_event, context) => {
    const route = await resolveRoute(context.sessionKey);
    return route && { providerOverride: route.provider, modelOverride: route.model };
  });
  api.on('session_start', (_event, context) => ensure(context.sessionKey, context.agentId));
  api.on('agent_turn_prepare', (_event, context) => ensure(context.sessionKey, context.agentId));
}
