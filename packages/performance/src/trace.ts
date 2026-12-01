import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { createPrivateJsonlWriter } from './private-jsonl.js';

const SAFE_ATTRIBUTE_KEYS = new Set([
  'phase', 'mode', 'toolName', 'toolExecutionId', 'resultBytes', 'queueWaitMs',
  'queueDepth', 'concurrency', 'cacheStatus', 'singleflight', 'retryCount',
  'errorCategory', 'status', 'provider', 'modelId', 'reasoningLevel', 'sampleType', 'iteration',
  'requestBytes', 'responseBytes', 'timeToFirstByteMs', 'httpStatus', 'traceCorrelation',
]);

export type TraceAttributeValue = string | number | boolean;
export type TraceAttributes = Record<string, TraceAttributeValue>;

export interface SpanEvent {
  schema: 'amadeus-performance-span/v1';
  timestamp: string;
  monotonicOffsetMs: number;
  durationMs: number;
  traceId: string;
  spanId: string;
  parentSpanId: string | null;
  name: string;
  status: 'ok' | 'error';
  attributes: TraceAttributes;
}

export type TraceSink = (event: SpanEvent) => void;

interface TraceContext {
  traceId: string;
  rootStartedAt: number;
  spanId: string | null;
  sink: TraceSink;
}

const storage = new AsyncLocalStorage<TraceContext>();

function safeName(value: string): string {
  if (!/^[a-z][a-z0-9_.-]{0,79}$/u.test(value)) throw new Error('performance_span_name_invalid');
  return value;
}

function safeAttributes(input: TraceAttributes | undefined): TraceAttributes {
  const output: TraceAttributes = {};
  if (!input) return output;
  for (const [key, value] of Object.entries(input)) {
    if (!SAFE_ATTRIBUTE_KEYS.has(key)) throw new Error('performance_trace_attribute_forbidden');
    if (typeof value === 'string') {
      if (value.length > 120 || /[\r\n\u0000-\u001f\u007f]/u.test(value)) throw new Error('performance_trace_attribute_invalid');
    } else if (typeof value === 'number') {
      if (!Number.isFinite(value) || value < 0) throw new Error('performance_trace_attribute_invalid');
    } else if (typeof value !== 'boolean') {
      throw new Error('performance_trace_attribute_invalid');
    }
    output[key] = value;
  }
  return output;
}

export async function withTrace<T>(input: {
  traceId?: string;
  parentSpanId?: string;
  sink: TraceSink;
}, task: () => Promise<T>): Promise<T> {
  const traceId = input.traceId ?? randomUUID().replaceAll('-', '');
  if (!/^[a-f0-9]{32}$/u.test(traceId)) throw new Error('performance_trace_id_invalid');
  const parentSpanId = input.parentSpanId ?? null;
  if (parentSpanId !== null && !/^[a-f0-9]{16}$/u.test(parentSpanId)) {
    throw new Error('performance_parent_span_id_invalid');
  }
  const context: TraceContext = {
    traceId,
    rootStartedAt: performance.now(),
    spanId: parentSpanId,
    sink: input.sink,
  };
  return storage.run(context, task);
}

export async function withSpan<T>(
  name: string,
  task: () => Promise<T>,
  attributes?: TraceAttributes,
): Promise<T> {
  const parent = storage.getStore();
  if (!parent) return task();
  const spanId = randomUUID().replaceAll('-', '').slice(0, 16);
  const startedAt = performance.now();
  let status: SpanEvent['status'] = 'ok';
  let errorCategory: string | undefined;
  try {
    return await storage.run({ ...parent, spanId }, task);
  } catch (error) {
    status = 'error';
    const candidate = error && typeof error === 'object'
      ? (error as { code?: unknown; name?: unknown }) : undefined;
    const raw = typeof candidate?.code === 'string' ? candidate.code : candidate?.name;
    errorCategory = typeof raw === 'string' && /^[A-Za-z0-9_.-]{1,64}$/u.test(raw)
      ? raw : 'error';
    throw error;
  } finally {
    const current = performance.now();
    const safe = safeAttributes(attributes);
    if (errorCategory) safe.errorCategory = errorCategory;
    const event: SpanEvent = {
      schema: 'amadeus-performance-span/v1',
      timestamp: new Date().toISOString(),
      monotonicOffsetMs: Math.max(0, current - parent.rootStartedAt),
      durationMs: Math.max(0, current - startedAt),
      traceId: parent.traceId,
      spanId,
      parentSpanId: parent.spanId,
      name: safeName(name),
      status,
      attributes: safe,
    };
    try { parent.sink(event); } catch { /* Observability cannot fail a request. */ }
  }
}

export function createJsonlTraceSink(path: string): { sink: TraceSink; close: () => void } {
  const writer = createPrivateJsonlWriter<SpanEvent>(path, 'trace');
  return {
    sink: writer.write,
    close: writer.close,
  };
}

export function summarizeSpanDurations(events: readonly SpanEvent[]): Record<string, {
  count: number;
  errorRate: number;
  minMs: number;
  maxMs: number;
  p50Ms: number;
  p95Ms: number;
  p99Ms: number;
}> {
  const grouped = new Map<string, SpanEvent[]>();
  for (const event of events) {
    const group = grouped.get(event.name) ?? [];
    group.push(event);
    grouped.set(event.name, group);
  }
  const percentile = (sorted: number[], p: number) => sorted[Math.max(0, Math.ceil(sorted.length * p) - 1)] ?? 0;
  return Object.fromEntries([...grouped.entries()].map(([name, spans]) => {
    const durations = spans.map(span => span.durationMs).sort((a, b) => a - b);
    return [name, {
      count: spans.length,
      errorRate: spans.filter(span => span.status === 'error').length / spans.length,
      minMs: durations[0] ?? 0,
      maxMs: durations.at(-1) ?? 0,
      p50Ms: percentile(durations, 0.50),
      p95Ms: percentile(durations, 0.95),
      p99Ms: percentile(durations, 0.99),
    }];
  }));
}
