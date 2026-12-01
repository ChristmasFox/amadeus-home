import { randomUUID } from 'node:crypto';
import { createPrivateJsonlWriter } from './private-jsonl.js';

export const REQUIRED_MODEL_ID = 'gpt-6.1-terra';
export const REQUIRED_REASONING_LEVEL = 'low';

export type ModelEvidenceSource = 'outbound_request' | 'upstream_response';

export interface ModelLockEvidence {
  schema: 'amadeus-model-lock-evidence/v1';
  event: 'model_request' | 'model_response';
  source: ModelEvidenceSource;
  requestId: string;
  modelId: string;
  routedModelId?: string;
  reasoningLevel: string | null;
  callKind: 'primary' | 'embedding' | 'reranker' | 'summary' | 'compaction' | 'other';
  fallback: boolean;
  upstreamDurationMs?: number;
}

export interface ModelLockResult {
  valid: boolean;
  requestCount: number;
  responseCount: number;
  auxiliaryCallCount: number;
  violations: string[];
}

export function createModelLockEvidenceWriter(path: string): {
  write: (event: ModelLockEvidence) => void;
  close: () => void;
} {
  return createPrivateJsonlWriter<ModelLockEvidence>(path, 'model_audit');
}

export function extractModelId(body: unknown): string {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return '';
  const value = body as Record<string, unknown>;
  const model = value.model;
  if (typeof model === 'string') return model;
  const response = value.response;
  if (response && typeof response === 'object' && !Array.isArray(response)) {
    const nestedModel = (response as Record<string, unknown>).model;
    if (typeof nestedModel === 'string') return nestedModel;
  }
  return '';
}

export function extractReasoningLevel(body: unknown): string | null {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  const value = body as Record<string, unknown>;
  const reasoning = value.reasoning;
  const level = value.reasoning_effort ?? value.thinking_level
    ?? (reasoning && typeof reasoning === 'object' && !Array.isArray(reasoning)
      ? (reasoning as Record<string, unknown>).effort : undefined);
  return typeof level === 'string' ? level : null;
}

async function bodyText(input: RequestInfo | URL, init?: RequestInit): Promise<string> {
  const body = init?.body ?? (input instanceof Request ? input.body : null);
  if (typeof body === 'string') return body;
  if (body instanceof URLSearchParams) return body.toString();
  if (body instanceof Uint8Array) return new TextDecoder().decode(body);
  if (input instanceof Request && !init?.body) return input.clone().text();
  return '';
}

async function upstreamModelId(response: Response): Promise<string> {
  let text: string;
  try { text = await response.clone().text(); } catch { return ''; }
  try {
    const parsed: unknown = JSON.parse(text);
    return extractModelId(parsed);
  } catch {
    for (const line of text.split(/\r?\n/u)) {
      const data = line.startsWith('data:') ? line.slice(5).trim() : '';
      if (!data || data === '[DONE]') continue;
      try {
        const parsed: unknown = JSON.parse(data);
        const model = extractModelId(parsed);
        if (model) return model;
      } catch { /* Continue until an SSE data frame carries upstream metadata. */ }
    }
    return '';
  }
}

/** Benchmark-only wrapper: audits the serialized request and returned model ID, then fails closed. */
export function createModelLockFetch(
  delegate: typeof fetch,
  writeEvidence: (event: ModelLockEvidence) => void,
): typeof fetch {
  return async (input, init) => {
    const rawBody = await bodyText(input, init);
    let parsedBody: unknown;
    try { parsedBody = JSON.parse(rawBody); } catch { parsedBody = undefined; }
    const requestId = randomUUID();
    const modelId = extractModelId(parsedBody);
    const reasoningLevel = extractReasoningLevel(parsedBody);
    const requestEvidence: ModelLockEvidence = {
      schema: 'amadeus-model-lock-evidence/v1',
      event: 'model_request',
      source: 'outbound_request',
      requestId,
      modelId,
      reasoningLevel,
      callKind: 'primary',
      fallback: false,
    };
    writeEvidence(requestEvidence);
    if (modelId !== REQUIRED_MODEL_ID || reasoningLevel !== REQUIRED_REASONING_LEVEL) {
      throw new Error('performance_model_lock_request_rejected');
    }
    const response = await delegate(input, { ...init, redirect: 'error' });
    const actualModelId = await upstreamModelId(response);
    const responseEvidence: ModelLockEvidence = {
      ...requestEvidence,
      event: 'model_response',
      source: 'upstream_response',
      modelId: actualModelId,
    };
    writeEvidence(responseEvidence);
    if (!actualModelId || actualModelId !== REQUIRED_MODEL_ID) {
      throw new Error('performance_model_lock_response_rejected');
    }
    return response;
  };
}

export function verifyModelLockEvidence(events: readonly ModelLockEvidence[]): ModelLockResult {
  const violations: string[] = [];
  const requests = events.filter(event => event.event === 'model_request');
  const responses = events.filter(event => event.event === 'model_response');
  const seen = new Set<string>();
  for (const event of events) {
    if (event.schema !== 'amadeus-model-lock-evidence/v1') violations.push('evidence_schema_invalid');
    if (!event.requestId || event.requestId.length > 160) violations.push('request_id_invalid');
    if (event.modelId !== REQUIRED_MODEL_ID) violations.push('model_id_mismatch');
    if (event.routedModelId !== undefined && event.routedModelId !== 'cx/gpt-6.1-terra') {
      violations.push('model_route_alias_mismatch');
    }
    if (event.reasoningLevel !== REQUIRED_REASONING_LEVEL) violations.push('reasoning_level_mismatch');
    if (event.callKind !== 'primary') violations.push('auxiliary_model_call_detected');
    if (event.fallback) violations.push('model_fallback_detected');
    if (event.upstreamDurationMs !== undefined
      && (event.event !== 'model_response' || !Number.isFinite(event.upstreamDurationMs) || event.upstreamDurationMs < 0)) {
      violations.push('upstream_duration_invalid');
    }
    const key = event.event + ':' + event.requestId;
    if (seen.has(key)) violations.push('duplicate_model_evidence');
    seen.add(key);
    if (event.event === 'model_request' && event.source !== 'outbound_request') violations.push('request_evidence_source_invalid');
    if (event.event === 'model_response' && event.source !== 'upstream_response') violations.push('response_evidence_source_invalid');
  }
  if (requests.length === 0) violations.push('model_request_evidence_missing');
  const requestIds = new Set(requests.map(event => event.requestId));
  const responseIds = new Set(responses.map(event => event.requestId));
  for (const requestId of requestIds) if (!responseIds.has(requestId)) violations.push('upstream_response_evidence_missing');
  for (const requestId of responseIds) if (!requestIds.has(requestId)) violations.push('orphan_upstream_response_evidence');
  return {
    valid: violations.length === 0,
    requestCount: requests.length,
    responseCount: responses.length,
    auxiliaryCallCount: events.filter(event => event.callKind !== 'primary').length,
    violations: [...new Set(violations)].sort(),
  };
}
