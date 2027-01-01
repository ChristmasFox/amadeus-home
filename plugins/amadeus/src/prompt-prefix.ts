import { createHash } from 'node:crypto';
import type { OpenClawPluginApi } from 'openclaw/plugin-sdk/core';
import { runtimeState } from './runtime-state.js';

type Input = { systemPrompt?: string; tools?: unknown[]; historyMessages: unknown[] };
export type Prefix = { system: string; tools: string[]; history: string[] };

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
    history: input.historyMessages.map(digest),
  };
  snapshots.delete(key);
  snapshots.set(key, next);
  if (snapshots.size > 64) snapshots.delete(snapshots.keys().next().value!);
  return {
    cold: !last, systemSame: last?.system === next.system, systemChars: system.length,
    tools: next.tools.length, commonTools: common(last?.tools, next.tools),
    history: next.history.length, commonHistory: common(last?.history, next.history),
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
