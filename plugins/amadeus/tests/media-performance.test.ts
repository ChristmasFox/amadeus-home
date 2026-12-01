import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { withTrace, type SpanEvent } from '@agent/performance';
import type { OpenClawPluginApi, OpenClawPluginToolContext } from 'openclaw/plugin-sdk/core';
import type { OwnerNotifier } from '../src/owner.js';
import type { JsonRequestOptions } from '../src/http.js';
import { organizeMedia } from '../src/media.js';
import { registerMedia } from '../src/capabilities/media/register.js';
import { registerPerformanceObservability } from '../src/performance-observability.js';

const config = { mediaAdapterBaseUrl: 'http://fixture.invalid' } as never;

function context(sessionKey: string, senderIsOwner = true): OpenClawPluginToolContext {
  return { sessionKey, senderIsOwner } as OpenClawPluginToolContext;
}

function harness() {
  const calls: Array<{ path: string; body: Record<string, unknown> }> = [];
  const notifications: unknown[] = [];
  const dependencies = {
    async requestJson(url: string, options: JsonRequestOptions = {}) {
      const path = new URL(url).pathname;
      const body = options.body as Record<string, unknown>;
      calls.push({ path, body });
      if (path === '/scan') return { success: true, candidates: [{ source_name: 'fixture-film.mkv' }] };
      if (path === '/preview') return { success: true, can_execute: true, preview_id: 'preview-fixture' };
      if (path === '/execute') return { success: true, moved_count: 1, verified: true };
      throw new Error('fixture_media_path_invalid');
    },
  };
  const notifier = { async notify(event: unknown) {
    notifications.push(event);
    return { status: 'queued' as const };
  } } as unknown as OwnerNotifier;
  return { calls, notifications, dependencies, notifier };
}

test('media organizer fixture traces scan, preview, execute, and owner notification stages', async () => {
  const fixture = harness();
  const spans: SpanEvent[] = [];
  const session = context('media-performance-trace-fixture');
  let result: unknown;
  await withTrace({ traceId: '0123456789abcdef0123456789abcdef', sink: event => spans.push(event) }, async () => {
    await organizeMedia(config, { action: 'scan' }, session, fixture.notifier, undefined, fixture.dependencies);
    await organizeMedia(config, { action: 'preview', sourceName: 'fixture-film.mkv' },
      session, fixture.notifier, undefined, fixture.dependencies);
    result = await organizeMedia(config, { action: 'execute', previewId: 'preview-fixture', confirm: true },
      session, fixture.notifier, undefined, fixture.dependencies);
  });

  assert.deepEqual(fixture.calls.map(call => call.path), ['/scan', '/preview', '/execute']);
  assert.equal(fixture.calls[0]?.body.session_key, 'openclaw:media-performance-trace-fixture');
  assert.equal(fixture.calls[2]?.body.confirm, true);
  assert.equal(fixture.notifications.length, 1);
  assert.equal((result as { action?: string }).action, 'execute');
  const names = new Set(spans.map(span => span.name));
  for (const name of ['media.organize.scan', 'media.adapter.scan', 'media.organize.preview',
    'media.adapter.preview', 'media.organize.execute', 'media.adapter.execute', 'media.owner_notification']) {
    assert.ok(names.has(name), name);
  }
  assert.ok(spans.every(span => span.traceId === '0123456789abcdef0123456789abcdef'));
  assert.ok(spans.every(span => !JSON.stringify(span).includes('fixture-film.mkv')));
});

test('media organizer fixture preserves owner, preview confirmation, and session isolation', async () => {
  const fixture = harness();
  await assert.rejects(organizeMedia(config, { action: 'preview', sourceName: 'fixture-film.mkv' },
    context('media-owner-denied-fixture', false), fixture.notifier, undefined, fixture.dependencies),
  /owner/u);
  assert.equal(fixture.calls.length, 0);

  const firstSession = context('media-preview-session-a');
  await organizeMedia(config, { action: 'preview', sourceName: 'fixture-film.mkv' },
    firstSession, fixture.notifier, undefined, fixture.dependencies);
  await assert.rejects(organizeMedia(config, { action: 'execute', confirm: true },
    context('media-preview-session-b'), fixture.notifier, undefined, fixture.dependencies),
  /没有有效 Preview/u);
  await assert.rejects(organizeMedia(config, { action: 'execute', confirm: false },
    firstSession, fixture.notifier, undefined, fixture.dependencies),
  /confirm=true/u);
  await assert.rejects(organizeMedia(config, { action: 'execute', previewId: 'wrong-preview', confirm: true },
    firstSession, fixture.notifier, undefined, fixture.dependencies),
  /does not belong/u);
  assert.equal(fixture.calls.filter(call => call.path === '/execute').length, 0);

  const cancelled = await organizeMedia(config, { action: 'cancel' }, firstSession,
    fixture.notifier, undefined, fixture.dependencies);
  assert.equal((cancelled as { cancelled?: boolean }).cancelled, true);
  await assert.rejects(organizeMedia(config, { action: 'execute', confirm: true },
    firstSession, fixture.notifier, undefined, fixture.dependencies), /没有有效 Preview/u);
  assert.equal(fixture.calls.filter(call => call.path === '/execute').length, 0);
});

test('registered media tool exports nested stage spans on the OpenClaw tool trace', async () => {
  const previous = new Map(['AMADEUS_PERFORMANCE_TRACE_MODE', 'AMADEUS_PERFORMANCE_TRACE_PATH',
    'AMADEUS_PERFORMANCE_TRACE_SAMPLE_RATE'].map(key => [key, process.env[key]]));
  const directory = mkdtempSync(join(tmpdir(), 'amadeus-media-tool-trace-'));
  chmodSync(directory, 0o700);
  const outputPath = join(directory, 'trace.jsonl');
  process.env.AMADEUS_PERFORMANCE_TRACE_MODE = 'full';
  process.env.AMADEUS_PERFORMANCE_TRACE_PATH = outputPath;
  process.env.AMADEUS_PERFORMANCE_TRACE_SAMPLE_RATE = '1';
  try {
    const hooks = new Map<string, (event: any, context?: any) => unknown>();
    let factory: ((context: OpenClawPluginToolContext) => any) | undefined;
    const api = {
      pluginConfig: { mediaAdapterBaseUrl: 'http://fixture.invalid' },
      logger: { warn() {}, info() {} },
      on(name: string, handler: (event: any, context?: any) => unknown) { hooks.set(name, handler); },
      registerService() {},
      registerTool(value: (context: OpenClawPluginToolContext) => any) { factory = value; },
    } as unknown as OpenClawPluginApi;
    const traceRunner = registerPerformanceObservability(api);
    assert.ok(traceRunner);
    const fixture = harness();
    registerMedia(api, traceRunner, fixture.dependencies);
    const tool = factory!(context('media-registered-tool-fixture'));
    const toolCallId = 'PRIVATE_MEDIA_TOOL_CALL_ID';
    const traceId = 'fedcba9876543210fedcba9876543210';
    hooks.get('before_tool_call')!({ toolCallId, toolName: 'amadeus_media_organize', params: 'PRIVATE_TOOL_ARGUMENT' },
      { traceId, spanId: '1234567890abcdef' });
    await tool.execute(toolCallId, { action: 'scan' });
    hooks.get('after_tool_call')!({ toolCallId, toolName: 'amadeus_media_organize', result: 'PRIVATE_TOOL_RESULT', durationMs: 2 },
      { traceId, spanId: '1234567890abcdef' });
    hooks.get('gateway_stop')!({});

    const raw = readFileSync(outputPath, 'utf8');
    for (const marker of [toolCallId, 'PRIVATE_TOOL_ARGUMENT', 'PRIVATE_TOOL_RESULT']) {
      assert.equal(raw.includes(marker), false, `${marker} must not be exported`);
    }
    const events = raw.trim().split('\n').map(line => JSON.parse(line) as SpanEvent);
    const handler = events.find(event => event.name === 'amadeus.tool_handler');
    const organize = events.find(event => event.name === 'media.organize.scan');
    const adapter = events.find(event => event.name === 'media.adapter.scan');
    assert.ok(handler, JSON.stringify(events.map(event => ({ name: event.name, traceId: event.traceId }))));
    assert.ok(organize);
    assert.ok(adapter);
    assert.equal(handler.traceId, traceId);
    assert.equal(handler.parentSpanId, '1234567890abcdef');
    assert.equal(organize.traceId, traceId);
    assert.equal(organize.parentSpanId, handler.spanId);
    assert.equal(adapter.parentSpanId, organize.spanId);
    const toolSpan = events.find(event => event.name === 'tool.execution' && event.traceId === traceId);
    assert.ok(toolSpan);
    assert.equal(toolSpan.attributes.toolExecutionId, handler.attributes.toolExecutionId);
  } finally {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(directory, { recursive: true, force: true });
  }
});
