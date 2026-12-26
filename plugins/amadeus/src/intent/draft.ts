import { createHash } from 'node:crypto';
import type { OpenClawPluginApi } from 'openclaw/plugin-sdk/core';
import { sanitizeStateMessage } from './questions.js';
import { configFor } from '../config.js';
import { claimQuestion, decide, speechQuestion, type Decisions } from './review.js';

const reviews = new Map<string, Promise<Decisions>>();
export function currentDraftReview(api: OpenClawPluginApi, runId: string | undefined, raw: string,
  messages: unknown[], send = fetch): Promise<Decisions> {
  const users: string[] = [];
  for (let i = messages.length - 1; i >= 0 && users.length < 2; i--) {
    const row = messages[i] as {role?: string; content?: unknown};
    if (row?.role !== 'user') continue;
    users.push(typeof row.content === 'string' ? row.content : Array.isArray(row.content)
      ? row.content.filter(part => part?.type === 'text').map(part => part.text).join('\n') : '');
  }
  const state = { request: sanitizeStateMessage(users[0]?.slice(-1200) ?? ''), previous: sanitizeStateMessage(users[1]?.slice(-250) ?? ''), draft: raw };
  const key = runId && createHash('sha256').update(JSON.stringify([runId, state])).digest('hex');
  const previous = key && reviews.get(key);
  if (previous) return previous;
  let config;
  try { config = configFor(api); } catch { return Promise.resolve({}); }
  const { intentModel, intentTimeoutMs } = config;
  const result = decide(api.config, intentModel, intentTimeoutMs, state, { claim: claimQuestion, speech: speechQuestion }, send)
    .then(async decisions => decisions.claim ? decisions : {
      ...decisions, ...await decide(api.config, intentModel, intentTimeoutMs, state, {claim:claimQuestion}, send),
    });
  if (key) {
    reviews.set(key, result);
    if (reviews.size > 128) reviews.delete(reviews.keys().next().value!);
    setTimeout(() => reviews.delete(key), 30_000).unref();
  }
  return result;
}
