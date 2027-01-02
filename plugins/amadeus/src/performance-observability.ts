import type { OpenClawPluginApi } from 'openclaw/plugin-sdk/core';
import type { DiagnosticEventPayload } from 'openclaw/plugin-sdk/diagnostic-runtime';
import type { SpanEvent } from '@agent/performance';
import { createJsonlTraceSink, createModelLockEvidenceWriter, createModelLockFetch, withSpan, withTrace } from '@agent/performance';
import { createHash, randomBytes } from 'node:crypto';
import { performance } from 'node:perf_hooks';

type NativeTrace = {
  traceId?: string;
  spanId?: string;
  parentSpanId?: string;
};

type TraceMode = 'off' | 'sampled' | 'full';

type TraceState = {
  startedAt: number;
  ingressStartedAt?: number;
  contextStartedAt?: number;
  replyStartedAt?: number;
  firstDeliveryStartAt?: number;
};

export interface PerformanceToolTraceRunner {
  runTool<T>(toolCallId: string, toolName: string, task: () => Promise<T>): Promise<T>;
  deviceReporter(toolCallId: string, runId: string): ((phase: 'receipt' | 'delivery' | 'model', status: string) => void) | undefined;
}

interface ToolTraceLink {
  runId: string | undefined;
  startedAt: number;
  traceId: string;
  parentSpanId?: string;
  correlation: 'correlated' | 'untraced';
}

function traceIdOf(...values: unknown[]): string | null {
  for (const value of values) {
    if (!value || typeof value !== 'object') continue;
    const record = value as { traceId?: unknown; trace?: NativeTrace };
    const candidate = typeof record.traceId === 'string' ? record.traceId : record.trace?.traceId;
    if (typeof candidate === 'string' && /^[a-f0-9]{32}$/u.test(candidate)) return candidate;
  }
  return null;
}

function hookTraceIdOf(...values: unknown[]): string | null {
  const correlated = traceIdOf(...values);
  if (correlated) return correlated;
  const records = values.filter((value): value is Record<string, unknown> =>
    Boolean(value) && typeof value === 'object');
  for (const record of records) {
    const runId = typeof record.runId === 'string' && record.runId.length <= 512 ? record.runId : undefined;
    if (runId) return createHash('sha256').update('untraced-agent-hook:' + process.pid + ':run:' + runId).digest('hex').slice(0, 32);
  }
  for (const record of records) {
    const callId = typeof record.callId === 'string' && record.callId.length <= 512 ? record.callId : undefined;
    if (callId) return createHash('sha256').update('untraced-agent-hook:' + process.pid + ':call:' + callId).digest('hex').slice(0, 32);
  }
  return null;
}

function hookTraceCorrelation(...values: unknown[]): 'correlated' | 'untraced' {
  return traceIdOf(...values) ? 'correlated' : 'untraced';
}

function traceContextOf(...values: unknown[]): NativeTrace | undefined {
  for (const value of values) {
    if (!value || typeof value !== 'object') continue;
    const record = value as { trace?: NativeTrace; spanId?: unknown; parentSpanId?: unknown };
    if (record.trace?.traceId) return record.trace;
    if (typeof record.spanId === 'string' && /^[a-f0-9]{16}$/u.test(record.spanId)) {
      return {
        traceId: '',
        spanId: record.spanId,
        ...(typeof record.parentSpanId === 'string' ? { parentSpanId: record.parentSpanId } : {}),
      };
    }
  }
  return undefined;
}

function diagnosticTraceId(event: DiagnosticEventPayload, untracedModelCallTraceIds: Map<string, string>): string | null {
  const correlated = traceIdOf(event);
  if (correlated) return correlated;
  if (event.type === 'model.call.started' || event.type === 'model.call.completed' || event.type === 'model.call.error') {
    const callKey = event.runId + ':' + event.callId;
    let traceId = untracedModelCallTraceIds.get(callKey);
    if (!traceId) traceId = createHash('sha256').update('untraced-model-call:' + process.pid + ':' + callKey).digest('hex').slice(0, 32);
    if (event.type === 'model.call.started') {
      untracedModelCallTraceIds.set(callKey, traceId);
      if (untracedModelCallTraceIds.size > 20_000) untracedModelCallTraceIds.delete(untracedModelCallTraceIds.keys().next().value!);
    } else {
      untracedModelCallTraceIds.delete(callKey);
    }
    return traceId;
  }
  if (event.type === 'model.failover') {
    return createHash('sha256').update('untraced-model-failover:' + process.pid + ':' + event.seq).digest('hex').slice(0, 32);
  }
  return null;
}

function nativeSpanId(key: string): string {
  return createHash('sha256').update(key).digest('hex').slice(0, 16);
}

function sampled(traceId: string, rate: number): boolean {
  const bucket = Number.parseInt(createHash('sha256').update(traceId).digest('hex').slice(0, 8), 16) / 0xffffffff;
  return bucket < rate;
}

function safeSpanName(value: string): string | null {
  return /^[a-z][a-z0-9_.-]{0,79}$/u.test(value) ? value : null;
}

function safeErrorCategory(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  return /^[A-Za-z0-9_.-]{1,64}$/u.test(value) ? value : undefined;
}

function safeAttributes(input: Record<string, string | number | boolean | undefined> | undefined): Record<string, string | number | boolean> {
  const allowed = new Set(['phase', 'toolName', 'toolExecutionId', 'provider', 'modelId', 'reasoningLevel',
    'requestBytes', 'responseBytes', 'timeToFirstByteMs', 'errorCategory', 'queueDepth', 'contextChars',
    'messageCount', 'resultCount', 'status', 'api', 'transport', 'observationUnit', 'fromProvider',
    'fromModel', 'toProvider', 'toModel', 'cascadeDepth', 'traceCorrelation']);
  const entries = Object.entries(input ?? {}).filter((entry): entry is [string, string | number | boolean] => {
    const [key, value] = entry;
    if (!allowed.has(key)) return false;
    if (value === undefined) return false;
    if (typeof value === 'number') return Number.isFinite(value) && value >= 0;
    if (typeof value === 'boolean') return true;
    return typeof value === 'string' && value.length <= 120 && /^[A-Za-z0-9_.:/-]+$/u.test(value);
  });
  return Object.fromEntries(entries);
}

export function registerPerformanceObservability(api: OpenClawPluginApi): PerformanceToolTraceRunner | undefined {
  const auditMode = process.env.AMADEUS_PERFORMANCE_MODEL_LOCK;
  if (auditMode === '1') {
    const originalFetch = globalThis.fetch;
    const denyUnverifiedModelRequest = async (): Promise<Response> => {
      throw new Error('performance_model_lock_unavailable');
    };
    const failClosedUntilStop = (): void => {
      globalThis.fetch = denyUnverifiedModelRequest;
      let restored = false;
      const restoreFetch = (): void => {
        if (restored) return;
        restored = true;
        globalThis.fetch = originalFetch;
      };
      process.once('exit', restoreFetch);
      api.on('gateway_stop', restoreFetch);
    };
    const auditPath = process.env.AMADEUS_PERFORMANCE_MODEL_AUDIT_PATH?.trim();
    if (!auditPath) {
      api.logger.warn('performance model fetch blocked: audit output path missing');
      failClosedUntilStop();
    } else {
      let writer: ReturnType<typeof createModelLockEvidenceWriter> | undefined;
      try {
        writer = createModelLockEvidenceWriter(auditPath);
        globalThis.fetch = createModelLockFetch(originalFetch.bind(globalThis), writer.write);
        let closed = false;
        const closeAudit = (): void => {
          if (closed) return;
          closed = true;
          globalThis.fetch = originalFetch;
          writer!.close();
        };
        process.once('exit', closeAudit);
        api.on('gateway_stop', closeAudit);
        api.logger.warn('performance model fetch guard active; complete process egress is not audited');
      } catch {
        writer?.close();
        api.logger.warn('performance model fetch blocked: private audit output unavailable');
        failClosedUntilStop();
      }
    }
  }
  const mode = (process.env.AMADEUS_PERFORMANCE_TRACE_MODE ?? 'off') as TraceMode;
  if (mode === 'off') return;
  if (mode !== 'sampled' && mode !== 'full') {
    api.logger.warn('performance trace disabled: invalid mode');
    return;
  }
  const path = process.env.AMADEUS_PERFORMANCE_TRACE_PATH?.trim();
  if (!path) {
    api.logger.warn('performance trace disabled: output path missing');
    return;
  }
  const rawRate = Number(process.env.AMADEUS_PERFORMANCE_TRACE_SAMPLE_RATE ?? '0.01');
  if (!Number.isFinite(rawRate) || rawRate <= 0 || rawRate > 1) {
    api.logger.warn('performance trace disabled: invalid sample rate');
    return;
  }
  let output: ReturnType<typeof createJsonlTraceSink>;
  try { output = createJsonlTraceSink(path); } catch {
    api.logger.warn('performance trace disabled: private output path unavailable');
    return;
  }
  const traces = new Map<string, TraceState>();
  const modelStarts = new Map<string, number>();
  const untracedModelCallTraceIds = new Map<string, string>();
  const write = output.sink;
  const toolTraceLinks = new Map<string, ToolTraceLink[]>();
  let outputClosed = false;
  const closeOutput = (): void => {
    if (outputClosed) return;
    outputClosed = true;
    output.close();
  };
  process.once('exit', closeOutput);
  let stopDiagnostics: (() => void) | undefined;

  const start = (traceId: string, at = performance.now()): TraceState => {
    let state = traces.get(traceId);
    if (!state) {
      state = { startedAt: at };
      traces.set(traceId, state);
      if (traces.size > 10_000) traces.delete(traces.keys().next().value!);
    }
    return state;
  };
  const emit = (input: {
    traceId: string;
    trace?: NativeTrace | undefined;
    spanKey: string;
    name: string;
    startAt: number;
    endAt?: number | undefined;
    durationMs?: number | undefined;
    status?: 'ok' | 'error' | undefined;
    attributes?: Record<string, string | number | boolean | undefined> | undefined;
  }): void => {
    const name = safeSpanName(input.name);
    if (!name) return;
    const now = input.endAt ?? performance.now();
    const state = start(input.traceId);
    const parentCandidate = input.trace?.parentSpanId ?? input.trace?.spanId;
    const parentSpanId = typeof parentCandidate === 'string' && /^[a-f0-9]{16}$/u.test(parentCandidate)
      ? parentCandidate : null;
    const span: SpanEvent = {
      schema: 'amadeus-performance-span/v1',
      timestamp: new Date().toISOString(),
      monotonicOffsetMs: Math.max(0, now - state.startedAt),
      durationMs: Math.max(0, input.durationMs ?? now - input.startAt),
      traceId: input.traceId,
      spanId: nativeSpanId(input.spanKey),
      parentSpanId,
      name,
      status: input.status ?? 'ok',
      attributes: safeAttributes(input.attributes),
    };
    try { write!(span); } catch { /* Trace export must never fail a Lab request. */ }
  };
  const allow = (traceId: string): boolean => mode === 'full' || sampled(traceId, rawRate);
  const modelStartKey = (traceId: string, callId: string) => traceId + ':' + callId;
  const toolTraceRunner: PerformanceToolTraceRunner = {
    deviceReporter(toolCallId, runId) {
      const link = toolTraceLinks.get(toolCallId)?.find(item => item.runId === runId);
      if (!link || !allow(link.traceId)) return;
      let serial = 0;
      return (phase, status) => {
        if (outputClosed) return;
        const key = link.traceId + ':tool:' + toolCallId;
        emit({ traceId: link.traceId, trace: { spanId: nativeSpanId(key) }, spanKey: key + ':' + phase + ':' + serial++,
          name: 'device.' + phase, startAt: performance.now(),
          status: status.split('.')[0] === 'failed' ? 'error' : 'ok',
          attributes: { status, toolExecutionId: nativeSpanId(toolCallId), traceCorrelation: link.correlation } });
      };
    },
    runTool<T>(toolCallId: string, toolName: string, task: () => Promise<T>): Promise<T> {
      const links = toolTraceLinks.get(toolCallId);
      const link = links?.length === 1 ? links[0] : undefined;
      if (!link || !allow(link.traceId)) return task();
      return withTrace({ traceId: link.traceId, ...(link.parentSpanId ? { parentSpanId: link.parentSpanId } : {}), sink: write },
        () => withSpan('amadeus.tool_handler', task, {
          phase: 'tool_handler', toolName, toolExecutionId: nativeSpanId(toolCallId),
          traceCorrelation: link.correlation,
        }));
    },
  };

  api.registerService({
    id: 'amadeus-performance-diagnostics',
    start(context) {
      stopDiagnostics?.();
      stopDiagnostics = undefined;
      if (!context.internalDiagnostics) {
        api.logger.warn('performance trace diagnostic stream unavailable');
        return;
      }
      stopDiagnostics = context.internalDiagnostics.onEvent((event: DiagnosticEventPayload) => {
        const traceId = diagnosticTraceId(event, untracedModelCallTraceIds);
        if (!traceId || !allow(traceId)) return;
        const now = performance.now();
        if (event.type === 'model.call.started') {
          start(traceId, now);
          emit({ traceId, trace: traceContextOf(event), spanKey: traceId + ':model-call-start:' + event.seq,
            name: 'model.call.started', startAt: now, endAt: now,
            attributes: { phase: 'model', provider: event.provider, modelId: event.model,
              api: event.api, transport: event.transport, observationUnit: event.observationUnit,
              traceCorrelation: traceIdOf(event) ? 'correlated' : 'untraced' } });
        } else if (event.type === 'model.call.completed') {
          emit({ traceId, trace: traceContextOf(event), spanKey: traceId + ':model-call-complete:' + event.seq,
            name: 'model.call.completed', startAt: now - event.durationMs, endAt: now, durationMs: event.durationMs,
            attributes: { phase: 'model', provider: event.provider, modelId: event.model,
              requestBytes: event.requestPayloadBytes, responseBytes: event.responseStreamBytes,
              timeToFirstByteMs: event.timeToFirstByteMs, api: event.api, transport: event.transport,
              observationUnit: event.observationUnit, traceCorrelation: traceIdOf(event) ? 'correlated' : 'untraced' } });
        } else if (event.type === 'model.call.error') {
          emit({ traceId, trace: traceContextOf(event), spanKey: traceId + ':model-call-error:' + event.seq,
            name: 'model.call.error', startAt: now - event.durationMs, endAt: now, durationMs: event.durationMs,
            status: 'error', attributes: { phase: 'model', provider: event.provider, modelId: event.model,
              requestBytes: event.requestPayloadBytes, responseBytes: event.responseStreamBytes,
              timeToFirstByteMs: event.timeToFirstByteMs, errorCategory: safeErrorCategory(event.errorCategory) ?? 'model_error',
              api: event.api, transport: event.transport, observationUnit: event.observationUnit,
              traceCorrelation: traceIdOf(event) ? 'correlated' : 'untraced' } });
        } else if (event.type === 'model.failover') {
          emit({ traceId, trace: traceContextOf(event), spanKey: traceId + ':model-failover:' + event.seq,
            name: 'model.failover', startAt: now, endAt: now, status: 'error',
            attributes: { phase: 'model', fromProvider: event.fromProvider, fromModel: event.fromModel,
              toProvider: event.toProvider, toModel: event.toModel, cascadeDepth: event.cascadeDepth,
              status: 'fallback', traceCorrelation: traceIdOf(event) ? 'correlated' : 'untraced' } });
        } else if (event.type === 'queue.lane.dequeue') {
          emit({ traceId, trace: event.trace, spanKey: traceId + ':queue:' + event.seq,
            name: 'queue.wait', startAt: now - event.waitMs, endAt: now, durationMs: event.waitMs,
            attributes: { phase: 'queue_wait', queueDepth: event.queueSize } });
        } else if (event.type === 'context.assembled') {
          emit({ traceId, trace: event.trace, spanKey: traceId + ':context-assembled:' + event.seq,
            name: 'context.assembled', startAt: now, endAt: now,
            attributes: { phase: 'context_assembled', contextChars: event.promptChars, messageCount: event.messageCount } });
        } else if (event.type === 'message.dispatch.completed') {
          emit({ traceId, trace: event.trace, spanKey: traceId + ':dispatch:' + event.seq,
            name: 'message.dispatch', startAt: now - event.durationMs, endAt: now, durationMs: event.durationMs,
            status: event.outcome === 'error' ? 'error' : 'ok',
            attributes: { phase: 'dispatch', status: event.outcome } });
        } else if (event.type === 'message.delivery.started') {
          const state = traces.get(traceId);
          if (state?.ingressStartedAt !== undefined && state.firstDeliveryStartAt === undefined) {
            state.firstDeliveryStartAt = now;
            emit({ traceId, trace: event.trace, spanKey: traceId + ':first-delivery:' + event.seq,
              name: 'delivery.first_payload_start', startAt: state.ingressStartedAt, endAt: now,
              attributes: { phase: 'delivery' } });
          }
        } else if (event.type === 'message.delivery.completed') {
          emit({ traceId, trace: event.trace, spanKey: traceId + ':delivery:' + event.seq,
            name: 'delivery.transport_send', startAt: now - event.durationMs, endAt: now, durationMs: event.durationMs,
            attributes: { phase: 'delivery', resultCount: event.resultCount } });
        } else if (event.type === 'message.delivery.error') {
          emit({ traceId, trace: event.trace, spanKey: traceId + ':delivery-error:' + event.seq,
            name: 'delivery.transport_send', startAt: now - event.durationMs, endAt: now, durationMs: event.durationMs,
            status: 'error', attributes: { phase: 'delivery', errorCategory: safeErrorCategory(event.errorCategory) ?? 'delivery_error' } });
        }
      }, {
        include: ['model.call.started', 'model.call.completed', 'model.call.error', 'model.failover',
          'queue.lane.dequeue', 'context.assembled', 'message.dispatch.completed',
          'message.delivery.started', 'message.delivery.completed', 'message.delivery.error'],
      }, { includePrivateData: false });
    },
    stop() {
      stopDiagnostics?.();
      stopDiagnostics = undefined;
      untracedModelCallTraceIds.clear();
    },
  });

  api.on('message_received', (event, context) => {
    const traceId = hookTraceIdOf(event, context);
    if (!traceId || !allow(traceId)) return;
    const now = performance.now();
    start(traceId, now).ingressStartedAt = now;
    emit({ traceId, trace: traceContextOf(event, context), spanKey: traceId + ':ingress',
      name: 'message.received_hook', startAt: now, endAt: now,
      attributes: { phase: 'ingress', traceCorrelation: hookTraceCorrelation(event, context) } });
  });

  api.on('before_prompt_build', (_event, context) => {
    const traceId = hookTraceIdOf(context);
    if (!traceId || !allow(traceId)) return;
    start(traceId).contextStartedAt = performance.now();
  });

  api.on('llm_input', (event, context) => {
    const traceId = hookTraceIdOf(event, context);
    if (!traceId || !allow(traceId)) return;
    const now = performance.now();
    const state = start(traceId);
    const startedAt = state.contextStartedAt ?? state.startedAt;
    emit({ traceId, trace: traceContextOf(context), spanKey: traceId + ':context:' + event.runId,
      name: 'context.preparation', startAt: startedAt, endAt: now,
      attributes: { phase: 'context_preparation', traceCorrelation: hookTraceCorrelation(event, context) } });
  });

  api.on('model_call_started', (event, context) => {
    const traceId = hookTraceIdOf(event, context);
    if (!traceId || !allow(traceId)) return;
    const key = modelStartKey(traceId, event.callId);
    modelStarts.set(key, performance.now());
    if (modelStarts.size > 20_000) modelStarts.delete(modelStarts.keys().next().value!);
  });

  api.on('model_call_ended', (event, context) => {
    const traceId = hookTraceIdOf(event, context);
    if (!traceId || !allow(traceId)) return;
    const key = modelStartKey(traceId, event.callId);
    const endedAt = performance.now();
    const startedAt = modelStarts.get(key) ?? endedAt - event.durationMs;
    modelStarts.delete(key);
    emit({ traceId, trace: traceContextOf(context), spanKey: traceId + ':model:' + event.callId,
      name: 'model.wait', startAt: startedAt, endAt: endedAt, durationMs: event.durationMs,
      status: event.outcome === 'completed' ? 'ok' : 'error',
      attributes: {
        provider: event.provider,
        modelId: event.model,
        requestBytes: event.requestPayloadBytes,
        responseBytes: event.responseStreamBytes,
        timeToFirstByteMs: event.timeToFirstByteMs,
        errorCategory: event.errorCategory ?? event.failureKind,
        traceCorrelation: hookTraceCorrelation(event, context),
      } });
  });

  api.on('llm_output', (event, context) => {
    const traceId = hookTraceIdOf(event, context);
    if (!traceId || !allow(traceId)) return;
    const now = performance.now();
    emit({ traceId, trace: traceContextOf(context), spanKey: traceId + ':model-config:' + event.runId,
      name: 'model.effective_config', startAt: now, endAt: now,
      attributes: { provider: event.provider, modelId: event.model, reasoningLevel: event.reasoningEffort,
        traceCorrelation: hookTraceCorrelation(event, context) } });
  });

  api.on('before_tool_call', (event, context) => {
    const traceId = hookTraceIdOf(event, context);
    if (!traceId || !event.toolCallId) return;
    const trace = traceContextOf(event, context);
    const links = toolTraceLinks.get(event.toolCallId) ?? [];
    if (links.length >= 64) return;
    links.push({ traceId, runId: event.runId ?? context.runId, startedAt: performance.now(),
      ...(trace?.spanId && /^[a-f0-9]{16}$/u.test(trace.spanId) ? { parentSpanId: trace.spanId } : {}),
      correlation: hookTraceCorrelation(event, context) });
    toolTraceLinks.set(event.toolCallId, links);
    if (toolTraceLinks.size > 20_000) toolTraceLinks.delete(toolTraceLinks.keys().next().value!);
  });

  api.on('after_tool_call', (event, context) => {
    if (!event.toolCallId) return;
    const links = toolTraceLinks.get(event.toolCallId) ?? [];
    const native = traceIdOf(event, context);
    const runId = event.runId ?? context.runId;
    const toolTraceLink = native ? links.find(item => item.traceId === native)
      : runId ? links.find(item => item.runId === runId) : links.length === 1 ? links[0] : undefined;
    if (toolTraceLink) links.splice(links.indexOf(toolTraceLink), 1);
    if (!links.length) toolTraceLinks.delete(event.toolCallId);
    const traceId = toolTraceLink?.traceId ?? hookTraceIdOf(event, context) ?? randomBytes(16).toString('hex');
    if (!allow(traceId)) return;
    const now = performance.now();
    const startedAt = toolTraceLink?.startedAt ?? now - (event.durationMs ?? 0);
    const status = (event.result as { details?: { status?: unknown } } | undefined)?.details?.status;
    emit({ traceId, trace: traceContextOf(context), spanKey: traceId + ':tool:' + event.toolCallId,
      name: 'tool.execution', startAt: startedAt, endAt: now, durationMs: event.durationMs,
      status: event.error ? 'error' : 'ok',
      attributes: { toolName: event.toolName, toolExecutionId: nativeSpanId(event.toolCallId),
        ...(status === 'forbidden' || status === 'in_progress' || status === 'unknown' ? { status } : {}),
        traceCorrelation: toolTraceLink?.correlation ?? hookTraceCorrelation(event, context),
        ...(event.error ? { errorCategory: safeErrorCategory(event.error) ?? 'tool_error' } : {}) } });
  });

  api.on('agent_end', (event, context) => {
    const traceId = hookTraceIdOf(event, context);
    if (!traceId || !allow(traceId)) return;
    const now = performance.now();
    const state = start(traceId);
    emit({ traceId, trace: traceContextOf(context), spanKey: traceId + ':agent_end',
      name: 'agent.total', startAt: state.startedAt, endAt: now, durationMs: event.durationMs,
      status: event.success ? 'ok' : 'error',
      attributes: { phase: 'agent', traceCorrelation: hookTraceCorrelation(event, context),
        ...(event.error ? { errorCategory: safeErrorCategory(event.error) ?? 'agent_error' } : {}) } });
  });

  api.on('reply_payload_sending', (_event, context) => {
    const traceId = hookTraceIdOf(context);
    if (!traceId || !allow(traceId)) return;
    start(traceId).replyStartedAt = performance.now();
  });

  api.on('message_sent', (event, context) => {
    const traceId = hookTraceIdOf(event, context);
    if (!traceId || !allow(traceId)) return;
    const now = performance.now();
    const state = traces.get(traceId);
    if (state?.replyStartedAt !== undefined) {
      emit({ traceId, trace: traceContextOf(event, context), spanKey: traceId + ':delivery',
        name: 'delivery.send_result', startAt: state.replyStartedAt, endAt: now,
        status: event.success ? 'ok' : 'error',
        attributes: { phase: 'delivery', traceCorrelation: hookTraceCorrelation(event, context),
          ...(event.error ? { errorCategory: safeErrorCategory(event.error) ?? 'delivery_error' } : {}) } });
    }
    traces.delete(traceId);
  });

  api.on('gateway_stop', () => {
    stopDiagnostics?.();
    stopDiagnostics = undefined;
    untracedModelCallTraceIds.clear();
    toolTraceLinks.clear();
    closeOutput();
  });

  return toolTraceRunner;
}
