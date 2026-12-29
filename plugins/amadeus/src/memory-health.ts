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
  return async (prompt,state) => {
    const started = clock();
    const value = await make(4500)(prompt,state);
    const left = 4500 - (clock() - started);
    if (value !== undefined || left < 3000 || left > 4500) return value;
    retry();
    return make(left)(prompt,state);
  };
}
