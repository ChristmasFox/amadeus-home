import assert from 'node:assert/strict';
import test from 'node:test';
import type { OpenClawPluginApi } from 'openclaw/plugin-sdk/core';
import { isDegenerateReply, registerEmptyReplyGuard } from '../src/empty-reply-guard.js';

test('markup-only and empty replies are degenerate; real text, digits and emoji are not', () => {
  for (const text of ['**', '', '  \n', '* * *', '```', '—', undefined]) assert.equal(isDegenerateReply(text), true, String(text));
  for (const text of ['好的', '**1**', '🏆', 'ok']) assert.equal(isDegenerateReply(text), false, text);
});

function harness() {
  const hooks: Record<string, (event: any, context: any) => any> = {};
  const logger = { warn() {}, info() {}, error() {}, debug() {} };
  registerEmptyReplyGuard({ logger, on: (name: string, handler: (event: any, context: any) => any) => { hooks[name] = handler; } } as unknown as OpenClawPluginApi);
  return hooks;
}

test('a bare ** is dropped when nothing was obtained, and replaced by the PUBG displayText already obtained in the run', () => {
  const hooks = harness();
  const bare = { payload: { text: '**' }, runId: 'run-empty', sessionKey: 'sess-empty' };
  assert.deepEqual(hooks.reply_payload_sending!(bare, {}), { cancel: true, reason: 'empty_reply' });
  hooks.after_tool_call!({ toolName: 'pubg_query_stats', runId: 'run-a', result: { content: [{ type: 'text', text: JSON.stringify({ status: 'ok', displayText: '🏆 PUBG 昨日战绩' }) }] } }, { sessionKey: 'sess-a' });
  const replaced = hooks.reply_payload_sending!({ payload: { text: '**' }, runId: 'run-a', sessionKey: 'sess-a' }, {});
  assert.deepEqual(replaced, { payload: { text: '🏆 PUBG 昨日战绩' } });
  assert.equal(hooks.reply_payload_sending!({ payload: { text: '正常回复' }, runId: 'run-a' }, {}), undefined, 'real replies are untouched');
  assert.equal(hooks.reply_payload_sending!({ payload: { text: '', mediaUrl: 'file:///x.png' }, runId: 'run-empty' }, {}), undefined, 'media-only replies are untouched');
  hooks.after_tool_call!({ toolName: 'pubg_query_stats', runId: 'run-b', result: { status: 'error', displayText: 'x' } }, {});
  assert.deepEqual(hooks.reply_payload_sending!({ payload: { text: '**' }, runId: 'run-b' }, {}), { cancel: true, reason: 'empty_reply' }, 'only successful results are reused');
});

test('group empty replies need a successful result with a matching run ID', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const after = harness().after_tool_call!;
  const send = harness().reply_payload_sending!;
  const ctx = { sessionKey: 'agent:main:whatsapp:group:empty' };
  const result = { toolName: 'pubg_query_stats', result: { status: 'ok', displayText: '战报' } };
  const payload = { text: '**' };
  after(result, { ...ctx, runId: 'one' });
  assert.equal(send({ payload, runId: 'two' }, ctx)?.cancel, true);
  assert.equal(send({ payload }, ctx)?.cancel, true);
  assert.equal(send({ payload, runId: 'one' }, ctx)?.payload?.text, '战报');
  assert.equal(send({ payload, runId: 'one' }, { ...ctx, runId: 'two' })?.cancel, true);
  t.mock.timers.tick(600_001);
  assert.equal(send({ payload, runId: 'one' }, ctx)?.cancel, true);
  after(result, ctx);
  assert.equal(send({ payload }, ctx)?.cancel, true);
});

test('markup recovery ignores native payloads and cannot resurrect an earlier result after a tool failure', () => {
  const hooks = harness();
  const context = { sessionKey: 'agent:main:whatsapp:group:markup', runId: 'markup-retry' };
  const tool = { toolName: 'pubg_query_stats', result: { status: 'ok', displayText: '昨日战绩' } };
  hooks.after_tool_call!(tool, context);
  const send = hooks.reply_payload_sending!;
  for (const payload of [
    { channelData: { amadeusDelivery: {} } }, { text: '**', isStatusNotice: true }, { text: '', spokenText: '语音' },
    { text: 'NO_REPLY' }, { text: '**', mediaUrls: ['file:///photo'] }, { text: '', audioAsVoice: true },
  ]) assert.equal(send({ kind: 'final', payload }, context), undefined);
  assert.equal(send({ kind: 'block', payload: { text: '**' } }, context), undefined);
  hooks.after_tool_call!({ ...tool, error: 'timeout' }, context);
  assert.equal(send({ kind: 'final', payload: { text: '**' } }, context)?.cancel, true);
});

test('a tool card needs the same session and run even when groups reuse a run ID', () => {
  const after = harness().after_tool_call!;
  const send = harness().reply_payload_sending!;
  const a = { sessionKey: 'agent:main:whatsapp:group:alpha:thread:whatsapp-account-secondary', runId: 'shared-empty' };
  const b = { ...a, sessionKey: a.sessionKey.replace('alpha', 'beta') };
  const otherAccount = { ...a, sessionKey: a.sessionKey.replace('secondary', 'primary') };
  const tool = { toolName: 'pubg_query_stats', result: { status: 'ok', displayText: '甲组战报' } };
  const payload = { text: '**' };
  after(tool, a);
  for (const ctx of [b, otherAccount, { runId: a.runId }]) assert.equal(send({ payload }, ctx)?.cancel, true);
  assert.equal(send({ payload, sessionKey: b.sessionKey }, a)?.cancel, true);
  after({ ...tool, sessionKey: a.sessionKey }, b);
  assert.equal(send({ payload }, b)?.cancel, true);
  after({ ...tool, error: 'timeout' }, b);
  assert.equal(send({ payload }, a)?.payload.text, '甲组战报');
});

test('an evidence-only lookup clears any earlier scoreboard fallback', () => {
  const hooks = harness();
  const ctx = { runId:'lookup', sessionKey:'lookup' };
  for (const evidenceOnly of [false, true]) {
    hooks.after_tool_call!({ ...ctx, toolName:'pubg_query_stats',
      result:{ details:{ status:'ok', displayText:'card', evidenceOnly } } }, ctx);
  }
  assert.equal(hooks.reply_payload_sending!({ ...ctx, payload:{ text:'**' } }, ctx).reason, 'empty_reply');
});
