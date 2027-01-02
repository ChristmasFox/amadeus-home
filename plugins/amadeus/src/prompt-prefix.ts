import { createHash } from 'node:crypto';
import type { OpenClawPluginApi } from 'openclaw/plugin-sdk/core';
import { runtimeState } from './runtime-state.js';

type Input = { systemPrompt?: string; tools?: unknown[]; amadeusVisibleNames?: string[]; historyMessages: unknown[] };
export type Prefix = { system: string; tools: string[]; visibleNames: string[]; history: string[] };

function digest(value: unknown) {
  return createHash('sha256').update(JSON.stringify(value) ?? '').digest('base64url');
}

function common(previous: string[] = [], current: string[]) {
  let count = 0;
  while (count < current.length && previous[count] === current[count]) count++;
  return count;
}

export function prefixStats(key: string, input: Input) {
  const snapshots = runtimeState.promptPrefixes;
  const last = snapshots.get(key);
  const system = input.systemPrompt ?? '';
  const next = {
    system: digest(system),
    tools: (input.tools ?? []).map(digest),
    visibleNames: (input.amadeusVisibleNames ?? []).map(digest),
    history: input.historyMessages.map(digest),
  };
  snapshots.delete(key);
  snapshots.set(key, next);
  if (snapshots.size > 64) snapshots.delete(snapshots.keys().next().value!);
  const systemSame = last?.system === next.system;
  const commonCatalogInput = common(last?.tools, next.tools);
  const commonToolNames = input.amadeusVisibleNames && common(last?.visibleNames, next.visibleNames);
  const commonHistory = common(last?.history, next.history);
  // Local comparison order only. A shorter list can match every remaining entry.
  let firstChanged: string | undefined;
  if (last) {
    if (!systemSame) firstChanged = 'system';
    else if (commonCatalogInput < Math.max(last.tools.length, next.tools.length)) firstChanged = 'catalogInput';
    else if (commonToolNames !== undefined && commonToolNames < Math.max(last.visibleNames.length, next.visibleNames.length)) firstChanged = 'visibleNames';
    else if (commonHistory < Math.max(last.history.length, next.history.length)) firstChanged = 'history';
  }
  return {
    cold: !last, firstChanged, systemSame, systemChars: system.length,
    catalogInput: next.tools.length, commonCatalogInput,
    visibleTools: input.amadeusVisibleNames?.length, commonToolNames,
    history: next.history.length, commonHistory,
  };
}

export function registerPromptPrefix(api: OpenClawPluginApi) {
  api.on('llm_input', (event, ctx) => {
    if (ctx.channel !== 'whatsapp' || !ctx.sessionKey || !event.sessionId) return;
    const key = digest([ctx.sessionKey, event.sessionId, event.provider, event.model]);
    try {
      api.logger.info('amadeus prompt prefix ' + JSON.stringify(prefixStats(key, event)));
    } catch {
      runtimeState.promptPrefixes.delete(key);
    }
  });
}
