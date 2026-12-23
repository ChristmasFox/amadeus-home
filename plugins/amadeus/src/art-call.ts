import { isDeepStrictEqual } from 'node:util';
import { textResult } from 'openclaw/plugin-sdk/tool-results';

type Call = {
  expires: number;
  params: Record<string, unknown>;
  execute: (params: Record<string, unknown>) => ReturnType<typeof textResult> | undefined;
};

// OpenClaw can run the hook and tool in separate plugin instances.
const key = Symbol.for('amadeus.art-calls.v1');
const calls = (globalThis as typeof globalThis & { [key]?: Map<string, Call | null> })[key] ??= new Map<string, Call | null>();

export function bindArtCall(tool: string, session: string, id: string | undefined,
  params: Call['params'], execute: Call['execute']) {
  if (!id?.trim()) return false;
  const callKey = JSON.stringify([tool, session, id]);
  if (calls.has(callKey) || calls.size >= 256) return false;
  const ttl = 30_000;
  calls.set(callKey, { expires: Date.now() + ttl, params: structuredClone(params), execute });
  const timer = setTimeout(() => calls.delete(callKey), ttl);
  timer.unref();
  return true;
}

export function executeArtCall(tool: string, session: string, id: string, raw: unknown, signal?: AbortSignal) {
  const callKey = JSON.stringify([tool, session, id]);
  const call = calls.get(callKey);
  if (!call) return;
  calls.set(callKey, null);
  if (!signal?.aborted && call.expires > Date.now() && isDeepStrictEqual(call.params, raw)) return call.execute(call.params);
}

export function notQueued() {
  return textResult('本次调用未接单。不要重复调用或声称已提交，请告诉用户本次未能接单。', { status: 'not_queued' });
}
