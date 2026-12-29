import type { OpenClawPluginApi } from 'openclaw/plugin-sdk/core';
import type { Infer } from './intent/structured.js';

type Stage = 'daily' | 'index' | 'digest' | 'write' | 'lookup' | 'recall' | 'facts' | 'post';
type Result = 'ok' | 'error' | 'empty' | 'retry' | 'pending';

export function memoryHealth(api: OpenClawPluginApi, stage: Stage, result: Result) {
  try { api.logger.info('amadeus memory stage=' + stage + ' result=' + result); }
  catch { /* Metrics must never interrupt a turn. */ }
}

// Only retry a failed transport/decoder with enough time left. Never retry a model abstention.
export function boundedInference(make: (ms: number) => Infer, retry: () => void, clock = Date.now): Infer {
  // Allow one extra second on the initial page. Expansion and reranking retain the old ceiling.
  let initial = true;
  return async (prompt,state) => {
    const budget = initial ? 5500 : 4500;
    initial = false;
    const started = clock();
    const value = await make(budget)(prompt,state);
    const left = budget - (clock() - started);
    if (value !== undefined || left < 3000 || left > budget) return value;
    retry();
    return make(left)(prompt,state);
  };
}
