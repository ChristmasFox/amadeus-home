import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { verifyModelLockEvidence } from '@agent/performance';
import type { OpenClawPluginApi } from 'openclaw/plugin-sdk/core';
import { registerPerformanceObservability } from '../src/performance-observability.js';

type Hook = (event: any, context?: any) => unknown;

function makeApi() {
  const hooks = new Map<string, Hook>();
  const services: any[] = [];
  const warnings: string[] = [];
  const api = {
    logger: { warn: (message: string) => warnings.push(message) },
    on: (name: string, handler: Hook) => hooks.set(name, handler),
    registerService: (service: any) => services.push(service),
  } as unknown as OpenClawPluginApi;
  return { api, hooks, services, warnings };
}

function saveEnvironment(keys: string[]): () => void {
  const previous = new Map(keys.map(key => [key, process.env[key]]));
  return () => {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
}

const traceEnvironment = ['AMADEUS_PERFORMANCE_TRACE_MODE', 'AMADEUS_PERFORMANCE_TRACE_PATH',
  'AMADEUS_PERFORMANCE_TRACE_SAMPLE_RATE', 'AMADEUS_PERFORMANCE_MODEL_LOCK', 'AMADEUS_PERFORMANCE_MODEL_AUDIT_PATH'];

test('unset performance options leave fetch, hooks and services untouched', t => {
  t.after(saveEnvironment(traceEnvironment));
  for (const key of traceEnvironment) delete process.env[key];
  const original = globalThis.fetch;
  const { api, hooks, services, warnings } = makeApi();
  assert.equal(registerPerformanceObservability(api), undefined);
  assert.equal(globalThis.fetch, original);
  assert.equal(hooks.size, 0);
  assert.deepEqual(services, []);
  assert.deepEqual(warnings, []);
});

test('Lab hooks keep a trace through send result and export only safe fields', async () => {
  const restoreEnvironment = saveEnvironment(traceEnvironment);
  const directory = mkdtempSync(join(tmpdir(), 'amadeus-performance-trace-'));
  chmodSync(directory, 0o700);
  const outputPath = join(directory, 'trace.jsonl');
  const privateMarkers = ['PRIVATE_MESSAGE', 'PRIVATE_SESSION', 'PRIVATE_PROMPT', 'PRIVATE_TOOL_ARGS', 'PRIVATE_TOOL_RESULT'];
  try {
    delete process.env.AMADEUS_PERFORMANCE_MODEL_LOCK;
    process.env.AMADEUS_PERFORMANCE_TRACE_MODE = 'full';
    process.env.AMADEUS_PERFORMANCE_TRACE_PATH = outputPath;
    process.env.AMADEUS_PERFORMANCE_TRACE_SAMPLE_RATE = '1';
    const { api, hooks, warnings } = makeApi();
    registerPerformanceObservability(api);
    assert.deepEqual(warnings, []);

    const traceId = 'a'.repeat(32);
    const context = { traceId, spanId: 'b'.repeat(16), sessionKey: privateMarkers[1] };
    hooks.get('message_received')!({ content: privateMarkers[0], sessionKey: privateMarkers[1] }, context);
    hooks.get('before_prompt_build')!({}, context);
    hooks.get('llm_input')!({ runId: 'run-fixture', prompt: privateMarkers[2], historyMessages: [] }, context);
    hooks.get('model_call_started')!({ callId: 'call-fixture', provider: 'fixture', model: 'gpt-6.1-terra' }, context);
    hooks.get('model_call_ended')!({ callId: 'call-fixture', provider: 'fixture', model: 'gpt-6.1-terra',
      durationMs: 12, outcome: 'completed', requestPayloadBytes: 100, responseStreamBytes: 200, timeToFirstByteMs: 4 }, context);
    hooks.get('llm_output')!({ runId: 'run-fixture', provider: 'fixture', model: 'gpt-6.1-terra', reasoningEffort: 'low' }, context);
    hooks.get('before_tool_call')!({ toolCallId: 'tool-fixture', toolName: 'lab_fixture', params: privateMarkers[3] }, context);
    hooks.get('after_tool_call')!({ toolCallId: 'tool-fixture', toolName: 'lab_fixture', result: privateMarkers[4], durationMs: 3 }, context);
    hooks.get('reply_payload_sending')!({ payload: { text: privateMarkers[4] } }, context);
    hooks.get('agent_end')!({ durationMs: 20, success: true }, context);
    await delay(8);
    hooks.get('message_sent')!({ success: true, content: privateMarkers[4] }, context);
    hooks.get('gateway_stop')!({}, context);

    const raw = readFileSync(outputPath, 'utf8');
    for (const marker of privateMarkers) assert.equal(raw.includes(marker), false, `${marker} must not be exported`);
    const events = raw.trim().split('\n').map(line => JSON.parse(line));
    const names = new Set(events.map(event => event.name));
    for (const name of ['message.received_hook', 'context.preparation', 'model.wait', 'model.effective_config',
      'tool.execution', 'agent.total', 'delivery.send_result']) assert.equal(names.has(name), true, name);
    const delivery = events.find(event => event.name === 'delivery.send_result');
    assert.ok(delivery.durationMs >= 5, 'send duration must include time elapsed after agent_end');
    assert.equal(events.find(event => event.name === 'model.effective_config').attributes.reasoningLevel, 'low');
    assert.ok(events.every(event => /^[a-f0-9]{32}$/u.test(event.traceId)));
    assert.equal(statSync(directory).mode & 0o077, 0);
    assert.equal(statSync(outputPath).mode & 0o077, 0);
  } finally {
    restoreEnvironment();
    rmSync(directory, { recursive: true, force: true });
  }
});

test('embedded agent hooks emit call-scoped spans when OpenClaw omits a native trace id', () => {
  const restoreEnvironment = saveEnvironment(traceEnvironment);
  const directory = mkdtempSync(join(tmpdir(), 'amadeus-performance-untraced-'));
  chmodSync(directory, 0o700);
  const outputPath = join(directory, 'trace.jsonl');
  const privateRunId = 'PRIVATE_EMBEDDED_RUN_ID';
  try {
    delete process.env.AMADEUS_PERFORMANCE_MODEL_LOCK;
    process.env.AMADEUS_PERFORMANCE_TRACE_MODE = 'full';
    process.env.AMADEUS_PERFORMANCE_TRACE_PATH = outputPath;
    const { api, hooks } = makeApi();
    registerPerformanceObservability(api);
    const context = { runId: privateRunId, sessionKey: 'PRIVATE_SESSION_KEY' };
    hooks.get('llm_input')!({ runId: privateRunId, prompt: 'PRIVATE_PROMPT' }, context);
    hooks.get('model_call_started')!({ runId: privateRunId, callId: 'PRIVATE_CALL_ID' }, context);
    hooks.get('model_call_ended')!({ runId: privateRunId, callId: 'PRIVATE_CALL_ID', provider: 'openai',
      model: 'gpt-6.1-terra', durationMs: 12, outcome: 'completed', requestPayloadBytes: 100,
      responseStreamBytes: 200, timeToFirstByteMs: 4 }, context);
    hooks.get('llm_output')!({ runId: privateRunId, provider: 'openai', model: 'gpt-6.1-terra',
      reasoningEffort: 'low' }, context);
    hooks.get('agent_end')!({ runId: privateRunId, durationMs: 20, success: true }, context);
    hooks.get('gateway_stop')!({});

    const raw = readFileSync(outputPath, 'utf8');
    for (const marker of [privateRunId, 'PRIVATE_SESSION_KEY', 'PRIVATE_PROMPT', 'PRIVATE_CALL_ID']) {
      assert.equal(raw.includes(marker), false, `${marker} must not be exported`);
    }
    const events = raw.trim().split('\n').map(line => JSON.parse(line));
    const runTraceIds = new Set(events.map(event => event.traceId));
    assert.equal(runTraceIds.size, 1, 'run-scoped hooks should share one synthetic trace id');
    assert.ok(events.some(event => event.name === 'model.wait'));
    assert.ok(events.some(event => event.name === 'model.effective_config'));
    assert.ok(events.some(event => event.name === 'agent.total'));
    assert.ok(events.every(event => event.attributes.traceCorrelation === 'untraced'));
  } finally {
    restoreEnvironment();
    rmSync(directory, { recursive: true, force: true });
  }
});

test('Lab diagnostic service captures queue and delivery metrics without private payloads', () => {
  const restoreEnvironment = saveEnvironment(traceEnvironment);
  const directory = mkdtempSync(join(tmpdir(), 'amadeus-performance-diagnostics-'));
  chmodSync(directory, 0o700);
  const outputPath = join(directory, 'trace.jsonl');
  try {
    delete process.env.AMADEUS_PERFORMANCE_MODEL_LOCK;
    process.env.AMADEUS_PERFORMANCE_TRACE_MODE = 'full';
    process.env.AMADEUS_PERFORMANCE_TRACE_PATH = outputPath;
    process.env.AMADEUS_PERFORMANCE_TRACE_SAMPLE_RATE = '1';
    const { api, hooks, services } = makeApi();
    registerPerformanceObservability(api);
    assert.equal(services.length, 1);
    let listener: ((event: any, metadata?: any, privateData?: any) => void) | undefined;
    let unsubscribed = false;
    services[0].start({ internalDiagnostics: {
      onEvent(callback: typeof listener, filter: any, options: any) {
        listener = callback;
        assert.ok(filter.include.includes('queue.lane.dequeue'));
        for (const eventType of ['model.call.started', 'model.call.completed', 'model.call.error', 'model.failover']) {
          assert.ok(filter.include.includes(eventType), eventType);
        }
        assert.ok(filter.include.includes('message.delivery.started'));
        assert.ok(filter.include.includes('message.delivery.completed'));
        assert.equal(options.includePrivateData, false);
        return () => { unsubscribed = true; };
      },
    } });

    const traceId = 'c'.repeat(32);
    const trace = { traceId, spanId: 'd'.repeat(16) };
    hooks.get('message_received')!({ content: 'PRIVATE_MESSAGE' }, trace);
    listener!({ type: 'queue.lane.dequeue', seq: 1, ts: Date.now(), trace, lane: 'main', queueSize: 2, waitMs: 33 }, {},
      { modelContent: { systemPrompt: 'PRIVATE_DIAGNOSTIC_PROMPT' } });
    listener!({ type: 'context.assembled', seq: 2, ts: Date.now(), trace, runId: 'private-run', provider: 'fixture',
      model: 'gpt-6.1-terra', messageCount: 8, historyTextChars: 400, historyImageBlocks: 0,
      maxMessageTextChars: 200, systemPromptChars: 300, promptChars: 900, promptImages: 0 }, {},
      { modelContent: { inputMessages: [{ content: 'PRIVATE_DIAGNOSTIC_PROMPT' }] } });
    listener!({ type: 'message.dispatch.completed', seq: 3, ts: Date.now(), trace, source: 'whatsapp',
      durationMs: 81, outcome: 'completed', sessionKey: 'PRIVATE_SESSION' }, {}, {});
    listener!({ type: 'message.delivery.started', seq: 4, ts: Date.now(), trace, channel: 'whatsapp',
      deliveryKind: 'text', sessionKey: 'PRIVATE_SESSION' }, {}, {});
    listener!({ type: 'message.delivery.completed', seq: 5, ts: Date.now(), trace, channel: 'whatsapp',
      deliveryKind: 'text', durationMs: 44, resultCount: 1, sessionKey: 'PRIVATE_SESSION' }, {}, {});
    listener!({ type: 'model.call.started', seq: 6, ts: Date.now(), runId: 'PRIVATE_RUN_ID', callId: 'PRIVATE_CALL_ID',
      sessionId: 'PRIVATE_SESSION', sessionKey: 'PRIVATE_SESSION', provider: 'openai', model: 'gpt-6.1-terra',
      api: 'responses', transport: 'openai', observationUnit: 'request' }, {},
    { modelContent: { systemPrompt: 'PRIVATE_DIAGNOSTIC_PROMPT' } });
    listener!({ type: 'model.call.completed', seq: 7, ts: Date.now(), runId: 'PRIVATE_RUN_ID', callId: 'PRIVATE_CALL_ID',
      sessionId: 'PRIVATE_SESSION', provider: 'openai', model: 'gpt-6.1-terra', api: 'responses',
      transport: 'openai', observationUnit: 'request', durationMs: 123, requestPayloadBytes: 456,
      responseStreamBytes: 789, timeToFirstByteMs: 45 }, {}, {});
    listener!({ type: 'model.failover', seq: 8, ts: Date.now(), trace, fromProvider: 'openai',
      fromModel: 'gpt-6.1-terra', toProvider: 'fixture', toModel: 'fixture/other', reason: 'PRIVATE_FALLBACK_REASON' }, {}, {});
    listener!({ type: 'model.call.error', seq: 9, ts: Date.now(), trace, runId: 'run-error', callId: 'call-error',
      provider: 'openai', model: 'gpt-6.1-terra', api: 'responses', durationMs: 17,
      errorCategory: 'network_timeout', failureKind: 'timeout' }, {}, {});
    services[0].stop({});
    hooks.get('gateway_stop')!({});

    const raw = readFileSync(outputPath, 'utf8');
    assert.equal(raw.includes('PRIVATE_DIAGNOSTIC_PROMPT'), false);
    assert.equal(raw.includes('PRIVATE_SESSION'), false);
    assert.equal(raw.includes('PRIVATE_CALL_ID'), false);
    assert.equal(raw.includes('PRIVATE_FALLBACK_REASON'), false);
    const events = raw.trim().split('\n').map(line => JSON.parse(line));
    assert.equal(events.find(event => event.name === 'queue.wait').durationMs, 33);
    assert.equal(events.find(event => event.name === 'context.assembled').attributes.contextChars, 900);
    assert.equal(events.find(event => event.name === 'message.dispatch').durationMs, 81);
    assert.ok(events.find(event => event.name === 'delivery.first_payload_start'));
    assert.equal(events.find(event => event.name === 'delivery.transport_send').durationMs, 44);
    const modelStart = events.find(event => event.name === 'model.call.started');
    const modelComplete = events.find(event => event.name === 'model.call.completed');
    assert.equal(modelStart.attributes.modelId, 'gpt-6.1-terra');
    assert.equal(modelStart.attributes.traceCorrelation, 'untraced');
    assert.equal(modelComplete.traceId, modelStart.traceId, 'untraced model lifecycle events share a synthetic trace');
    assert.equal(modelComplete.durationMs, 123);
    assert.equal(modelComplete.attributes.requestBytes, 456);
    assert.equal(modelComplete.attributes.responseBytes, 789);
    assert.equal(events.find(event => event.name === 'model.call.error').status, 'error');
    const failover = events.find(event => event.name === 'model.failover');
    assert.equal(failover.status, 'error');
    assert.equal(failover.attributes.toModel, 'fixture/other');
    assert.equal(unsubscribed, true);
  } finally {
    restoreEnvironment();
    rmSync(directory, { recursive: true, force: true });
  }
});

test('Lab trace export rejects a symlink output file', () => {
  const restoreEnvironment = saveEnvironment(traceEnvironment);
  const directory = mkdtempSync(join(tmpdir(), 'amadeus-performance-symlink-'));
  chmodSync(directory, 0o700);
  const targetPath = join(directory, 'target.jsonl');
  const outputPath = join(directory, 'trace.jsonl');
  try {
    writeFileSync(targetPath, '', { mode: 0o600 });
    symlinkSync(targetPath, outputPath);
    delete process.env.AMADEUS_PERFORMANCE_MODEL_LOCK;
    process.env.AMADEUS_PERFORMANCE_TRACE_MODE = 'full';
    process.env.AMADEUS_PERFORMANCE_TRACE_PATH = outputPath;
    process.env.AMADEUS_PERFORMANCE_TRACE_SAMPLE_RATE = '1';
    const { api, hooks, warnings } = makeApi();
    registerPerformanceObservability(api);
    assert.equal(hooks.size, 0);
    assert.deepEqual(warnings, ['performance trace disabled: private output path unavailable']);
    assert.equal(readFileSync(targetPath, 'utf8'), '');
  } finally {
    restoreEnvironment();
    rmSync(directory, { recursive: true, force: true });
  }
});

test('Lab model lock audits the serialized request with a synthetic upstream and restores fetch on stop', async () => {
  const restoreEnvironment = saveEnvironment(traceEnvironment);
  const originalFetch = globalThis.fetch;
  const directory = mkdtempSync(join(tmpdir(), 'amadeus-performance-model-lock-'));
  chmodSync(directory, 0o700);
  const auditPath = join(directory, 'model-audit.jsonl');
  let delegated = 0;
  const syntheticFetch: typeof fetch = async () => {
    delegated += 1;
    return new Response(JSON.stringify({ model: 'gpt-6.1-terra' }), { status: 200 });
  };
  try {
    globalThis.fetch = syntheticFetch;
    process.env.AMADEUS_PERFORMANCE_MODEL_LOCK = '1';
    process.env.AMADEUS_PERFORMANCE_MODEL_AUDIT_PATH = auditPath;
    delete process.env.AMADEUS_PERFORMANCE_TRACE_MODE;
    delete process.env.AMADEUS_PERFORMANCE_TRACE_PATH;
    const { api, hooks } = makeApi();
    registerPerformanceObservability(api);
    const lockedFetch = globalThis.fetch;
    await globalThis.fetch('https://fixture.invalid/responses', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'gpt-6.1-terra', reasoning: { effort: 'low' }, input: 'PRIVATE_MODEL_INPUT' }),
    });
    assert.equal(delegated, 1);
    hooks.get('gateway_stop')!({});
    assert.notEqual(globalThis.fetch, lockedFetch);
    await globalThis.fetch('https://fixture.invalid/unlocked-after-stop', {
      method: 'POST', body: JSON.stringify({ model: 'fixture/other', reasoning_effort: 'high' }),
    });
    assert.equal(delegated, 2, 'fetch restoration must remove the model guard after gateway_stop');

    const raw = readFileSync(auditPath, 'utf8');
    assert.equal(raw.includes('PRIVATE_MODEL_INPUT'), false);
    const evidence = raw.trim().split('\n').map(line => JSON.parse(line));
    assert.deepEqual(evidence.map(event => [event.event, event.modelId, event.reasoningLevel]), [
      ['model_request', 'gpt-6.1-terra', 'low'],
      ['model_response', 'gpt-6.1-terra', 'low'],
    ]);
    assert.equal(verifyModelLockEvidence(evidence).valid, true);
    assert.equal(statSync(directory).mode & 0o077, 0);
    assert.equal(statSync(auditPath).mode & 0o077, 0);
  } finally {
    globalThis.fetch = originalFetch;
    restoreEnvironment();
    rmSync(directory, { recursive: true, force: true });
  }
});

test('Lab model lock blocks global fetch when the audit path is missing and restores it on stop', async () => {
  const restoreEnvironment = saveEnvironment(traceEnvironment);
  const originalFetch = globalThis.fetch;
  try {
    process.env.AMADEUS_PERFORMANCE_MODEL_LOCK = '1';
    delete process.env.AMADEUS_PERFORMANCE_MODEL_AUDIT_PATH;
    delete process.env.AMADEUS_PERFORMANCE_TRACE_MODE;
    const { api, hooks, warnings } = makeApi();
    registerPerformanceObservability(api);
    assert.notEqual(globalThis.fetch, originalFetch);
    assert.deepEqual(warnings, ['performance model fetch blocked: audit output path missing']);
    await assert.rejects(globalThis.fetch('https://fixture.invalid/blocked'), /performance_model_lock_unavailable/u);
    hooks.get('gateway_stop')!({});
    assert.equal(globalThis.fetch, originalFetch);
  } finally {
    globalThis.fetch = originalFetch;
    restoreEnvironment();
  }
});

test('run-scoped inbound hook and toolCallId link correlate spans when native traceId is absent', () => {
  const restoreEnvironment = saveEnvironment(traceEnvironment);
  const directory = mkdtempSync(join(tmpdir(), 'amadeus-performance-run-link-'));
  chmodSync(directory, 0o700);
  const outputPath = join(directory, 'trace.jsonl');
  const privateRunId = 'PRIVATE_INBOUND_RUN_ID';
  const privateToolCallId = 'PRIVATE_TOOL_CALL_ID';
  try {
    delete process.env.AMADEUS_PERFORMANCE_MODEL_LOCK;
    process.env.AMADEUS_PERFORMANCE_TRACE_MODE = 'full';
    process.env.AMADEUS_PERFORMANCE_TRACE_PATH = outputPath;
    process.env.AMADEUS_PERFORMANCE_TRACE_SAMPLE_RATE = '1';
    const { api, hooks } = makeApi();
    registerPerformanceObservability(api);

    const runContext = { runId: privateRunId, sessionKey: 'PRIVATE_SESSION' };
    hooks.get('message_received')!({ content: 'PRIVATE_INBOUND_MESSAGE' }, runContext);
    hooks.get('before_prompt_build')!({}, runContext);
    hooks.get('llm_input')!({ runId: privateRunId, prompt: 'PRIVATE_PROMPT', historyMessages: [] }, runContext);
    hooks.get('before_tool_call')!({ toolCallId: privateToolCallId, toolName: 'lab_tool', params: 'PRIVATE_ARGS' }, runContext);
    hooks.get('after_tool_call')!(
      { toolCallId: privateToolCallId, toolName: 'lab_tool', result: 'PRIVATE_RESULT', durationMs: 4 },
      { sessionKey: 'PRIVATE_SESSION' },
    );
    hooks.get('agent_end')!({ durationMs: 15, success: true }, runContext);
    hooks.get('gateway_stop')!({});

    const raw = readFileSync(outputPath, 'utf8');
    for (const marker of [privateRunId, privateToolCallId, 'PRIVATE_SESSION', 'PRIVATE_INBOUND_MESSAGE', 'PRIVATE_PROMPT', 'PRIVATE_ARGS', 'PRIVATE_RESULT']) {
      assert.equal(raw.includes(marker), false, `${marker} must not be exported`);
    }
    const events = raw.trim().split('\n').map(line => JSON.parse(line));
    const names = new Set(events.map(event => event.name));
    for (const name of ['message.received_hook', 'context.preparation', 'tool.execution', 'agent.total']) {
      assert.equal(names.has(name), true, name);
    }
    const traceIds = new Set(events.map(event => event.traceId));
    assert.equal(traceIds.size, 1, 'ingress, context, tool, and agent spans must share one correlated traceId');
    assert.ok(events.every(event => event.attributes.traceCorrelation === 'untraced'));
  } finally {
    restoreEnvironment();
    rmSync(directory, { recursive: true, force: true });
  }
});

test('overlapping tool ids keep run ownership after an asynchronous receipt', t => {
  t.after(saveEnvironment(traceEnvironment));
  const directory = mkdtempSync(join(tmpdir(), 'amadeus-device-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, 'trace.jsonl');
  delete process.env.AMADEUS_PERFORMANCE_MODEL_LOCK;
  process.env.AMADEUS_PERFORMANCE_TRACE_MODE = 'full';
  process.env.AMADEUS_PERFORMANCE_TRACE_PATH = path;
  process.env.AMADEUS_PERFORMANCE_TRACE_SAMPLE_RATE = '1';
  const { api, hooks } = makeApi();
  const runner = registerPerformanceObservability(api)!;
  const a = { traceId: 'a'.repeat(32), runId: 'PRIVATE_A' };
  const b = { traceId: 'b'.repeat(32), runId: 'PRIVATE_B' };
  const call = { toolCallId: 'PRIVATE_ID', toolName: 'fixture' };
  for (const context of [a, b]) hooks.get('before_tool_call')!(call, context);
  const report = runner.deviceReporter(call.toolCallId, b.runId)!;
  assert.equal(runner.deviceReporter(call.toolCallId, 'wrong'), undefined);
  hooks.get('after_tool_call')!({ ...call, result: { details: { status: 'forbidden' } } }, a);
  hooks.get('after_tool_call')!({ ...call, result: { details: { status: 'in_progress' } } }, b);
  report('receipt', 'unknown.unconfirmed');
  report('delivery', 'failed');
  report('delivery', 'sent');
  hooks.get('gateway_stop')!({});
  const raw = readFileSync(path, 'utf8');
  assert.ok(!raw.includes('PRIVATE'));
  const events = raw.trim().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(events.map(e => [e.traceId, e.attributes.status]), [
    [a.traceId, 'forbidden'], [b.traceId, 'in_progress'], [b.traceId, 'unknown.unconfirmed'],
    [b.traceId, 'failed'], [b.traceId, 'sent'],
  ]);
  assert.equal(new Set(events.map(e => e.spanId)).size, events.length);
});
