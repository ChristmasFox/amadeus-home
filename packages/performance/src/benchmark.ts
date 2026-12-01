import { randomUUID } from 'node:crypto';
import { PerformanceObserver, monitorEventLoopDelay, performance } from 'node:perf_hooks';
import { withSpan, withTrace, summarizeSpanDurations, type SpanEvent, type TraceSink } from './trace.js';
import { verifyModelLockEvidence, type ModelLockEvidence } from './model-lock.js';

export interface BenchmarkScenario {
  name: string;
  /** Number of fixed-model egress requests expected for each invocation. */
  expectedModelRequests?: number;
  run: () => Promise<void | { resultBytes?: number }>;
}

export interface BenchmarkSample {
  schema: 'amadeus-performance-sample/v1';
  runId: string;
  scenario: string;
  sampleType: 'warmup' | 'measurement';
  iteration: number;
  startedAt: string;
  durationMs: number;
  outcome: 'ok' | 'error';
  resultBytes?: number;
  errorCategory?: string;
  cpuUserMs: number;
  cpuSystemMs: number;
  rssBytes: number;
  rssDeltaBytes: number;
  heapUsedBytes: number;
  heapUsedDeltaBytes: number;
  gcCount: number;
  gcDurationMs: number;
}

export interface BenchmarkSuiteResult {
  schema: 'amadeus-performance-summary/v1';
  runId: string;
  profile: 'engineering' | 'fixed-model';
  startedAt: string;
  metadata: {
    gitSha: string;
    sourceState: 'clean' | 'dirty';
    configFingerprint: string;
    environmentFingerprint: string;
    environment: Record<string, string | number | boolean>;
  };
  warmupsPerScenario: number;
  measurementsPerScenario: number;
  eventLoopLagP95Ms: number | null;
  eventLoopLagSampleCount: number;
  scenarios: Record<string, {
    count: number;
    errorRate: number;
    minMs: number;
    maxMs: number;
    p50Ms: number;
    p95Ms: number;
    p99Ms: number;
    samples: BenchmarkSample[];
    system: {
      cpuUserMs: Record<'min' | 'max' | 'p50' | 'p95' | 'p99', number>;
      cpuSystemMs: Record<'min' | 'max' | 'p50' | 'p95' | 'p99', number>;
      rssBytes: Record<'min' | 'max' | 'p50' | 'p95' | 'p99', number>;
      heapUsedBytes: Record<'min' | 'max' | 'p50' | 'p95' | 'p99', number>;
      gcCountTotal: number;
      gcDurationMsTotal: number;
    };
  }>;
  modelLock?: ReturnType<typeof verifyModelLockEvidence>;
  expectedModelRequestCount?: number;
  spans: ReturnType<typeof summarizeSpanDurations>;
  measurementSpans: ReturnType<typeof summarizeSpanDurations>;
  warmupSpans: ReturnType<typeof summarizeSpanDurations>;
}

export interface ModelAuditSession {
  coverage: 'complete-process-egress';
  stopAndCollectEvidence: () => Promise<readonly ModelLockEvidence[]>;
}

function safeCategory(error: unknown): string {
  const candidate = error && typeof error === 'object'
    ? error as { code?: unknown; name?: unknown } : undefined;
  const value = typeof candidate?.code === 'string' ? candidate.code : candidate?.name;
  if (typeof value !== 'string') return 'error';
  const normalized = value.toLowerCase();
  if (normalized.includes('timeout')) return 'timeout';
  if (normalized.includes('abort')) return 'aborted';
  if (normalized.includes('cancel')) return 'cancelled';
  if (normalized.includes('network') || normalized.includes('fetch') || normalized.includes('socket')) return 'network_error';
  if (normalized.includes('authorization') || normalized.includes('permission')) return 'authorization_error';
  if (value === 'TypeError' || value === 'RangeError' || value === 'SyntaxError' || value === 'ReferenceError') return value;
  if (/^(?:performance|fixture)_[a-z0-9_]{1,48}$/u.test(value)) return value;
  return 'error';
}

function summarize(samples: BenchmarkSample[]): Omit<BenchmarkSuiteResult['scenarios'][string], 'samples'> {
  const durations = samples.map(sample => sample.durationMs).sort((a, b) => a - b);
  const percentile = (p: number) => durations[Math.max(0, Math.ceil(durations.length * p) - 1)] ?? 0;
  return {
    count: samples.length,
    errorRate: samples.filter(sample => sample.outcome === 'error').length / samples.length,
    minMs: durations[0] ?? 0,
    maxMs: durations.at(-1) ?? 0,
    p50Ms: percentile(0.50),
    p95Ms: percentile(0.95),
    p99Ms: percentile(0.99),
    system: {
      cpuUserMs: distribution(samples.map(sample => sample.cpuUserMs)),
      cpuSystemMs: distribution(samples.map(sample => sample.cpuSystemMs)),
      rssBytes: distribution(samples.map(sample => sample.rssBytes)),
      heapUsedBytes: distribution(samples.map(sample => sample.heapUsedBytes)),
      gcCountTotal: samples.reduce((sum, sample) => sum + sample.gcCount, 0),
      gcDurationMsTotal: samples.reduce((sum, sample) => sum + sample.gcDurationMs, 0),
    },
  };
}

function distribution(input: number[]): Record<'min' | 'max' | 'p50' | 'p95' | 'p99', number> {
  const values = [...input].sort((a, b) => a - b);
  const percentile = (p: number) => values[Math.max(0, Math.ceil(values.length * p) - 1)] ?? 0;
  return {
    min: values[0] ?? 0,
    max: values.at(-1) ?? 0,
    p50: percentile(0.50),
    p95: percentile(0.95),
    p99: percentile(0.99),
  };
}

export async function runBenchmarkSuite(input: {
  profile: 'engineering' | 'fixed-model';
  scenarios: readonly BenchmarkScenario[];
  warmupIterations: number;
  measurementIterations: number;
  metadata: BenchmarkSuiteResult['metadata'];
  writeSample?: (sample: BenchmarkSample) => void;
  traceSink?: TraceSink;
  startModelAudit?: () => Promise<ModelAuditSession>;
}): Promise<BenchmarkSuiteResult> {
  if (!input.scenarios.length || input.scenarios.length > 100) throw new Error('performance_scenarios_invalid');
  if (input.profile !== 'engineering' && input.profile !== 'fixed-model') throw new Error('performance_profile_invalid');
  if (!Number.isInteger(input.warmupIterations) || input.warmupIterations < 0 || input.warmupIterations > 1000) {
    throw new Error('performance_warmup_count_invalid');
  }
  if (!Number.isInteger(input.measurementIterations) || input.measurementIterations < 1 || input.measurementIterations > 10_000) {
    throw new Error('performance_measurement_count_invalid');
  }
  for (const scenario of input.scenarios) {
    if (!/^[a-z][a-z0-9_.-]{0,79}$/u.test(scenario.name)) throw new Error('performance_scenario_name_invalid');
    if (input.profile === 'fixed-model'
      && (!Number.isSafeInteger(scenario.expectedModelRequests) || (scenario.expectedModelRequests ?? 0) < 1
        || (scenario.expectedModelRequests ?? 0) > 1000)) {
      throw new Error('performance_model_request_budget_invalid');
    }
  }
  const startedAt = new Date().toISOString();
  const runId = randomUUID();
  const spanEvents: SpanEvent[] = [];
  const sampleTypesByTraceId = new Map<string, BenchmarkSample['sampleType']>();
  let sinkErrors = 0;
  const sink: TraceSink = event => {
    spanEvents.push(event);
    try { input.traceSink?.(event); } catch { sinkErrors += 1; }
  };
  const allSamples: BenchmarkSample[] = [];
  let gcCount = 0;
  let gcDurationMs = 0;
  const gcObserver = new PerformanceObserver(list => {
    for (const entry of list.getEntries()) {
      gcCount += 1;
      gcDurationMs += entry.duration;
    }
  });
  gcObserver.observe({ entryTypes: ['gc'] });
  const eventLoop = monitorEventLoopDelay({ resolution: 10 });
  eventLoop.enable();
  let modelAuditSession: ModelAuditSession | undefined;
  let modelAuditEvidence: readonly ModelLockEvidence[] | undefined;
  const sampleTypes: BenchmarkSample['sampleType'][] = [
    ...Array.from({ length: input.warmupIterations }, () => 'warmup' as const),
    ...Array.from({ length: input.measurementIterations }, () => 'measurement' as const),
  ];

  try {
    if (input.profile === 'fixed-model') {
      if (!input.startModelAudit) {
        throw new Error('performance_model_profile_requires_complete_process_egress_audit');
      }
      const session = await input.startModelAudit();
      if (!session || session.coverage !== 'complete-process-egress'
        || typeof session.stopAndCollectEvidence !== 'function') {
        try {
          if (typeof session?.stopAndCollectEvidence === 'function') await session.stopAndCollectEvidence();
        } catch { /* Preserve the preflight rejection. */ }
        throw new Error('performance_model_profile_audit_not_ready');
      }
      modelAuditSession = session;
    }
    for (const scenario of input.scenarios) {
      for (const [index, sampleType] of sampleTypes.entries()) {
        const traceId = randomUUID().replaceAll('-', '');
        sampleTypesByTraceId.set(traceId, sampleType);
        const gcCountBefore = gcCount;
        const gcDurationBefore = gcDurationMs;
        const startedAtSample = new Date().toISOString();
        let outcome: BenchmarkSample['outcome'] = 'ok';
        let resultBytes: number | undefined;
        let errorCategory: string | undefined;
        let durationMs = 0;
        let cpuUserMs = 0;
        let cpuSystemMs = 0;
        let rssBytes = 0;
        let rssDeltaBytes = 0;
        let heapUsedBytes = 0;
        let heapUsedDeltaBytes = 0;
        await withTrace({ traceId, sink }, async () => {
          try {
            await withSpan('benchmark.scenario', async () => {
              const started = performance.now();
              const cpuBefore = process.cpuUsage();
              const memoryBefore = process.memoryUsage();
              try {
                const result = await scenario.run();
                if (result && result.resultBytes !== undefined) {
                  if (!Number.isFinite(result.resultBytes) || result.resultBytes < 0) throw new Error('performance_result_bytes_invalid');
                  resultBytes = result.resultBytes;
                }
              } finally {
                durationMs = Math.max(0, performance.now() - started);
                const cpuAfter = process.cpuUsage(cpuBefore);
                const memoryAfter = process.memoryUsage();
                cpuUserMs = cpuAfter.user / 1000;
                cpuSystemMs = cpuAfter.system / 1000;
                rssBytes = memoryAfter.rss;
                rssDeltaBytes = memoryAfter.rss - memoryBefore.rss;
                heapUsedBytes = memoryAfter.heapUsed;
                heapUsedDeltaBytes = memoryAfter.heapUsed - memoryBefore.heapUsed;
              }
            }, { phase: scenario.name, mode: input.profile, sampleType, iteration: index + 1 });
          } catch (error) {
            outcome = 'error';
            errorCategory = safeCategory(error);
          }
        });
        await new Promise<void>(resolve => setImmediate(resolve));
        const sample: BenchmarkSample = {
          schema: 'amadeus-performance-sample/v1',
          runId,
          scenario: scenario.name,
          sampleType,
          iteration: index + 1,
          startedAt: startedAtSample,
          durationMs,
          outcome,
          ...(resultBytes !== undefined ? { resultBytes } : {}),
          ...(errorCategory ? { errorCategory } : {}),
          cpuUserMs,
          cpuSystemMs,
          rssBytes,
          rssDeltaBytes,
          heapUsedBytes,
          heapUsedDeltaBytes,
          gcCount: gcCount - gcCountBefore,
          gcDurationMs: Math.max(0, gcDurationMs - gcDurationBefore),
        };
        allSamples.push(sample);
        try { input.writeSample?.(sample); } catch { sinkErrors += 1; }
      }
    }
  } finally {
    eventLoop.disable();
    gcObserver.disconnect();
    if (modelAuditSession) modelAuditEvidence = await modelAuditSession.stopAndCollectEvidence();
  }

  if (sinkErrors > 0) throw new Error('performance_output_sink_failed');
  let modelLock: ReturnType<typeof verifyModelLockEvidence> | undefined;
  let expectedModelRequestCount: number | undefined;
  if (input.profile === 'fixed-model') {
    modelLock = verifyModelLockEvidence(modelAuditEvidence ?? []);
    expectedModelRequestCount = input.scenarios.reduce((total, scenario) =>
      total + (scenario.expectedModelRequests ?? 0) * (input.warmupIterations + input.measurementIterations), 0);
    if (modelLock.requestCount !== expectedModelRequestCount) {
      modelLock = {
        ...modelLock,
        valid: false,
        violations: [...new Set([...modelLock.violations, 'model_request_count_mismatch'])].sort(),
      };
    }
    if (!modelLock.valid) throw new Error('performance_model_lock_evidence_invalid:' + modelLock.violations.join(','));
  }
  const measured = allSamples.filter(sample => sample.sampleType === 'measurement');
  const scenarios = Object.fromEntries(input.scenarios.map(scenario => {
    const samples = measured.filter(sample => sample.scenario === scenario.name);
    return [scenario.name, { ...summarize(samples), samples }];
  }));
  const summary: BenchmarkSuiteResult = {
    schema: 'amadeus-performance-summary/v1',
    runId,
    profile: input.profile,
    startedAt,
    metadata: input.metadata,
    warmupsPerScenario: input.warmupIterations,
    measurementsPerScenario: input.measurementIterations,
    eventLoopLagP95Ms: eventLoop.count > 0 && Number.isFinite(eventLoop.percentile(95))
      ? eventLoop.percentile(95) / 1e6 : null,
    eventLoopLagSampleCount: eventLoop.count,
    scenarios,
    spans: summarizeSpanDurations(spanEvents),
    measurementSpans: summarizeSpanDurations(spanEvents.filter(event =>
      sampleTypesByTraceId.get(event.traceId) === 'measurement')),
    warmupSpans: summarizeSpanDurations(spanEvents.filter(event =>
      sampleTypesByTraceId.get(event.traceId) === 'warmup')),
    ...(modelLock ? { modelLock } : {}),
    ...(expectedModelRequestCount !== undefined ? { expectedModelRequestCount } : {}),
  };
  return summary;
}
