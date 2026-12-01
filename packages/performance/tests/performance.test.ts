import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  createJsonlTraceSink,
  summarizeSpanDurations,
  createModelLockFetch,
  runBenchmarkSuite,
  verifyModelLockEvidence,
  withSpan,
  withTrace,
  type ModelLockEvidence,
  type SpanEvent,
} from '../src/index.js';

test('private trace writer resolves symlinked parent directories before writing', () => {
  const directory = mkdtempSync(join(tmpdir(), 'amadeus-performance-path-'));
  try {
    symlinkSync(process.cwd(), join(directory, 'workspace-alias'));
    assert.throws(() => createJsonlTraceSink(join(directory, 'workspace-alias', 'trace.jsonl')),
      /outside_working_tree/u);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('trace spans propagate through async work and reject sensitive attributes', async () => {
  const events: SpanEvent[] = [];
  await withTrace({ traceId: '0123456789abcdef0123456789abcdef', sink: event => events.push(event) }, async () => {
    await Promise.all([
      withSpan('session.load', async () => Promise.resolve(), { phase: 'session_load' }),
      withSpan('tool.execute', async () => Promise.resolve(), { toolName: 'fixture_read', toolExecutionId: 'exec-1', resultBytes: 32 }),
    ]);
  });
  assert.equal(events.length, 2);
  assert.deepEqual(new Set(events.map(event => event.traceId)), new Set(['0123456789abcdef0123456789abcdef']));
  assert.ok(events.every(event => event.parentSpanId === null));
  await assert.rejects(withTrace({ sink: () => undefined }, () =>
    withSpan('bad', async () => undefined, { prompt: 'must not be recorded' })));
});

test('trace spans can attach to a validated native parent span', async () => {
  const events: SpanEvent[] = [];
  await withTrace({ traceId: '0123456789abcdef0123456789abcdef', parentSpanId: '1234567890abcdef',
    sink: event => events.push(event) }, async () => {
    await withSpan('tool.handler', async () => undefined);
  });
  assert.equal(events[0]?.parentSpanId, '1234567890abcdef');
  await assert.rejects(withTrace({ parentSpanId: 'not-a-span', sink: () => undefined }, async () => undefined),
    /performance_parent_span_id_invalid/u);
});

test('span summaries include percentiles and failures without error messages', async () => {
  const events: SpanEvent[] = [];
  await withTrace({ sink: event => events.push(event) }, async () => {
    await withSpan('work', async () => undefined);
    await assert.rejects(withSpan('work', async () => {
      throw Object.assign(new Error('private error text'), { code: 'fixture_failure' });
    }));
  });
  const summary = summarizeSpanDurations(events).work;
  assert.equal(summary?.count, 2);
  assert.equal(summary?.errorRate, 0.5);
  assert.ok((summary?.p99Ms ?? -1) >= (summary?.p50Ms ?? 0));
  assert.ok(!JSON.stringify(events).includes('private error text'));
});

const evidence = (event: ModelLockEvidence['event'], source: ModelLockEvidence['source']): ModelLockEvidence => ({
  schema: 'amadeus-model-lock-evidence/v1', event, source, requestId: 'req-1',
  modelId: 'gpt-6.1-terra', reasoningLevel: 'low', callKind: 'primary', fallback: false,
});

test('model lock accepts only paired fixed-model outbound and upstream evidence', () => {
  assert.equal(verifyModelLockEvidence([
    evidence('model_request', 'outbound_request'), evidence('model_response', 'upstream_response'),
  ]).valid, true);
  assert.deepEqual(verifyModelLockEvidence([
    evidence('model_request', 'outbound_request'),
    { ...evidence('model_response', 'upstream_response'), modelId: 'another-model' },
  ]).violations, ['model_id_mismatch']);
  assert.ok(verifyModelLockEvidence([
    evidence('model_request', 'outbound_request'),
    { ...evidence('model_response', 'upstream_response'), callKind: 'embedding' },
  ]).violations.includes('auxiliary_model_call_detected'));
});

test('model lock records the fixed 9Router route alias without changing the accepted model identity', () => {
  const routedRequest: ModelLockEvidence = {
    ...evidence('model_request', 'outbound_request'), routedModelId: 'cx/gpt-6.1-terra',
  };
  const routedResponse: ModelLockEvidence = {
    ...evidence('model_response', 'upstream_response'), routedModelId: 'cx/gpt-6.1-terra',
  };
  const mismatchedResponse: ModelLockEvidence = {
    ...routedResponse, routedModelId: 'another-route',
  };
  assert.equal(verifyModelLockEvidence([routedRequest, routedResponse]).valid, true);
  assert.ok(verifyModelLockEvidence([
    routedRequest, mismatchedResponse,
  ]).violations.includes('model_route_alias_mismatch'));
});

test('model lock accepts upstream timing only on a non-negative model response', () => {
  const request = evidence('model_request', 'outbound_request');
  const response: ModelLockEvidence = {
    ...evidence('model_response', 'upstream_response'), upstreamDurationMs: 12.5,
  };
  assert.equal(verifyModelLockEvidence([request, response]).valid, true);
  assert.ok(verifyModelLockEvidence([
    request, { ...response, upstreamDurationMs: Number.NaN },
  ]).violations.includes('upstream_duration_invalid'));
  assert.ok(verifyModelLockEvidence([
    { ...request, upstreamDurationMs: 1 }, response,
  ]).violations.includes('upstream_duration_invalid'));
});

test('model locked fetch audits real serialized request fields and upstream model, without storing content', async () => {
  const records: ModelLockEvidence[] = [];
  let forwarded = false;
  const delegate = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    forwarded = true;
    assert.equal(init?.redirect, 'error');
    return new Response(JSON.stringify({ id: 'provider-request', model: 'gpt-6.1-terra', choices: [{ message: { content: 'private answer' } }] }), {
      headers: { 'content-type': 'application/json' },
    });
  }) as typeof fetch;
  const lockedFetch = createModelLockFetch(delegate, event => records.push(event));
  const response = await lockedFetch('https://model.example/v1/chat/completions', {
    method: 'POST',
    body: JSON.stringify({ model: 'gpt-6.1-terra', reasoning_effort: 'low', messages: [{ content: 'private prompt' }] }),
  });
  assert.equal(response.status, 200);
  assert.equal(forwarded, true);
  assert.equal(verifyModelLockEvidence(records).valid, true);
  assert.ok(!JSON.stringify(records).includes('private prompt'));
  assert.ok(!JSON.stringify(records).includes('private answer'));
});

test('model locked fetch rejects a wrong model before network access', async () => {
  let forwarded = false;
  const delegate = (async () => {
    forwarded = true;
    return new Response('{}');
  }) as typeof fetch;
  const lockedFetch = createModelLockFetch(delegate, () => undefined);
  await assert.rejects(lockedFetch('https://model.example/v1/chat/completions', {
    method: 'POST',
    body: JSON.stringify({ model: 'other-model', reasoning_effort: 'low' }),
  }), /request_rejected/u);
  assert.equal(forwarded, false);
});

test('benchmark suite separates warmups and keeps failed measurements in statistics', async () => {
  let executions = 0;
  const samples: Array<{ sampleType: string; outcome: string }> = [];
  const result = await runBenchmarkSuite({
    profile: 'engineering',
    scenarios: [{
      name: 'fixture.operation',
      run: async () => withSpan('fixture.inner', async () => {
        executions += 1;
        if (executions === 3) throw Object.assign(new Error('private'), { code: 'fixture_failure' });
        return { resultBytes: 24 };
      }),
    }],
    warmupIterations: 1,
    measurementIterations: 2,
    metadata: {
      gitSha: 'fixture',
      sourceState: 'clean',
      configFingerprint: 'fixture-config',
      environmentFingerprint: 'fixture-environment',
      environment: { mode: 'fixture' },
    },
    writeSample: sample => samples.push({ sampleType: sample.sampleType, outcome: sample.outcome }),
  });
  assert.deepEqual(samples.map(sample => sample.sampleType), ['warmup', 'measurement', 'measurement']);
  assert.equal(result.scenarios['fixture.operation']?.count, 2);
  assert.equal(result.scenarios['fixture.operation']?.errorRate, 0.5);
  assert.equal(result.scenarios['fixture.operation']?.samples[1]?.errorCategory, 'fixture_failure');
  assert.equal(result.spans['fixture.inner']?.count, 3);
  assert.equal(result.measurementSpans['fixture.inner']?.count, 2);
  assert.equal(result.warmupSpans['fixture.inner']?.count, 1);
});

test('fixed-model benchmarks fail before running unless an egress audit session can start', async () => {
  let ran = false;
  await assert.rejects(runBenchmarkSuite({
    profile: 'fixed-model',
    scenarios: [{ name: 'fixture.model', expectedModelRequests: 1, run: async () => { ran = true; } }],
    warmupIterations: 0,
    measurementIterations: 1,
    metadata: {
      gitSha: 'fixture',
      sourceState: 'clean',
      configFingerprint: 'fixture-config',
      environmentFingerprint: 'fixture-environment',
      environment: { mode: 'fixture' },
    },
  }), /complete_process_egress_audit/u);
  assert.equal(ran, false);
});

test('fixed-model benchmarks require a bounded per-invocation request budget before starting audit', async () => {
  let ran = false;
  let auditStarted = false;
  await assert.rejects(runBenchmarkSuite({
    profile: 'fixed-model',
    scenarios: [{ name: 'fixture.model', run: async () => { ran = true; } }],
    warmupIterations: 0,
    measurementIterations: 1,
    metadata: {
      gitSha: 'fixture',
      sourceState: 'clean',
      configFingerprint: 'fixture-config',
      environmentFingerprint: 'fixture-environment',
      environment: { mode: 'fixture' },
    },
    startModelAudit: async () => {
      auditStarted = true;
      throw new Error('fixture_audit_should_not_start');
    },
  }), /performance_model_request_budget_invalid/u);
  assert.equal(auditStarted, false);
  assert.equal(ran, false);
});

test('fixed-model audit starts before scenarios and stops before evidence verification', async () => {
  const order: string[] = [];
  const result = await runBenchmarkSuite({
    profile: 'fixed-model',
    scenarios: [{ name: 'fixture.model', expectedModelRequests: 1, run: async () => {
      order.push('scenario');
      return undefined;
    } }],
    warmupIterations: 0,
    measurementIterations: 1,
    metadata: {
      gitSha: 'fixture',
      sourceState: 'clean',
      configFingerprint: 'fixture-config',
      environmentFingerprint: 'fixture-environment',
      environment: { mode: 'fixture' },
    },
    startModelAudit: async () => {
      order.push('audit-start');
      return {
        coverage: 'complete-process-egress',
        stopAndCollectEvidence: async () => {
          order.push('audit-stop-and-collect');
          return [evidence('model_request', 'outbound_request'), evidence('model_response', 'upstream_response')];
        },
      };
    },
  });
  assert.deepEqual(order, ['audit-start', 'scenario', 'audit-stop-and-collect']);
  assert.equal(result.modelLock?.valid, true);
});

test('fixed-model audit startup failure prevents any scenario from running', async () => {
  let ran = false;
  await assert.rejects(runBenchmarkSuite({
    profile: 'fixed-model',
    scenarios: [{ name: 'fixture.model', expectedModelRequests: 1, run: async () => { ran = true; } }],
    warmupIterations: 0,
    measurementIterations: 1,
    metadata: {
      gitSha: 'fixture',
      sourceState: 'clean',
      configFingerprint: 'fixture-config',
      environmentFingerprint: 'fixture-environment',
      environment: { mode: 'fixture' },
    },
    startModelAudit: async () => { throw new Error('fixture_audit_start_failed'); },
  }), /fixture_audit_start_failed/u);
  assert.equal(ran, false);
});

test('fixed-model audit with incomplete coverage is stopped before any scenario runs', async () => {
  const order: string[] = [];
  let ran = false;
  await assert.rejects(runBenchmarkSuite({
    profile: 'fixed-model',
    scenarios: [{ name: 'fixture.model', expectedModelRequests: 1, run: async () => { ran = true; } }],
    warmupIterations: 0,
    measurementIterations: 1,
    metadata: {
      gitSha: 'fixture',
      sourceState: 'clean',
      configFingerprint: 'fixture-config',
      environmentFingerprint: 'fixture-environment',
      environment: { mode: 'fixture' },
    },
    startModelAudit: async () => ({
      coverage: 'process-only' as 'complete-process-egress',
      stopAndCollectEvidence: async () => {
        order.push('audit-stop-and-collect');
        return [];
      },
    }),
  }), /audit_not_ready/u);
  assert.deepEqual(order, ['audit-stop-and-collect']);
  assert.equal(ran, false);
});

test('fixed-model audit rejects extra same-model calls beyond the scenario request budget', async () => {
  await assert.rejects(runBenchmarkSuite({
    profile: 'fixed-model',
    scenarios: [{ name: 'fixture.model', expectedModelRequests: 1, run: async () => undefined }],
    warmupIterations: 0,
    measurementIterations: 1,
    metadata: {
      gitSha: 'fixture',
      sourceState: 'clean',
      configFingerprint: 'fixture-config',
      environmentFingerprint: 'fixture-environment',
      environment: { mode: 'fixture' },
    },
    startModelAudit: async () => ({
      coverage: 'complete-process-egress',
      stopAndCollectEvidence: async () => [
        evidence('model_request', 'outbound_request'),
        evidence('model_response', 'upstream_response'),
        { ...evidence('model_request', 'outbound_request'), requestId: 'req-2' },
        { ...evidence('model_response', 'upstream_response'), requestId: 'req-2' },
      ],
    }),
  }), /model_request_count_mismatch/u);
});
