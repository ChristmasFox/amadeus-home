import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { jsonResult } from 'openclaw/plugin-sdk/core';
import { RealtimeToolAudit, classifyRealtimeEvidence, registerRealtimeFacts, rewriteSearxngWebSearchParams } from '../src/realtime-facts.js';

test('evidence without provenance is unknown and expired evidence is stale', () => {
  const now = new Date('2026-10-22T00:00:00.000Z');
  assert.equal(classifyRealtimeEvidence({ source: null, observedAt: null, validUntil: null }, now).freshness, 'unknown');
  assert.equal(classifyRealtimeEvidence({ source: 'https://example.test', observedAt: '2026-10-21T00:00:00Z', validUntil: '2026-10-21T12:00:00Z' }, now).freshness, 'stale');
  assert.equal(classifyRealtimeEvidence({ source: 'https://example.test', observedAt: '2026-10-21T00:00:00Z', validUntil: '2026-10-23T00:00:00Z' }, now).freshness, 'fresh');
});

test('search audit records success, timeout and bounded result summary', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'realtime-audit-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, 'audit.jsonl');
  const audit = new RealtimeToolAudit(path);
  audit.start({ session: 'wa:owner', runId: 'run-1', tool: 'web_search', toolCallId: 'call-1' });
  const success = await audit.finish({ session: 'wa:owner', runId: 'run-1', tool: 'web_search', toolCallId: 'call-1', result: { statusCode: 200, results: [{ title: 'one' }] } });
  assert.equal(success?.success, true);
  assert.equal(success?.httpStatus, 200);
  audit.start({ session: 'wa:owner', runId: 'run-2', tool: 'web_fetch', toolCallId: 'call-2' });
  const failure = await audit.finish({ session: 'wa:owner', runId: 'run-2', tool: 'web_fetch', toolCallId: 'call-2', error: 'request timed out' });
  assert.equal(failure?.timedOut, true);
  const lines = (await readFile(path, 'utf8')).trim().split('\n').map(line => JSON.parse(line) as Record<string, unknown>);
  assert.equal(lines.length, 2);
  assert.equal(lines[0]?.schema, 'amadeus-realtime-tool-audit/v1');
  assert.equal(lines[1]?.errorCode, 'timeout');
  assert.equal(Object.hasOwn(lines[0]!, 'result'), false);
});

test('overlapping web tools keep their own metadata even without call IDs', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'realtime-overlap-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const audit = new RealtimeToolAudit(join(directory, 'audit.jsonl'));
  const search = { session: 's', runId: 'one', tool: 'web_search' };
  const fetch = { ...search, tool: 'web_fetch' };
  audit.start(search);
  audit.start(fetch);
  const record = await audit.finish({ ...search, durationMs: 200, result: { details: { status: 'error' } } });
  assert.equal(record?.tool, 'web_search');
  assert.equal(record.success, false);
  assert.equal(record.errorCode, 'tool_error');
  assert.equal(Date.parse(record.endedAt) - Date.parse(record.startedAt), 200);
  const other = await audit.finish({ ...fetch, error: 'request timed out: sensitive-argument' });
  assert.equal(other?.timedOut, true);
  assert.doesNotMatch(JSON.stringify(other), /sensitive-argument/u);
  const ok = await audit.finish({ ...fetch, result: jsonResult({ status: 200 }) });
  assert.equal(ok?.httpStatus, 200);
  assert.equal(ok.success, true);
});

test('registered hooks give a soft hint, never block or revise, and still audit', async () => {
  const hooks = new Map<string, (...args: any[]) => any>();
  const logs: string[] = [];
  const api = {
    on(name: string, handler: (...args: any[]) => any) { hooks.set(name, handler); },
    logger: { info(value: string) { logs.push(value); }, warn(value: string) { logs.push(value); }, error(value: string) { logs.push(value); } },
  } as any;
  registerRealtimeFacts(api);
  const context = { runId: 'run-hook', sessionKey: 'session-hook' };
  for (const text of ['Claude Opus 最新版本？', 'Amadeus 1.15.8 · 世界线收束\n版本：1.15.8', '解释一下 TypeScript 泛型']) {
    const prompt = await hooks.get('before_prompt_build')!({ prompt: text, messages: [] }, context);
    assert.match(prompt.appendSystemContext, /web_search/u);
    assert.match(prompt.appendSystemContext, /amadeus_web_image/u);
    assert.match(prompt.appendSystemContext, /image_generate/u);
  }
  assert.equal(hooks.has('before_agent_finalize'), false);
  assert.equal(await hooks.get('before_tool_call')!({ toolName: 'memory_search', params: {}, runId: 'run-hook' }, context), undefined);
  assert.equal(await hooks.get('before_tool_call')!({ toolName: 'web_search', params: {}, runId: 'run-hook', toolCallId: 'call-hook' }, context), undefined);
  await hooks.get('after_tool_call')!({ toolName: 'web_search', params: {}, runId: 'run-hook', toolCallId: 'call-hook', result: { statusCode: 200 } }, context);
  assert.ok(logs.some(value => value.includes('realtime_tool_audit')));
});

test('two web failures in a row stop further web calls for that turn; a success or another turn starts fresh', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'realtime-guard-'));
  const previousPath = process.env.NEWS_TOOL_AUDIT_PATH;
  t.after(async () => {
    if (previousPath === undefined) delete process.env.NEWS_TOOL_AUDIT_PATH;
    else process.env.NEWS_TOOL_AUDIT_PATH = previousPath;
    await rm(directory, { recursive: true, force: true });
  });
  process.env.NEWS_TOOL_AUDIT_PATH = join(directory, 'audit.jsonl');
  const hooks = new Map<string, (...args: any[]) => any>();
  const api = { on(name: string, handler: (...args: any[]) => any) { hooks.set(name, handler); }, logger: { info() {}, warn() {}, error() {} } } as any;
  registerRealtimeFacts(api);
  const before = (toolName: string, runId: string) => hooks.get('before_tool_call')!({ toolName, params: {}, runId, toolCallId: `${runId}-${Math.random()}` }, { runId, sessionKey: 's' });
  const after = (toolName: string, runId: string, outcome: { error?: string; result?: unknown }) => hooks.get('after_tool_call')!({ toolName, params: {}, runId, toolCallId: `${runId}-x`, ...outcome }, { runId, sessionKey: 's' });
  assert.equal(await before('web_fetch', 'r1'), undefined);
  await after('web_fetch', 'r1', { error: 'fetch failed' });
  assert.equal(await before('web_search', 'r1'), undefined, 'one failure still allows a retry');
  await after('web_search', 'r1', { result: { details: { status: 'error' } } });
  const blocked = await before('web_fetch', 'r1');
  assert.equal(blocked.block, true);
  assert.match(blocked.blockReason, /连续失败 2 次/u);
  assert.equal((await before('web_search', 'r1')).block, true);
  assert.equal(await before('web_fetch', 'r2'), undefined, 'another turn is not affected');
  assert.equal(await before('memory_search', 'r1'), undefined, 'only the web tools are stopped');
  // a success in between resets the count
  await after('web_fetch', 'r3', { error: 'timeout' });
  await after('web_fetch', 'r3', { result: { content: 'ok' } });
  await after('web_fetch', 'r3', { error: 'timeout' });
  assert.equal(await before('web_fetch', 'r3'), undefined);
  const session = { sessionKey: 'no-run-id' };
  const search = { toolName: 'web_search', params: {} };
  const prompt = hooks.get('before_prompt_build')!;
  prompt({}, session);
  for (let i = 0; i < 2; i++) await hooks.get('after_tool_call')!({ ...search, error: 'timeout' }, session);
  assert.equal(hooks.get('before_tool_call')!(search, session).block, true);
  prompt({}, session);
  assert.equal(hooks.get('before_tool_call')!(search, session), undefined, 'a new turn in the same session recovers without a run ID');
  const current = { ...session, runId: 'context-only' };
  await hooks.get('after_tool_call')!({ ...search, result: { statusCode: 503 } }, current);
  await hooks.get('after_tool_call')!({ toolName: 'web_fetch', result: jsonResult({ status: 503 }) }, current);
  assert.equal(hooks.get('before_tool_call')!(search, current)?.block, true);
  const lines = (await readFile(process.env.NEWS_TOOL_AUDIT_PATH, 'utf8')).trim().split('\n');
  const last = JSON.parse(lines.at(-1)!);
  assert.equal(last.runId, 'context-only');
  assert.equal(last.success, false);
  assert.equal(last.httpStatus, 503);
});

test('rewriteSearxngWebSearchParams translates domain_filter, freshness/date_after/before, and language aliases', () => {
  const now = new Date('2026-12-02T05:00:00.000Z');
  const xSingle = rewriteSearxngWebSearchParams({
    query: 'OpenAI',
    domain_filter: ['https://x.com/'],
    freshness: 'day',
    language: 'zh-CHS',
  }, now);
  assert.equal(xSingle?.query, 'site:x.com OpenAI after:2026-12-01');
  assert.equal(xSingle?.language, 'zh');

  const multiDomain = rewriteSearxngWebSearchParams({
    query: 'AI news',
    domain_filter: ['reuters.com', 'theverge.com'],
    date_after: '2026-12-01',
    date_before: '2026-12-03',
    search_lang: 'en-US',
  }, now);
  assert.equal(multiDomain?.query, '(site:reuters.com OR site:theverge.com) AI news after:2026-12-01 before:2026-12-03');
  assert.equal(multiDomain?.language, 'en');

  assert.equal(rewriteSearxngWebSearchParams({ query: 'site:x.com OpenAI after:2026-12-01', domain_filter: ['x.com'], freshness: 'day', language: 'en' }, now), undefined);
});

test('before_tool_call hook rewrites web_search params for X and freshness', async () => {
  const hooks = new Map<string, (...args: any[]) => any>();
  const api = { on(name: string, handler: (...args: any[]) => any) { hooks.set(name, handler); }, logger: { info() {}, warn() {}, error() {} } } as any;
  registerRealtimeFacts(api);
  const res = await hooks.get('before_tool_call')!(
    { toolName: 'web_search', params: { query: 'OpenAI', domain_filter: ['x.com'], language: 'zh-CN' }, runId: 'r-rewrite', toolCallId: 'c-rewrite' },
    { runId: 'r-rewrite', sessionKey: 's' },
  );
  assert.equal(res?.params?.query, 'site:x.com OpenAI');
  assert.equal(res?.params?.language, 'zh');
});
