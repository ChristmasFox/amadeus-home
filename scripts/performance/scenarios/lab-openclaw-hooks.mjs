import { chmodSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { registerPerformanceObservability } from '../../../plugins/amadeus/dist/src/performance-observability.js';

const traceDirectory = mkdtempSync(join(tmpdir(), 'amadeus-performance-hooks-'));
chmodSync(traceDirectory, 0o700);
process.env.AMADEUS_PERFORMANCE_TRACE_MODE = 'full';
process.env.AMADEUS_PERFORMANCE_TRACE_PATH = join(traceDirectory, 'trace.jsonl');
process.env.AMADEUS_PERFORMANCE_TRACE_SAMPLE_RATE = '1';
delete process.env.AMADEUS_PERFORMANCE_MODEL_LOCK;
delete process.env.AMADEUS_PERFORMANCE_MODEL_AUDIT_PATH;

const hooks = new Map();
const services = [];
registerPerformanceObservability({
  logger: { warn() {} },
  on(name, handler) { hooks.set(name, handler); },
  registerService(service) { services.push(service); },
});
const stop = hooks.get('gateway_stop');
const diagnosticService = services[0];
let diagnosticListener;
diagnosticService.start({ internalDiagnostics: {
  onEvent(listener) {
    diagnosticListener = listener;
    return () => { diagnosticListener = undefined; };
  },
} });
process.once('exit', () => {
  diagnosticService.stop?.({});
  stop?.({});
  rmSync(traceDirectory, { recursive: true, force: true });
});

let iteration = 0;
const call = (name, event, context) => {
  const hook = hooks.get(name);
  if (!hook) throw new Error('performance_fixture_hook_missing');
  hook(event, context);
};

export default {
  profile: 'engineering',
  warmupIterations: 5,
  measurementIterations: 1000,
  sourceFiles: [
    'plugins/amadeus/src/performance-observability.ts',
    'plugins/amadeus/dist/src/performance-observability.js',
    'plugins/amadeus/tsconfig.json',
    'packages/performance/src/private-jsonl.ts',
    'packages/performance/dist/src/private-jsonl.js',
  ],
  environment: {
    fixtureId: 'lab-openclaw-2026.9.4-hooks-v2',
    concurrency: 1,
    coldWarm: 'warm',
    networkProfile: 'darwin-sandbox-deny-all',
  },
  scenarios: [{
    name: 'lab.openclaw_hooks.synthetic',
    run: async () => {
      iteration += 1;
      const traceId = iteration.toString(16).padStart(32, '0');
      const context = { traceId, spanId: 'b'.repeat(16) };
      const trace = context;
      const diagnosticSeq = iteration * 10;
      call('message_received', { content: 'synthetic inbound fixture' }, context);
      call('before_prompt_build', {}, context);
      call('llm_input', { runId: 'fixture-run', prompt: 'synthetic prompt' }, context);
      diagnosticListener({ type: 'model.call.started', seq: diagnosticSeq, ts: Date.now(), trace,
        callId: 'fixture-model-call', provider: 'fixture', model: 'gpt-6.1-terra',
        api: 'responses', transport: 'fixture', observationUnit: 'request' });
      call('model_call_started', { callId: 'fixture-model-call', provider: 'fixture', model: 'gpt-6.1-terra' }, context);
      call('model_call_ended', { callId: 'fixture-model-call', provider: 'fixture', model: 'gpt-6.1-terra',
        durationMs: 10, outcome: 'completed', requestPayloadBytes: 128, responseStreamBytes: 256,
        timeToFirstByteMs: 3 }, context);
      diagnosticListener({ type: 'model.call.completed', seq: diagnosticSeq + 1, ts: Date.now(), trace,
        callId: 'fixture-model-call', provider: 'fixture', model: 'gpt-6.1-terra',
        api: 'responses', transport: 'fixture', observationUnit: 'request', durationMs: 10,
        requestPayloadBytes: 128, responseStreamBytes: 256, timeToFirstByteMs: 3 });
      call('llm_output', { runId: 'fixture-run', provider: 'fixture', model: 'gpt-6.1-terra', reasoningEffort: 'low' }, context);
      call('before_tool_call', { toolCallId: 'fixture-tool-call', toolName: 'fixture_tool', params: { value: 'synthetic' } }, context);
      call('after_tool_call', { toolCallId: 'fixture-tool-call', toolName: 'fixture_tool', result: { ok: true }, durationMs: 2 }, context);
      call('reply_payload_sending', { payload: { text: 'synthetic reply' } }, context);
      call('agent_end', { durationMs: 20, success: true }, context);
      diagnosticListener({ type: 'queue.lane.dequeue', seq: diagnosticSeq + 2, ts: Date.now(), trace,
        lane: 'main', queueSize: 2, waitMs: 15 });
      diagnosticListener({ type: 'context.assembled', seq: diagnosticSeq + 3, ts: Date.now(), trace,
        runId: 'fixture-run', provider: 'fixture', model: 'gpt-6.1-terra', messageCount: 8,
        historyTextChars: 400, historyImageBlocks: 0, maxMessageTextChars: 200,
        systemPromptChars: 300, promptChars: 900, promptImages: 0 });
      diagnosticListener({ type: 'message.dispatch.completed', seq: diagnosticSeq + 4, ts: Date.now(), trace,
        source: 'whatsapp', durationMs: 25, outcome: 'completed' });
      diagnosticListener({ type: 'message.delivery.started', seq: diagnosticSeq + 5, ts: Date.now(), trace,
        channel: 'whatsapp', deliveryKind: 'text' });
      diagnosticListener({ type: 'message.delivery.completed', seq: diagnosticSeq + 6, ts: Date.now(), trace,
        channel: 'whatsapp', deliveryKind: 'text', durationMs: 5, resultCount: 1 });
      call('message_sent', { success: true, content: 'synthetic reply' }, context);
      return { resultBytes: 256 };
    },
  }],
};
