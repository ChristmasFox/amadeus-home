import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import type { OpenClawPluginApi } from 'openclaw/plugin-sdk/core';
import { SAFE_REPLY } from '@rine-kit/pubg-reply';
import type { ReadGroupRoster } from '../src/group-addressing.js';
import { registerEmptyReplyGuard } from '../src/empty-reply-guard.js';
import { assessPubgEvidence, droppedReplyFacts, forceTeamScope, isBareRecordRequest, registerPubgEvidenceGuard } from '../src/evidence-guard.js';

const user = (value: string) => ({ role: 'user', content: [{ type: 'text', text: value }] });
const assistant = (value: string) => ({ role: 'assistant', content: [{ type: 'text', text: value }] });
const call = (name: string, args: Record<string, unknown>) => ({ role: 'assistant', content: [{ type: 'toolCall', name, arguments: args }] });
const result = (name: string, status: string) => ({ role: 'toolResult', toolName: name, content: [{ type: 'text', text: JSON.stringify({ status }) }] });
const reply = '今天一局都没有打，PUBG 战绩为零。';

test('reproduced group failure: no data tool means no factual reply, regardless of old cached context', () => {
  assert.equal(assessPubgEvidence([call('pubg_query_stats', { team: true }), result('pubg_query_stats', 'ok'), user('@member 今日猴的战绩'), assistant(reply)], reply), 'missing_data');
  assert.equal(assessPubgEvidence([user('今日猴的战绩'), assistant(reply)], reply), 'missing_data');
});

test('current-turn failed tools cannot turn an unverified zero into no_matches', () => {
  assert.equal(assessPubgEvidence([user('今日猴的战绩'), call('pubg_query_stats', { personIds: ['p1'] }), result('pubg_query_stats', 'error')], reply), 'missing_data');
  assert.equal(assessPubgEvidence([user('今日猴的战绩'), call('pubg_prefetch_telemetry', { team: true }), result('pubg_prefetch_telemetry', 'ok')], reply), 'missing_data');
});

test('person request and short refresh follow-up cannot use team=true', () => {
  const data = [call('pubg_query_stats', { team: true, refresh: true }), result('pubg_query_stats', 'ok')];
  assert.equal(assessPubgEvidence([user('今日猴的战绩'), ...data], '今天 7 局 PUBG，10 杀'), 'wrong_scope');
  assert.equal(assessPubgEvidence([user('今日猴的战绩'), assistant('暂时无法确认'), user('刷新一下 查最新'), ...data], '今天 7 局 PUBG，10 杀'), 'wrong_scope');
  assert.equal(assessPubgEvidence([user('今天全队战绩'), ...data], '今天 7 局 PUBG'), 'verified');
});

test('a bare record request names no one, so it is a whole-team request', () => {
  const data = [call('pubg_query_stats', { team: true, refresh: true }), result('pubg_query_stats', 'ok')];
  for (const request of ['昨日战绩', '今日战绩', '今天战绩？', '@Kurisu 昨天战绩', '昨天的PUBG战绩']) {
    assert.equal(assessPubgEvidence([user(request), ...data], '昨天全队 12 局 PUBG'), 'verified', request);
  }
  for (const request of ['我昨天战绩', '猴昨日战绩', '今日猴的战绩']) {
    assert.equal(assessPubgEvidence([user(request), ...data], '昨天全队 12 局 PUBG'), 'wrong_scope', request);
  }
});

test('valid individual facts and safe uncertainty pass; unrelated conversation is untouched', () => {
  const data = [call('pubg_query_stats', { personIds: ['p1'], refresh: true }), result('pubg_query_stats', 'ok')];
  assert.equal(assessPubgEvidence([user('今日猴的战绩'), ...data], 'PUBG 今天 7 局'), 'verified');
  assert.equal(assessPubgEvidence([user('今日猴的战绩')], '这次没有查到数据，我不能确认。'), 'not_applicable');
  assert.equal(assessPubgEvidence([user('中午吃什么')], '今天没有吃鸡。'), 'not_applicable');
});

test('unsupported claims request one native-tool revision and still fail closed if it persists', () => {
  const hooks = new Map<string, (event: any, context: any) => any>();
  const warnings: string[] = [];
  registerPubgEvidenceGuard({
    on: (name: string, handler: (event: any, context: any) => any) => { hooks.set(name, handler); },
    logger: { warn: (message: string) => warnings.push(message) },
  } as unknown as OpenClawPluginApi);
  const finalize = hooks.get('before_agent_finalize')!;
  const outbound = hooks.get('reply_payload_sending')!;
  assert.equal(hooks.has('message_sending'), false);
  const context = { sessionKey: 'group-session', trigger: 'user' };
  assert.equal(finalize({ lastAssistantMessage: 'PUBG 战绩为零', messages: [user('PUBG 战绩')] }, { sessionKey: 'cron-session', trigger: 'cron' }), undefined);
  const event = { runId: 'turn-1', sessionKey: 'group-session', lastAssistantMessage: reply, messages: [user('今日猴的战绩'), assistant(reply)] };
  const revision = finalize(event, context) as { action?: string; retry?: { maxAttempts?: number; instruction?: string } };
  assert.equal(revision.action, 'revise');
  assert.equal(revision.retry?.maxAttempts, 1);
  assert.match(revision.retry?.instruction ?? '', /native PUBG tool/u);
  assert.match(outbound({ payload: { text: reply, mediaUrl: 'file:///unsafe' }, sessionKey: 'group-session' }, { channelId: 'whatsapp' })?.payload?.text ?? '', /不能确认结果/);
  assert.deepEqual(outbound({ payload: { text: reply }, sessionKey: 'group-session' }, context), { cancel: true, reason: 'pubg_unverified_followup_chunk' });
  assert.equal(outbound({ payload: { text: '普通文字' }, sessionKey: 'group-session' }, context), undefined);
  assert.equal(finalize({ ...event, messages: [user('今日猴的战绩'), call('pubg_query_stats', { personIds: ['p1'] }), result('pubg_query_stats', 'ok')] }, context), undefined);
  assert.equal(outbound({ payload: { text: reply }, sessionKey: 'group-session' }, context), undefined);
  assert.ok(warnings.length >= 2);
});

test('outbound guard still blocks when the delivery hook spells the session key differently', () => {
  const hooks = new Map<string, (event: any, context: any) => any>();
  registerPubgEvidenceGuard({
    on: (name: string, handler: (event: any, context: any) => any) => { hooks.set(name, handler); },
    logger: { warn: () => undefined },
  } as unknown as OpenClawPluginApi);
  const reply = '昨天 12 场，Nori 5 杀';
  hooks.get('before_agent_finalize')!({ runId: 'turn-9', sessionKey: 'agent:main:whatsapp:group:1', lastAssistantMessage: reply, messages: [user('昨天战绩'), assistant(reply)] }, { sessionKey: 'agent:main:whatsapp:group:1', trigger: 'user' });
  const sent = hooks.get('reply_payload_sending')!({ payload: { text: reply }, runId: 'turn-9', sessionKey: 'whatsapp:group:1' }, { channelId: 'whatsapp' });
  assert.match(sent?.payload?.text ?? '', /不能确认结果/);
});

test('a 战绩 reply that dropped a card gets one rewrite request, then goes out as is', () => {
  const presentation = {
    type: 'pubg_stats', status: 'ok', dataUpdatedAt: '2026-10-19T15:50:00.000Z', headline: 'x', operation: 'report', groupBy: 'player', summary: 'x', evidenceRefs: [],
    rows: [
      { label: 'kim_kkl', evidenceRefs: [], values: { kd: 1.56, damage: 1935.3 } },
      { label: 'SG_LabmemNo004', evidenceRefs: [], values: { kd: 1.33, damage: 2630.4 } },
    ],
  };
  const stats = { role: 'toolResult', toolName: 'pubg_query_stats', content: [{ type: 'text', text: JSON.stringify({ status: 'ok', presentation }) }] };
  const short = '今天 PUBG 战绩：Nori KD 1.56，1935.3 伤害，团队合计 …';
  const full = `${short}\n变态猴 KD 1.33，2630.4 伤害（全队伤害第一）`;
  assert.deepEqual(droppedReplyFacts([user('今日战绩'), call('pubg_query_stats', { team: true }), stats], full), []);
  assert.deepEqual(droppedReplyFacts([user('今日战绩'), call('pubg_query_stats', { team: true }), stats], short), ['SG_LabmemNo004 的 KD 1.33', 'SG_LabmemNo004 的伤害 2630.4', 'SG_LabmemNo004 的称号「全队伤害第一」']);

  const hooks = new Map<string, (event: any, context: any) => any>();
  registerPubgEvidenceGuard({ on: (name: string, handler: (event: any, context: any) => any) => { hooks.set(name, handler); }, logger: { warn: () => undefined } } as unknown as OpenClawPluginApi);
  const finalize = hooks.get('before_agent_finalize')!;
  const event = { runId: 'turn-shape', sessionKey: 'group', lastAssistantMessage: short, messages: [user('今日战绩'), call('pubg_query_stats', { team: true }), stats] };
  const revision = finalize(event, { sessionKey: 'group', trigger: 'user' }) as { action?: string; reason?: string; retry?: { instruction?: string } };
  assert.equal(revision.action, 'revise');
  assert.equal(revision.reason, 'pubg_reply_incomplete');
  assert.match(revision.retry?.instruction ?? '', /KD 1\.33/u);
  assert.equal(finalize(event, { sessionKey: 'group', trigger: 'user' }), undefined, 'only one rewrite per run');
  // A complete reply is never sent back, and the outbound guard does not touch it.
  assert.equal(finalize({ ...event, runId: 'turn-full', lastAssistantMessage: full }, { sessionKey: 'group', trigger: 'user' }), undefined);
  assert.equal(hooks.get('reply_payload_sending')!({ payload: { text: full }, sessionKey: 'group', runId: 'turn-full' }, {}), undefined);
});

test('incomplete verified stats reply uses the current tool card at delivery', () => {
  const hooks = new Map<string, (event: any, context: any) => any>();
  registerPubgEvidenceGuard({ on: (name: string, handler: any) => hooks.set(name, handler), logger: { warn() {} } } as unknown as OpenClawPluginApi);
  const presentation = { type: 'pubg_stats', status: 'ok', operation: 'report', groupBy: 'player', rows: [{ label: 'PlayerA', values: { kd: 1.5, damage: 1200 } }, { label: 'PlayerB', values: { kd: 2.0, damage: 2400 } }] };
  const card = '完整战报\nPlayerA KD 1.5 伤害 1200\nPlayerB KD 2.0 伤害 2400';
  const result = { role: 'toolResult', toolName: 'pubg_query_stats', content: [{ type: 'text', text: JSON.stringify({ status: 'ok', displayText: card, presentation }) }] };
  const reply = '今日战绩 PlayerA KD 1.5 伤害 1200';
  hooks.get('before_agent_finalize')!({ runId: 'r-card', sessionKey: 'group', lastAssistantMessage: reply, messages: [user('今日战绩'), call('pubg_query_stats', { team: true }), result] }, { sessionKey: 'group', trigger: 'user' });
  const send = hooks.get('reply_payload_sending')!;
  assert.equal(send({ payload: { text: '好的' }, runId: 'other', sessionKey: 'group' }, {}), undefined);
  assert.equal(send({ payload: { text: '好的' }, sessionKey: 'group' }, {}), undefined);
  const sent = send({ payload: { text: reply }, runId: 'r-card', sessionKey: 'group' }, {});
  assert.equal(sent?.payload?.text, card);
});

test('an image completion or an image request that mentions 吃鸡 is not a PUBG record claim', () => {
  const comment = '这 MAPPA 画风的咒术回战吃鸡小队给你端上来了！决赛圈对面怕是直接蒸发了。';
  const completion = user('<<<BEGIN_OPENCLAW_INTERNAL_CONTEXT>>> OpenClaw runtime context (internal): [Internal task completion event] source: image_generation ... 原始请求：生成四人吃鸡图片');
  assert.equal(assessPubgEvidence([completion, assistant(comment)], comment), 'not_applicable');
  assert.equal(assessPubgEvidence([user('生成吃鸡小队图片'), call('image_generate', { prompt: 'squad' }), assistant('开始画了，这次吃鸡小队包你满意。')], '开始画了，这次吃鸡小队包你满意。'), 'not_applicable');
  // A real 战绩 question with no data tool is still caught.
  assert.equal(assessPubgEvidence([user('今天吃鸡几局'), assistant('今天吃鸡 2 局')], '今天吃鸡 2 局'), 'missing_data');
});

test('bare record request: a person the model carried in from earlier chat is replaced by team=true', () => {
  const hooks = new Map<string, (event: any, context: any) => any>();
  const warnings: string[] = [];
  registerPubgEvidenceGuard({
    on: (name: string, handler: (event: any, context: any) => any) => { hooks.set(name, handler); },
    logger: { warn: (message: string) => warnings.push(message) },
  } as unknown as OpenClawPluginApi);
  const dispatch = hooks.get('before_dispatch')!;
  const toolCall = hooks.get('before_tool_call')!;
  const selector = { type: 'time_range', from: 'a', to: 'b' };
  const context = { sessionKey: 'group-1' };

  dispatch({ body: '今日战绩' }, context);
  const forced = toolCall({ toolName: 'pubg_query_stats', params: { selector, playerNames: ['SG_LabmemNo008'], operation: 'report' } }, context);
  assert.deepEqual(forced.params, { selector, operation: 'report', team: true, playerIds: [], playerNames: [], personIds: [] });
  assert.equal(toolCall({ toolName: 'pubg_query_stats', params: { selector, team: true } }, context), undefined);
  assert.equal(toolCall({ toolName: 'pubg_search_matches', params: { playerNames: ['x'] } }, context), undefined);
  assert.equal(toolCall({ toolName: 'pubg_query_stats', params: { playerNames: ['x'] } }, { sessionKey: 'other' }), undefined);

  for (const body of ['我的今日战绩', '猴今日战绩', '今天SG007战绩', '小队的']) {
    dispatch({ body }, context);
    assert.equal(toolCall({ toolName: 'pubg_query_stats', params: { personIds: ['p1'] } }, context), undefined, body);
  }
  assert.equal(warnings.length, 1);
});

test('bare record detection and scope rewrite', () => {
  for (const request of ['今日战绩', '今天战绩', '昨日战绩', '昨天战绩', '本周战绩', '@Kurisu 今天战绩']) assert.equal(isBareRecordRequest(request), true, request);
  for (const request of ['我的战绩', '我今日战绩', '猴昨日战绩', '']) assert.equal(isBareRecordRequest(request), false, request);
  assert.equal(isBareRecordRequest(undefined), false);
  assert.deepEqual(forceTeamScope({ personIds: ['p'], metrics: ['matches'] }), { metrics: ['matches'], personIds: [], playerNames: [], playerIds: [], team: true });
  for (const request of ['昨日战报', '昨天战报', '@Kurisu 昨日战报', '今日日报']) assert.equal(isBareRecordRequest(request), true, request);
  for (const request of ['我昨日战报', '猴昨日战报', '昨日小队战绩']) assert.equal(isBareRecordRequest(request), false, request);
  assert.equal(forceTeamScope({ team: true, metrics: ['matches'] }), undefined);
});

// OpenClaw applies a before_tool_call hook's params on top of the model's own: {...original, ...hook.params}.
const applyLikeOpenClaw = (original: Record<string, unknown>, hook: { params?: Record<string, unknown> } | undefined) => (hook?.params ? { ...original, ...hook.params } : original);
// The identity rule of the pubg tool: team=true must come with no other subject.
const conflicts = (params: Record<string, unknown>) => params.team === true && ['playerIds', 'playerNames', 'personIds', 'personAliases'].some((key) => Array.isArray(params[key]) && (params[key] as unknown[]).length > 0);

test('the three squad-record phrasings reach the tool as the whole team, never as identity_subject_conflict', () => {
  const hooks = new Map<string, (event: any, context: any) => any>();
  registerPubgEvidenceGuard({
    on: (name: string, handler: (event: any, context: any) => any) => { hooks.set(name, handler); },
    logger: { warn: () => undefined },
  } as unknown as OpenClawPluginApi);
  const dispatch = hooks.get('before_dispatch')!;
  const toolCall = hooks.get('before_tool_call')!;
  const selector = { type: 'relative_period', value: 'yesterday' };
  const base = { metrics: ['matches', 'kills'], selector, operation: 'report' };
  const cases: Array<[string, Record<string, unknown>]> = [
    ['昨天战绩', { ...base, personIds: ['arthur'] }],          // 11-09 17:56: two identity_subject_conflict errors
    ['昨天战绩', { ...base, playerNames: ['SG_LabmemNo007'] }],
    ['昨日战报', { ...base, groupBy: 'player', team: false, personIds: ['arthur'] }],  // 17:57: a single-person card
    ['昨日小队战绩', { ...base, groupBy: 'player', team: true }],                      // 17:58: already the team; left alone
  ];
  const context = { sessionKey: 'agent:main:whatsapp:group:1@g.us:thread:whatsapp-account-secondary' };
  const finals: Array<Record<string, unknown>> = [];
  for (const [request, params] of cases) {
    dispatch({ body: request, content: request }, context);
    const final = applyLikeOpenClaw(params, toolCall({ toolName: 'pubg_query_stats', params }, context));
    assert.equal(final.team, true, request);
    assert.equal(conflicts(final), false, `${request}: ${JSON.stringify(final)}`);
    finals.push(final);
  }
  // the model's own params, merged the old way (keys deleted instead of emptied), would have conflicted:
  const oldWay = { ...cases[0]![1], ...{ ...base, team: true } };
  assert.equal(conflicts(oldWay), true);
  assert.deepEqual(finals[3], cases[3]![1], 'an explicit team request is untouched');
});

test('alternating group senders clear carried aliases only for bare team reports', () => {
  const hooks = new Map<string, (event: any, context: any) => any>();
  registerPubgEvidenceGuard({ on: (name: string, handler: any) => hooks.set(name, handler), logger: { warn() {} } } as unknown as OpenClawPluginApi);
  for (const [senderId, body, subject, team] of [
    ['a', '昨天战绩', {}, true],
    ['b', '@Kurisu 本周战报', { team: true }, true],
    ['a', '猴昨日战绩', {}, false],
    ['b', '昨天我的战绩', {}, false],
  ] as const) {
    const context = { sessionKey: 'agent:main:whatsapp:group:alias-test', senderId };
    hooks.get('before_dispatch')!({ body }, context);
    const params = { ...subject, personAliases: ['猴'], metrics: ['matches'] };
    const final = applyLikeOpenClaw(params, hooks.get('before_tool_call')!({ toolName: 'pubg_query_stats', params }, context));
    assert.equal(final.team, team ? true : undefined, body);
    assert.deepEqual(final.personAliases, team ? [] : ['猴'], body);
    assert.deepEqual(final.metrics, ['matches'], body);
  }
});

function guardHooks() {
  const hooks: Record<string, (event: any, context: any) => any> = {};
  registerPubgEvidenceGuard({ on: (name: string, handler: any) => hooks[name] = handler, logger: { warn() {} } } as unknown as OpenClawPluginApi);
  return hooks;
}

const group = 'agent:main:whatsapp:group:123-456@g.us:thread:whatsapp-account-secondary';
const yesterday = { type: 'relative_period', value: 'yesterday' };
const personal = { personIds: ['me'], selector: yesterday };
const stats = { toolName: 'pubg_query_stats', params: personal };

test('interleaved group requests keep their own scope and match count across hook registrations', () => {
  const dispatch = guardHooks().before_dispatch!;
  const prompt = guardHooks().before_prompt_build!;
  const tool = guardHooks().before_tool_call!;
  const a = { sessionKey: group, senderId: 'a', messageId: '1' };
  const b = { ...a, senderId: 'b' };
  const c = { ...a, messageId: '2' };
  dispatch({ body: '昨天我的战绩' }, a);
  dispatch({ body: '近5场战绩' }, b);
  dispatch({ body: '昨天战绩' }, c);
  for (const [ctx, runId] of [[c, 'third'], [b, 'second'], [a, 'first'], [b, 'second']] as const) {
    prompt?.({}, { ...ctx, runId, amadeusMessageId: ctx.messageId });
  }
  const query = (runId: string) => applyLikeOpenClaw(personal, tool({ ...stats, runId }, { sessionKey: group }));
  assert.deepEqual(query('first'), personal);
  assert.deepEqual(query('second'), { ...personal, selector: undefined, recentMatches: 5 });
  assert.equal(query('third').team, true);
  assert.deepEqual(query('third').personIds, []);
  assert.deepEqual(query('second'), { ...personal, selector: undefined, recentMatches: 5 });
});

test('missing, mismatched, duplicate or expired bindings never borrow group policy', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const { before_dispatch: dispatch, before_prompt_build: prompt, before_tool_call: tool } = guardHooks();
  const ctx = { sessionKey: group, senderId: 'a', amadeusMessageId: 'bound', runId: 'good' };
  dispatch!({ body: '近7场战绩', messageId: 'bound' }, { sessionKey: group, senderId: 'a' });
  prompt?.({}, ctx);
  for (const mismatch of [{ senderId: 'b' }, { senderId: undefined }, { amadeusMessageId: undefined },
    { amadeusMessageId: 'unknown' }, { sessionKey: group + '-other' }, {}]) {
    prompt?.({}, { ...ctx, ...mismatch, runId: 'wrong' });
    assert.equal(tool!(stats, { sessionKey: group, runId: 'wrong' }), undefined);
  }
  assert.equal(tool!(stats, { sessionKey: group }), undefined);
  assert.equal(tool!(stats, { ...ctx, sessionKey: group + '-other' }), undefined);
  assert.equal(tool!({ ...stats, runId: 'other' }, ctx), undefined);
  assert.equal(tool!(stats, ctx).params.recentMatches, 7);
  t.mock.timers.tick(120_001);
  assert.equal(tool!(stats, ctx), undefined);
  prompt?.({}, ctx);
  assert.equal(tool!(stats, ctx), undefined);
});

test('a missing-data retry blocks its own run only, even after another run finalizes', () => {
  const finalize = guardHooks().before_agent_finalize!;
  const send = guardHooks().reply_payload_sending!;
  const ctx = { sessionKey: group };
  const bad = { ...ctx, runId: 'missing' };
  const good = { ...ctx, runId: 'other' };
  assert.equal(finalize({ lastAssistantMessage: reply, messages: [user('昨天战绩')] }, bad).action, 'revise');
  assert.equal(send({ payload: { text: reply } }, good), undefined);
  finalize({ lastAssistantMessage: '好的', messages: [user('你好')] }, good);
  assert.match(send({ payload: { text: reply } }, bad)?.payload.text ?? '', /不能确认结果/);
  assert.equal(send({ payload: { text: reply } }, bad)?.cancel, true);
});

test('account-scoped groups reject conflicts, replay and unbound runs while direct messages retain their scope', () => {
  const { before_dispatch: dispatch, before_prompt_build: prompt, before_tool_call: tool } = guardHooks();
  const sessionKey = 'agent:main:whatsapp:secondary:group:records';
  const ctx = { sessionKey, senderId: 'a', messageId: 'record' };
  const run = { ...ctx, runId: 'records', amadeusMessageId: ctx.messageId };
  dispatch!({ body: '近9场', senderId: 'b' }, ctx);
  prompt!({}, run);
  assert.equal(tool!(stats, run), undefined);
  dispatch!({ body: '近4场' }, ctx);
  prompt!({}, { ...run, trigger: 'cron' });
  assert.equal(tool!(stats, run), undefined);
  prompt!({}, run);
  dispatch!({ body: '昨天战绩' }, ctx);
  prompt!({}, { ...run, runId: 'replay' });
  assert.equal(tool!(stats, { sessionKey, runId: 'replay' }), undefined);
  assert.equal(tool!(stats, run).params.recentMatches, 4);
  prompt!({}, { ...run, amadeusMessageId: 'other' });
  assert.equal(tool!(stats, run), undefined);
  const dm = { ...ctx, sessionKey: 'agent:main:whatsapp:secondary:direct:records' };
  dispatch!({ body: '近9场' }, dm);
  assert.equal(tool!(stats, { ...dm, runId: 'direct' }).params.recentMatches, 9);
});

test('oldest group binding expires under load without redirecting its tool to newer requests', () => {
  const h = guardHooks();
  const sessionKey = group + '-busy';
  for (let i = 0; i <= 200; i++) {
    const senderId = 'one';
    const messageId = 'm' + i;
    h.before_dispatch!({ body: '近3场' }, { sessionKey, messageId, senderId });
    h.before_prompt_build!({}, { sessionKey, amadeusMessageId: messageId, senderId, runId: 'busy-' + i });
  }
  assert.equal(h.before_tool_call!(stats, { sessionKey, runId: 'busy-0' }), undefined);
  assert.equal(h.before_tool_call!(stats, { sessionKey, runId: 'busy-200' }).params.recentMatches, 3);
});

function deliveryHooks() {
  type Hook = (event: any, context: any) => any;
  const hooks: Record<string, Hook> = {};
  const sending: { handler: Hook; priority: number }[] = [];
  const api = {
    logger: { warn() {} },
    on(name: string, handler: Hook, options?: { priority?: number }) {
      if (name === 'reply_payload_sending') sending.push({ handler, priority: options?.priority ?? 0 });
      else hooks[name] = handler;
    },
  };
  api.on('reply_payload_sending', ({ payload }) => {
    if (payload.channelData?.amadeusDelivery) return;
    return { payload: { text: payload.text, channelData: { amadeusDelivery: { text: payload.text } } } };
  });
  registerPubgEvidenceGuard(api as unknown as OpenClawPluginApi);
  registerEmptyReplyGuard(api as unknown as OpenClawPluginApi);
  sending.sort((a, b) => b.priority - a.priority);
  function send(runId: string, payload: any, kind = 'final') {
    for (const { handler } of sending) {
      const result = handler({ kind, payload, runId, sessionKey: group }, { channelId: 'whatsapp' });
      if (result?.cancel) return;
      payload = result?.payload ?? payload;
    }
    return payload.channelData?.amadeusDelivery?.text;
  }
  return { send, finalize: hooks.before_agent_finalize!, after: hooks.after_tool_call! };
}

const wire = (text: string) => JSON.stringify({ version: 2, silent: false, parts: [{ kind: 'text', text }] });
const draft = wire('昨天 PUBG 战绩 9 场');
const report = '昨日战绩 PlayerA KD 1.56 伤害 1935.3';
const statsResult = {
  role: 'toolResult', toolName: 'pubg_query_stats', toolCallId: 'stats', isError: false,
  content: JSON.stringify({ status: 'ok', displayText: report, coverage: { complete: true, status: 'OK' }, presentation: {
    type: 'pubg_stats', status: 'ok', operation: 'report', groupBy: 'player', rows: [{ label: 'PlayerA', values: { kd: 1.56, damage: 1935.3 } }],
  } }),
};
const statsCall = (id?: string, args = {}) => ({ role: 'assistant', content: [
  { type: 'toolCall', id, name: 'pubg_query_stats', arguments: { team: true, ...args } },
] });
const reportMessages = [user('昨天战绩'), statsCall('stats'), statsResult];
const groupCtx = { sessionKey: group, trigger: 'user' };

test('the envelope prepared first in registration order never sends an unsupported score', () => {
  const { finalize, send } = deliveryHooks();
  const runId = 'wire-missing';
  assert.equal(finalize({ runId, messages: [user('昨天战绩')], lastAssistantMessage: draft }, groupCtx).reason, 'pubg_missing_data');
  assert.match(send(runId, { text: draft }), /不能确认结果/);
  assert.equal(send(runId, { text: draft }), undefined);
});

test('nonfinal blocks and status notices leave the pending verdict for the answer', () => {
  const { finalize, send } = deliveryHooks();
  const runId = 'wire-block';
  finalize({ runId, messages: [user('昨天战绩')], lastAssistantMessage: draft }, groupCtx);
  assert.equal(send(runId, { text: draft }, 'block'), draft);
  assert.equal(send(runId, { text: draft, isStatusNotice: true }), draft);
  assert.match(send(runId, { text: draft }), /不能确认结果/);
  assert.equal(send(runId, { text: draft }), undefined);
});

test('prepared WhatsApp replies use the complete current report once and keep sibling runs intact', () => {
  const { finalize, send } = deliveryHooks();
  const runId = 'wire-short';
  const full = wire(report + '。打得不错！');
  finalize({ runId, messages: reportMessages, lastAssistantMessage: draft }, groupCtx);
  finalize({ runId: 'wire-full', messages: reportMessages, lastAssistantMessage: full }, groupCtx);
  assert.equal(send('wire-full', { text: full }), full);
  assert.equal(send(runId, { text: '查询中' }, 'tool'), '查询中');
  assert.equal(send(runId, { text: 'NO_REPLY' }), 'NO_REPLY');
  assert.equal(send(runId, { text: '附件', mediaUrl: 'file:///photo' }), '附件');
  assert.equal(send(runId, { text: draft }), report);
  assert.equal(send(runId, { channelData: { amadeusDelivery: { text: report } } }), report);
  assert.equal(send(runId, { text: draft }), undefined);
});

test('only a single, complete verified group card can skip the rewrite', () => {
  const { finalize } = deliveryHooks();
  const check = (runId: string, messages: unknown[], ctx = groupCtx) =>
    finalize({ runId, messages, lastAssistantMessage: draft }, ctx)?.reason;
  assert.equal(check('one-card', reportMessages), undefined);
  assert.equal(check('partial-card', [...reportMessages.slice(0, 2), { ...statsResult, content: statsResult.content.replace('ok', 'partial') }]), 'pubg_reply_incomplete');
  assert.equal(check('two-cards', [...reportMessages, statsResult]), 'pubg_reply_incomplete');
  assert.equal(check('direct-card', reportMessages, { ...groupCtx, sessionKey: 'whatsapp:direct:sample' }), 'pubg_reply_incomplete');
  assert.equal(check('bad-card', [...reportMessages.slice(0, 2), { ...statsResult, content: statsResult.content.replace(report, '不完整') }]), 'pubg_reply_incomplete');
});

test('markup recovery runs before preparation and cannot reuse a rejected team report', () => {
  const { after, finalize, send } = deliveryHooks();
  const tool = { toolName: 'pubg_query_stats', result: { status: 'ok', displayText: report } };
  after({ ...tool, runId: 'wire-empty' }, groupCtx);
  assert.equal(send('wire-empty', { text: '**' }), report);
  const runId = 'wire-scope';
  after({ ...tool, runId }, groupCtx);
  const messages = [user('昨天小王的战绩'), ...reportMessages.slice(1)];
  assert.equal(finalize({ runId, messages, lastAssistantMessage: draft }, groupCtx).reason, 'pubg_wrong_scope');
  assert.notEqual(send(runId, { text: '**' }), report);
  assert.match(send(runId, { text: draft }), /不能确认结果/);
});

test('a blank draft cannot publish a team card for a personal question', () => {
  const { after, finalize, send } = deliveryHooks();
  const runId = 'wire-scope-blank';
  after({ runId, toolName: 'pubg_query_stats', result: { status: 'ok', displayText: report } }, groupCtx);
  const messages = [user('昨天小王的战绩'), ...reportMessages.slice(1)];
  finalize({ runId, messages, lastAssistantMessage: '**' }, groupCtx);
  assert.equal(send(runId, { text: '**' }), undefined);
});

function nativeReport(runId: string, body: string, transport = {}, inbound = {}, senderId = '+15550100000', dispatch = {}) {
  const ctx = { ...groupCtx, runId, senderId, messageId: runId };
  const hooks = guardHooks();
  hooks.before_dispatch!({ ...inbound, body, amadeusHabitatNative: { body, unchanged: true, audio: false,
    transport: { groupJid: '123-456@g.us', plainText: true, forwarded: false, fromMe: false, batched: false, senderE164: '+15550100000', ...transport },
  } }, { ...ctx, ...dispatch });
  const prompt = (override = {}) => hooks.before_prompt_build!({}, { ...ctx, channel: 'whatsapp', amadeusMessageId: ctx.messageId, ...override });
  const hint = prompt();
  return {
    hint, prompt,
    query: () => applyLikeOpenClaw(personal, hooks.before_tool_call!(stats, ctx)),
    check: (messages: unknown[], override = {}) => hooks.before_agent_finalize!(
      { messages, lastAssistantMessage: '伤害 123' }, { ...ctx, ...override })?.reason,
  };
}

test('WhatsApp reports bind the sender JID even when the phone number differs or is unavailable', () => {
  for (const senderJid of ['999000000000002@lid', '15550100000@s.whatsapp.net']) {
    for (const body of ['@999000000000001 昨天战绩', '@999000000000001 近5场战绩']) {
      const senderE164 = senderJid.endsWith('@lid') ? undefined : '+15550100000';
      const turn = nativeReport(senderJid + body, body, { senderJid, senderE164, selfMention: true }, {}, senderJid);
      assert.equal(turn.check([user(body), ...reportMessages.slice(1)]), undefined);
      assert.equal(turn.query().team, true);
      if (body.includes('近5场')) assert.equal(turn.query().recentMatches, 5);
      assert.equal(turn.check([user(body)]), 'pubg_missing_data');
    }
  }
});

test('a conflicting or malformed WhatsApp sender cannot authorize a team report', () => {
  const body = '@999000000000001 近5场战绩';
  const lid = '999000000000002@lid';
  for (const [i, [senderId, senderJid]] of [
    ['+15550100000', lid], [lid, '999000000000002@s.whatsapp.net'], [lid, '999000000000003@lid'],
    ...['123456@g.us', '123456:1@lid', '123456@lid.example', '123456@s.whatsapp.net.example',
      '000000@lid', '1@lid', '123456789012345678901@lid'].map(id => [id, id]),
  ].entries()) {
    const turn = nativeReport('jid-conflict-' + i, body, { selfMention: true, senderJid }, {}, senderId);
    assert.deepEqual(turn.query(), personal);
    assert.equal(turn.check([user(body), ...reportMessages.slice(1)]), 'pubg_wrong_scope');
  }
});

const memberId = '999000000000002@lid';
function textProjection(t: TestContext, pubgGroupNames?: ReadGroupRoster) {
  const registry = globalThis as Record<string, unknown>;
  const key = '__amadeusDeliveryBoundaryV2_20260930';
  const old = registry[key];
  t.after(() => { registry[key] = old; });
  registry[key] = { pubgGroupNames, projectTextDraft: (raw: string, runId: string) => {
    assert.ok(runId);
    const part = JSON.parse(raw).parts[0];
    return part.kind === 'text' ? part.text : undefined;
  } };
}

test('only a bound original WhatsApp group team report with text projection gets the short reply hint', t => {
  assert.equal(nativeReport('no-projection', '昨天战绩').hint, undefined);
  textProjection(t);
  const turn = nativeReport('short-prompt', '昨天战绩', { senderJid: memberId }, {}, memberId);
  assert.match(turn.hint.appendSystemContext, /pubg_query_stats.*report.*player.*displayText.*全队战绩/u);
  assert.deepEqual(turn.prompt(), turn.hint);
  for (const override of [{ channel: 'telegram' }, { messageProvider: 'telegram' }, { trigger: 'cron' }, { inputProvenance: { kind: 'internal' } }, { runId: 'not-bound' },
    { accountId: 'other' }, { sessionKey: 'whatsapp:direct:1' }, { senderId: 'other' }]) {
    assert.equal(turn.prompt(override), undefined);
  }
  assert.equal(turn.prompt(), undefined);
  for (const body of ['我的昨天战绩', '昨日小王的战绩', '你好']) assert.equal(nativeReport('no-hint-' + body, body).hint, undefined);
  for (const [i, transport] of [{ forwarded: true }, { plainText: false }, { senderJid: memberId }, { groupJid: '999@g.us' }].entries()) {
    assert.equal(nativeReport('no-hint-' + i, '昨天战绩', transport).hint, undefined);
  }
  assert.equal(nativeReport('no-hint-channel', '昨天战绩', {}, { channel: 'telegram' }).hint, undefined);
  assert.equal(nativeReport('no-hint-quote', '昨天战绩', {}, { replyToId: 'other' }).hint, undefined);
  const inbound = { isGroup: true, channel: 'whatsapp' };
  const route = { channelId: 'whatsapp', accountId: 'secondary', conversationId: '+15550100002' };
  const viaAccount = (run: string, event: object, dest: object) =>
    nativeReport(run, '昨天战绩', { senderJid: memberId }, event, memberId, dest).hint;
  assert.ok(viaAccount('account-recipient', inbound, route));
  assert.equal(viaAccount('other-group', inbound, { ...route, conversationId: '789@g.us' }), undefined);
  assert.equal(viaAccount('wrong-account', inbound, { ...route, accountId: 'primary' }), undefined);
  assert.equal(viaAccount('not-group', { ...inbound, isGroup: false }, route), undefined);
});

test('short team drafts keep a free-form reaction above the complete current card, once', t => {
  textProjection(t);
  const { finalize, send } = deliveryHooks();
  const ctx = { ...groupCtx, channel: 'whatsapp', senderId: memberId };
  const reaction = '你居然还记得看助攻，我差点就感动了。🙃';
  for (const [i, intro] of ['', reaction, '全队赢了！', '十杀！', '９９杀', 'KD 3.14', '@小王', 'https://bad.example',
    '哼，自己看！\n再来', '哼'.repeat(100)].entries()) {
    const runId = 'short-card-' + i;
    nativeReport(runId, '昨天战绩', { senderJid: memberId }, {}, memberId);
    const text = wire(intro ? intro + '\n全队战绩' : '全队战绩');
    assert.equal(finalize({ runId, messages: reportMessages, lastAssistantMessage: text }, ctx), undefined);
    assert.equal(send(runId, { text }), intro === reaction ? intro + '\n\n' + report : report);
    assert.equal(send(runId, { text }), undefined);
  }
  const voice = wire(reaction + '\n全队战绩').replace('"kind":"text"', '"kind":"voice"');
  nativeReport('short-voice-draft', '昨天战绩', { senderJid: memberId }, {}, memberId);
  assert.equal(finalize({ runId: 'short-voice-draft', messages: reportMessages, lastAssistantMessage: voice }, ctx)?.reason, 'pubg_reply_incomplete');
  assert.equal(send('short-voice-draft', { text: voice }), voice);
  for (const [i, value] of ['战绩在这里！', report + '。哼！'].entries()) {
    const runId = 'ordinary-draft-' + i;
    nativeReport(runId, '昨天战绩', { senderJid: memberId }, {}, memberId);
    const text = wire(value);
    assert.equal(finalize({ runId, messages: reportMessages, lastAssistantMessage: text }, ctx), undefined);
    assert.equal(send(runId, { text }), i === 0 ? report : text);
  }
});

test('an unbound, invalidated or expired heading cannot fall through to ordinary card repair', t => {
  textProjection(t);
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const { finalize, send } = deliveryHooks();
  const ctx = { ...groupCtx, channel: 'whatsapp', senderId: memberId };
  for (const runId of ['no-policy', 'invalid-policy', 'expired-policy']) {
    if (runId !== 'no-policy') {
      const turn = nativeReport(runId, '昨天战绩', { senderJid: memberId }, {}, memberId);
      if (runId === 'invalid-policy') turn.prompt({ amadeusMessageId: 'other' });
      else t.mock.timers.tick(120_001);
    }
    const text = wire(runId === 'expired-policy' ? '别眨眼！\n全队战绩' : '全队战绩');
    assert.equal(finalize({ runId, messages: reportMessages, lastAssistantMessage: text }, ctx)?.action, 'revise', runId);
    assert.equal(send(runId, { text }), SAFE_REPLY);
  }
});

test('a synthesized card is reserved for the original draft and recipient until sent once', t => {
  textProjection(t);
  const runId = 'reserved-card';
  nativeReport(runId, '昨天战绩', { senderJid: memberId }, {}, memberId);
  const text = wire('全队战绩');
  const ctx = { ...groupCtx, runId, channel: 'whatsapp', senderId: memberId };
  const { before_agent_finalize: finalize, reply_payload_sending: send } = guardHooks();
  const event = { messages: reportMessages, lastAssistantMessage: text };
  assert.equal(finalize!(event, ctx), undefined);
  const target = { ...ctx, channelId: 'whatsapp', messageId: runId, conversationId: '123-456@g.us', accountId: 'secondary' };
  for (const override of [{ channelId: undefined }, { channelId: 'telegram' }, { messageId: 'other' }, { senderId: 'other' }, { accountId: 'other' },
    { conversationId: '789@g.us' }, { conversationId: '123-456@g.us:thread:whatsapp-account-primary' }]) {
    assert.equal(send!({ payload: { text } }, { ...target, ...override })?.cancel, true);
  }
  assert.equal(send!({ payload: { text }, channel: 'telegram' }, target)?.cancel, true);
  for (const payload of [{ text: wire('别眨眼！\n全队战绩') }, { text: '**' }, { text, mediaUrl: 'file:///photo' }]) {
    assert.equal(send!({ payload }, target)?.cancel, true);
  }
  assert.equal(send!({ payload: { text } }, target)?.payload.text, report);
  assert.equal(finalize!(event, ctx), undefined);
  assert.equal(send!({ payload: { text } }, target)?.cancel, true);
});

test('a heading cannot authorize another subject, request, sender, failed or incomplete tool result', t => {
  textProjection(t);
  const { finalize, send } = deliveryHooks();
  const text = wire('哼，自己看！\n全队战绩');
  const output = JSON.parse(statsResult.content);
  const changed = (fields: object) => [...reportMessages.slice(0, 2), { ...statsResult, content: JSON.stringify({ ...output, ...fields }) }];
  const presentation = (fields: object) => changed({ presentation: { ...output.presentation, ...fields } });
  const cases: [unknown[], Record<string, unknown>?][] = [
    [reportMessages, { senderId: 'other' }], [reportMessages, { senderId: undefined }], [reportMessages, { accountId: 'other' }],
    [[user('今日战绩'), ...reportMessages.slice(1)]], [[user('昨天战绩'), call('pubg_query_stats', personal), statsResult]],
    [[...reportMessages, statsResult]], [[...reportMessages.slice(0, 2), { ...statsResult, isError: true }]],
    [[...reportMessages.slice(0, 2), { ...statsResult, toolCallId: 'another-call' }]],
    [reportMessages, { messageProvider: 'telegram' }], [reportMessages, { amadeusMessageId: 'other' }],
    [[user('昨天战绩'), statsResult, statsCall('stats')]], [[user('昨天战绩'), statsCall('stats', { groupBy: 'map' }), statsResult]],
    ...[undefined, '', ' '].map(id => [[user('昨天战绩'), statsCall(id), { ...statsResult, toolCallId: id }]] as [unknown[]]),
    [changed({ coverage: undefined })], [changed({ coverage: { complete: true, status: 'PARTIAL' } })],
    [presentation({ operation: undefined })], [presentation({ groupBy: undefined })], [presentation({ groupBy: 'map' })],
    [presentation({ groupBy: 'team' })], [presentation({ status: 'partial' })],
    ...[null, {}, { label: ' ', values: { kd: 1.56 } }, { label: 'X', values: {} }, { label: 'X', values: { kd: 'none' } }]
      .map(row => [presentation({ rows: [row] })] as [unknown[]]),
    [changed({ status: 'partial' })], [changed({ status: 'no_matches' })], [changed({ status: 'error' })],
    [changed({ presentation: { ...output.presentation, rows: [] } })], [changed({ coverage: { complete: false } })],
    [changed({ displayText: '缺少数据' })], [changed({ displayText: '1.56 1935.3' })], [reportMessages, { inputProvenance: { kind: 'internal' } }],
  ];
  for (const [i, [messages, overrides]] of cases.entries()) {
    const runId = 'bad-heading-' + i;
    nativeReport(runId, '昨天战绩', { senderJid: memberId }, {}, memberId);
    const ctx = { ...groupCtx, channel: 'whatsapp', senderId: memberId, ...overrides };
    assert.equal(finalize({ runId, messages, lastAssistantMessage: text }, ctx)?.action, 'revise', String(i));
    assert.equal(send(runId, { text }), SAFE_REPLY);
  }
});

const selfRequest = '@123456789012345 我的近五场战报';
const selfLookup = { role: 'assistant', content: [{ type: 'toolCall', id: 'lookup', name: 'identity_resolve',
  arguments: { reference: 'self', alias: 'ignored', personId: 'ignored', scope: 'group', mentionIndex: 0 } }] };
const unboundIdentity = { channel: 'whatsapp', accountId: 'secondary', conversationId: '123-456@g.us', platformUserId: memberId };
function unboundResult(fields = {}) {
  const details = { status: 'unbound', reliable: false, resolutionPath: 'unbound',
    reason: 'trusted_channel_identity_is_not_bound', unboundIdentity, ...fields };
  return { role: 'toolResult', toolName: 'identity_resolve', toolCallId: 'lookup', isError: false, details,
    content: [{ type: 'text', text: JSON.stringify(details) }] };
}

test('a confirmed unbound group sender gets binding guidance for their own PUBG report', () => {
  const runId = 'self-unbound';
  nativeReport(runId, selfRequest, { selfMention: true, senderJid: memberId }, {}, memberId);
  const { finalize, send } = deliveryHooks();
  const draft = wire('你的 WhatsApp 身份尚未绑定，所以暂时查不到你的 PUBG 战绩。');
  const messages = [user(selfRequest), selfLookup, unboundResult(), assistant(draft)];
  const revision = finalize({ runId, messages, lastAssistantMessage: draft }, { ...groupCtx, senderId: memberId });
  assert.match(send(runId, { text: draft }), /未绑定.*请.*绑定/u);
  assert.equal(revision, undefined);
  assert.equal(send(runId, { text: '额外内容' }), undefined);
});

test('unbound guidance requires a unique successful self lookup for this sender, account and group', () => {
  const ok = unboundResult();
  const wrong = { ...selfLookup, content: [{ ...selfLookup.content[0], arguments: { reference: 'mention' } }] };
  const pairs = [
    [], [selfLookup], [ok], [wrong, ok], [ok, selfLookup], [selfLookup, ok, ok], [selfLookup, selfLookup, ok],
    [selfLookup, ok, user(selfRequest)], [selfLookup, { ...ok, toolCallId: 'other' }], [selfLookup, { ...ok, isError: true }],
    [selfLookup, { ...ok, content: 'invalid' }], [selfLookup, { ...ok, details: { status: 'resolved' } }],
    [selfLookup, unboundResult({ reason: 'trusted_sender_metadata_unavailable' })],
    [selfLookup, unboundResult({ status: 'ambiguous' })],
    [selfLookup, unboundResult({ person: { personId: 'other' } })],
    ...[{ channel: 'telegram' }, { accountId: 'primary' }, { conversationId: '789@g.us' }, { platformUserId: 'other' }]
      .map(fields => [selfLookup, unboundResult({ unboundIdentity: { ...unboundIdentity, ...fields } })]),
  ];
  for (const [index, pair] of pairs.entries()) {
    const runId = 'reject-lookup-' + index;
    nativeReport(runId, selfRequest, { selfMention: true, senderJid: memberId }, {}, memberId);
    const { finalize, send } = deliveryHooks();
    const messages = [user(selfRequest), ...pair];
    assert.equal(finalize({ runId, messages, lastAssistantMessage: draft }, { ...groupCtx, senderId: memberId })?.reason, 'pubg_missing_data');
    assert.equal(send(runId, { text: draft }), SAFE_REPLY);
  }
});

test('a self lookup cannot establish a binding failure for another request or a forwarded message', () => {
  for (const [index, body] of ['昨日战绩', '昨天小王的战报', '@456 我的近五场战报', '我的昨天战绩'].entries()) {
    const turn = nativeReport('reject-scope-' + index, body, { forwarded: index === 3, senderJid: memberId }, {}, memberId);
    assert.equal(turn.check([user(body), selfLookup, unboundResult()]), 'pubg_missing_data', body);
  }
  const turn = nativeReport('reject-context', '我的昨天战绩', { senderJid: memberId }, {}, memberId);
  const messages = [user('我的昨天战绩'), selfLookup, unboundResult()];
  for (const override of [{ senderId: 'other' }, { senderId: undefined }, { accountId: 'primary' }, { runId: 'different' }]) {
    assert.equal(turn.check(messages, override), 'pubg_missing_data');
  }
  assert.equal(turn.check([user('我的今天战绩'), selfLookup, unboundResult()]), 'pubg_missing_data');
});

test('the unbound reply cannot relay a draft, attachments, identifiers or a notice to another group', () => {
  for (const [index, overrides] of [{}, { accountId: 'other' }, { conversationId: '789@g.us' }, { channelId: 'telegram' }].entries()) {
    const runId = 'notice-scope-' + index;
    nativeReport(runId, selfRequest, { selfMention: true, senderJid: memberId }, {}, memberId);
    const hooks = guardHooks();
    const messages = [user(selfRequest), selfLookup, unboundResult()];
    hooks.before_agent_finalize!({ runId, messages, lastAssistantMessage: draft }, { ...groupCtx, senderId: memberId });
    assert.equal(hooks.reply_payload_sending!({ sessionKey: group, payload: { text: '其他消息' } }, { channelId: 'whatsapp' }), undefined);
    const payload = { text: draft, mediaUrl: 'file:///unsafe', attachments: [{}], spokenText: 'untrusted' };
    const sent = hooks.reply_payload_sending!({ runId, sessionKey: group, payload }, { channelId: 'whatsapp', ...overrides });
    if (index) assert.deepEqual(sent.payload, { text: SAFE_REPLY });
    else assert.deepEqual(sent.payload, { text: '你的 WhatsApp 身份还未绑定，暂时查不到个人战绩。请联系机器人主人确认身份并完成绑定。' });
  }
});

test('bound native reports use the same whole-team scope for the tool and the current answer', () => {
  for (const [body, count] of [['@123 近5场战绩', 5], ['最近三局战报', 3], ['近 5 场的 PUBG 战绩？', 5]] as const) {
    const turn = nativeReport('native-' + count + '-' + body.length, body, { selfMention: body.startsWith('@') });
    const query = turn.query();
    assert.equal(query.team, true);
    assert.deepEqual(query.personIds, []);
    assert.equal(query.recentMatches, count);
    assert.equal(query.selector, undefined);
    const messages = [user(body), call('pubg_query_stats', { team: true, recentMatches: count }), statsResult];
    assert.equal(turn.check(messages), undefined);
    assert.equal(turn.check([user('我的近五场战绩'), ...messages.slice(1)]), 'pubg_wrong_scope');
    assert.equal(turn.check([user('我的近五场战绩'), ...messages.slice(1)], { runId: 'unbound' }), 'pubg_wrong_scope');
  }
});

test('native reports require fresh evidence even when the request only says 战报 or 日报', () => {
  for (const [i, body] of ['昨日战报', '今日日报', '最近三局战报'].entries()) {
    const turn = nativeReport('missing-native-' + i, body);
    assert.equal(turn.check([...reportMessages, user(body)]), 'pubg_missing_data');
    assert.equal(turn.check([user(body), call('pubg_query_stats', { team: true }), result('pubg_query_stats', 'error')]), 'pubg_missing_data');
  }
});

test('native group reports never infer the whole team from a named, ambiguous or forwarded request', () => {
  for (const [i, body] of ['@123 昨日战绩', '@123 @456 昨日战绩', '@某人 昨日战绩', '我的近五场战绩',
    '猴近5场战绩', '近5场', '近101场战绩', '昨日前5场战绩', '近5场战绩', '昨天战绩'].entries()) {
    const turn = nativeReport('unsafe-native-' + i, body, { selfMention: i === 1, forwarded: i >= 8 });
    assert.equal(turn.query().team, undefined, body);
    assert.deepEqual(turn.query().personIds, ['me']);
    if (i <= 4) assert.equal(turn.check([user(body), ...reportMessages.slice(1)]), 'pubg_wrong_scope');
  }
});

test('a short request prefix does not turn a squad report into a personal report', () => {
  for (const [index, body] of ['查一下昨天战报', '@123 帮忙查一下昨天战报', '请看看昨日战绩', '看下近五场战绩'].entries()) {
    const turn = nativeReport('request-prefix-' + index, body, { selfMention: true });
    assert.equal(turn.query().team, true, body);
    assert.equal(turn.check([user(body), ...reportMessages.slice(1)]), undefined);
    assert.equal(turn.check([user(body)]), 'pubg_missing_data');
  }
});

test('personal 战报 requires individual evidence without treating an ordinary daily update as a game', () => {
  for (const [index, body] of ['@123 我的近五场战报', '本人昨日战报', '我的战报', '@123 猴昨天战报', '小王近五场战报', '昨天我的战报',
    '昨天小王的战报', '请查一下小王昨天战报', '@123 看看我的近五场战报'].entries()) {
    const turn = nativeReport('personal-report-' + index, body, { selfMention: true });
    assert.equal(turn.query().team, undefined);
    assert.equal(turn.check([user(body), ...reportMessages.slice(1)]), 'pubg_wrong_scope');
    assert.equal(turn.check([user(body)]), 'pubg_missing_data');
    assert.equal(turn.check([user(body), call('pubg_query_stats', personal), result('pubg_query_stats', 'ok')]), undefined);
  }
  for (const [index, body] of ['我的工作日报', '我的日报', '我的战报做成海报了吗', '阅读今天的销售战报', '小王的工作日报'].entries()) {
    assert.equal(nativeReport('ordinary-' + index, body).check([user(body)]), undefined);
  }
});

test('only original text from the same WhatsApp group can override the selector or subject', () => {
  for (const [index, transport] of [{ forwarded: true }, { batched: true }, { plainText: false },
    { groupJid: undefined }, { groupJid: '123@g.us' }, { senderE164: 'other' }].entries()) {
    const turn = nativeReport('foreign-report-' + index, '近三局战报', transport);
    assert.deepEqual(turn.query(), personal, JSON.stringify(transport));
    assert.equal(turn.check([user('近三局战报'), ...reportMessages.slice(1)]), 'pubg_wrong_scope');
  }
  const quoted = nativeReport('quoted-report', '近三局战报', {}, { replyToId: 'another' });
  assert.deepEqual(quoted.query(), personal);
  assert.equal(quoted.check([user('近三局战报'), ...reportMessages.slice(1)]), 'pubg_wrong_scope');
  const named = nativeReport('named-report', '@456 近三局战报');
  assert.equal(named.query().team, undefined);
  assert.equal(named.check([user('@456 近三局战报'), ...reportMessages.slice(1)]), 'pubg_wrong_scope');
  const alias = nativeReport('named-team', '@team 昨日战报');
  assert.equal(alias.check([user('@team 昨日战报'), ...reportMessages.slice(1)]), 'pubg_wrong_scope');
});

test('only verified group results can replace a markup-only typed draft before preparation', (t) => {
  const registry = globalThis as Record<string, unknown>;
  const key = '__amadeusDeliveryBoundaryV2_20260930';
  const old = registry[key];
  t.after(() => { if (old === undefined) delete registry[key]; else registry[key] = old; });
  const markup = wire('**');
  registry[key] = { projectTextDraft: (raw: string) => raw === markup ? '**' : undefined };
  const { after, finalize, send } = deliveryHooks();
  const turns = [
    ['@123 昨天战绩', report], ['@123 我的近5场战绩', SAFE_REPLY],
    ['@123 我的近五场战报', SAFE_REPLY], ['昨日战报', undefined],
  ] as const;
  for (const [index, [body, expected]] of turns.entries()) {
    const runId = 'typed-markup-' + index;
    nativeReport(runId, body, { selfMention: true });
    const failed = expected === undefined;
    after({ runId, toolName: 'pubg_query_stats', result: { status: failed ? 'error' : 'ok', displayText: report } }, groupCtx);
    const messages = [user(body), reportMessages[1], failed ? result('pubg_query_stats', 'error') : statsResult];
    finalize({ runId, messages, lastAssistantMessage: markup }, groupCtx);
    assert.equal(send(runId, { text: markup }, 'block'), markup);
    assert.equal(send(runId, { text: markup, mediaUrl: 'file:///photo' }), markup);
    assert.equal(send(runId, { text: wire('🏆') }), wire('🏆'));
    assert.equal(send(runId, { text: markup }), expected, body);
    assert.equal(send(runId, { text: markup }), undefined);
  }
});

test('a verified personal card can repair a text draft but never replace a voice reply', (t) => {
  const registry = globalThis as Record<string, unknown>;
  const key = '__amadeusDeliveryBoundaryV2_20260930';
  const old = registry[key];
  t.after(() => { if (old === undefined) delete registry[key]; else registry[key] = old; });
  const markup = wire('**');
  registry[key] = { projectTextDraft: (raw: string) => raw === markup ? '**' : undefined };
  const { after, finalize, send } = deliveryHooks();
  const voice = JSON.stringify({ version: 2, silent: false, parts: [
    { kind: 'voice', speechText: '結論です。', emotion: 'soft' }, { kind: 'text', text: '中文：昨天战绩 9 场。' },
  ] });
  for (const [runId, body, raw] of [
    ['personal-draft', '昨天我的战绩', markup],
    ['named-draft', '小王昨天战绩', markup],
    ['voice-draft', '全队战绩', voice],
  ] as const) {
    const ctx = { ...groupCtx, senderId: '+15550100000' };
    nativeReport(runId, body);
    after({ runId, toolName: 'pubg_query_stats', result: { status: 'ok', displayText: report } }, ctx);
    const messages = [user(body), call('pubg_query_stats', raw === voice ? { team: true } : personal), statsResult];
    const action = finalize({ runId, messages, lastAssistantMessage: raw }, ctx);
    assert.equal(action?.reason, raw === voice ? 'pubg_reply_incomplete' : undefined, body);
    assert.equal(send(runId, { text: raw }), raw === voice ? voice : report, body);
  }
});

test('the last-N exception needs the same sender, run, user message and successful result', () => {
  const body = '近五场战绩';
  const turn = nativeReport('native-bound', body);
  const messages = [user(body), ...reportMessages.slice(1)];
  assert.equal(turn.check(messages, { runId: 'wrong-run' }), 'pubg_wrong_scope');
  assert.equal(turn.check(messages, { senderId: 'another-member' }), 'pubg_wrong_scope');
  assert.equal(turn.check(messages, { sessionKey: group + '-other' }), 'pubg_wrong_scope');
  assert.equal(turn.check(messages.slice(1)), undefined);
  assert.equal(turn.check([user(body), call('pubg_query_stats', { team: true }), result('pubg_query_stats', 'error')]), 'pubg_missing_data');
  assert.equal(turn.check(messages), undefined);
  assert.deepEqual(messages[0], user(body));
});

test('an absent request or failed tool never releases an obtained group card', () => {
  const { after, finalize, send } = deliveryHooks();
  const body = '最近三局战报';
  for (const [i, messages] of [reportMessages.slice(1), [user(body), reportMessages[1], { ...statsResult, isError: true }]].entries()) {
    const runId = 'native-card-' + i;
    nativeReport(runId, body);
    after({ runId, toolName: 'pubg_query_stats', result: { status: 'ok', displayText: report } }, groupCtx);
    finalize({ runId, messages, lastAssistantMessage: '**' }, groupCtx);
    assert.equal(send(runId, { text: '**' }), undefined);
  }
});

test('a canonical card cannot cross group, account or conflicting hook identities', () => {
  const finalize = guardHooks().before_agent_finalize!;
  const send = guardHooks().reply_payload_sending!;
  const a = { ...groupCtx, runId: 'shared-card' };
  const b = { ...a, sessionKey: group.replace('123-456', '789') };
  const payload = { text: draft };
  const event = { messages: reportMessages, lastAssistantMessage: draft };
  finalize(event, a);
  for (const ctx of [b, { ...a, sessionKey: group.replace('secondary', 'primary') }, { runId: a.runId }]) {
    assert.equal(send({ payload }, ctx), undefined);
  }
  assert.equal(send({ payload, sessionKey: b.sessionKey }, a), undefined);
  finalize({ ...event, sessionKey: a.sessionKey }, b);
  assert.equal(send({ payload }, b), undefined);
  assert.equal(send({ payload }, a)?.payload.text, report);
});

test('a conflicting delivery run ID cannot bypass a missing-data verdict', () => {
  const finalize = guardHooks().before_agent_finalize!;
  const send = guardHooks().reply_payload_sending!;
  const ctx = { ...groupCtx, runId: 'unsupported' };
  const payload = { text: draft };
  finalize({ messages: [user('昨日战绩')], lastAssistantMessage: draft }, ctx);
  assert.match(send({ payload, runId: 'other' }, ctx)?.payload.text ?? '', /不能确认结果/);
  assert.equal(send({ payload, runId: ctx.runId }, { ...ctx, runId: '' })?.cancel, true);
  assert.equal(send({ payload }, { ...ctx, runId: 'other' }), undefined);
});

test('a verified answer in another group with the same run ID leaves the original verdict intact', () => {
  const finalize = guardHooks().before_agent_finalize!;
  const send = guardHooks().reply_payload_sending!;
  const a = { ...groupCtx, runId: 'shared-verdict' };
  const b = { ...a, sessionKey: group.replace('123-456', '789') };
  finalize({ messages: [user('昨日战绩')], lastAssistantMessage: draft }, a);
  finalize({ messages: reportMessages, lastAssistantMessage: report }, b);
  assert.equal(send({ payload: { text: report } }, b), undefined);
  assert.match(send({ payload: { text: draft } }, a)?.payload.text ?? '', /不能确认结果/);
});

test('a shortened or missing delivery session keeps the unsupported run blocked', () => {
  const finalize = guardHooks().before_agent_finalize!;
  const send = guardHooks().reply_payload_sending!;
  const runId = 'short-session';
  finalize({ runId, messages: [user('昨日战绩')], lastAssistantMessage: draft }, groupCtx);
  const event = { runId, payload: { text: draft } };
  assert.match(send(event, { sessionKey: 'whatsapp:group:123-456@g.us' })?.payload.text ?? '', /不能确认结果/);
  assert.equal(send(event, {})?.cancel, true);
});

test('two unsupported results with a reused run id each get exactly one warning in their own group', () => {
  const finalize = guardHooks().before_agent_finalize!;
  const send = guardHooks().reply_payload_sending!;
  const a = { ...groupCtx, runId: 'duplicate-run' };
  const b = { ...a, sessionKey: group.replace('123-456', '789') };
  for (const ctx of [a, b]) finalize({ messages: [user('昨日战绩')], lastAssistantMessage: draft }, ctx);
  for (const ctx of [b, a]) {
    assert.equal(send({ payload: { text: draft } }, ctx)?.payload.text, SAFE_REPLY);
    assert.equal(send({ payload: { text: draft } }, ctx)?.cancel, true);
  }
});

test('a weekly PUBG appointment is a schedule only when both the question and the whole text draft agree', (t) => {
  const registry = globalThis as Record<string, unknown>;
  const key = '__amadeusDeliveryBoundaryV2_20260930';
  const old = registry[key];
  t.after(() => { if (old === undefined) delete registry[key]; else registry[key] = old; });
  const { finalize, send } = deliveryHooks();
  const request = '@123456 请把「我们群每周五20:30打吃鸡」原样作为本群每周开黑约定再记一次。如果重复了直接告诉我。';
  const answer = '已经有这条约定了，本群每周五 20:30 玩 PUBG，不用再记。';
  const question = '周五几点打吃鸡？';
  const schedule = '本群约定每周五 20:30 打吃鸡。';
  const search = [call('memory_search', { query: '开黑' }), { role: 'toolResult', toolName: 'memory_search',
    content: JSON.stringify({ results: [{ source: 'memory', snippet: '- (2026-10-01) 本群每周五 20:30 玩PUBG' }] }) }];
  const examples: [string, string, boolean][] = [
    [request, answer, true], [question, schedule, true], [question, answer, false],
    [request, '重复了。群里已经记了「本群每周五 20:30 玩PUBG」，这次没再写入。', true],
    [question, '本群曾约定每周五 20:30（上海时间）玩 PUBG。', true],
    [question + '昨天战绩呢？', schedule, false], ['他说「周五几点打吃鸡？」', schedule, false],
    [question, '本群每周五 20:30 吃鸡。', false], [question, schedule + '昨晚吃鸡了。', false],
    [question, '本群周五 20:30 打吃鸡了。', false], [question, '本群每周五 20:30 玩 PUBG 了。', false],
    [question, schedule + '上次赢了。', false], [question, schedule + '3 杀。', false],
    [question, schedule + '他绑定了某账号。', false], [request, answer.replace('20:30', '21:30'), false],
  ];
  for (const [i, [body, text, allowed]] of examples.entries()) {
    const runId = 'weekly-' + i;
    const raw = wire(text);
    registry[key] = { projectTextDraft: (value: string) => value === raw ? text : undefined };
    const messages = [user(body), ...search];
    const action = finalize({ runId, messages, lastAssistantMessage: raw }, groupCtx);
    assert.equal(send(runId, { text: raw }), allowed ? raw : SAFE_REPLY, text);
    assert.equal(action?.reason, allowed ? undefined : 'pubg_missing_data');
    assert.equal(send(runId, { text: draft }), undefined);
  }
  for (const [index, result] of [
    { results: [] }, { results: [{ source: 'memory', snippet: '本群每周五 21:30 玩 PUBG' }] },
    { results: [{ source: 'memory', snippet: '本群每周四 20:30 玩 PUBG' }] },
    { results: [{ source: 'memory', snippet: '本群每周五 20:30 玩 CS2' }] },
    { error: 'offline', results: [{ source: 'memory', snippet: '本群每周五 20:30 玩 PUBG' }] },
  ].entries()) {
    const raw = wire(answer);
    const runId = 'weekly-other-' + index;
    registry[key] = { projectTextDraft: () => answer };
    const messages = [user(request), search[0], { ...search[1], content: JSON.stringify(result) }];
    finalize({ runId, messages, lastAssistantMessage: raw }, groupCtx);
    assert.equal(send(runId, { text: raw }), SAFE_REPLY);
  }
  const raw = wire(schedule);
  registry[key] = { projectTextDraft: (value: string) => value === raw ? schedule : undefined };
  finalize({ runId: 'no-schedule-proof', messages: [user(question)], lastAssistantMessage: raw }, groupCtx);
  assert.equal(send('no-schedule-proof', { text: raw }), SAFE_REPLY);
  const runId = 'weekly-changed';
  finalize({ runId, messages: [user(question), ...search], lastAssistantMessage: raw }, groupCtx);
  assert.equal(send(runId, { text: draft }), SAFE_REPLY);
});

test('a blocked PUBG draft cannot attach the tool link, even if the refusal has no match claims', t => {
  const key = '__amadeusDeliveryBoundaryV2_20260930';
  const registry = globalThis as Record<string, unknown>;
  const old = registry[key];
  t.after(() => { registry[key] = old; });
  const decisions: [string, boolean][] = [];
  registry[key] = { setReplyLinkBlocked: (runId: string, blocked: boolean) => decisions.push([runId, blocked]) };
  const { finalize } = deliveryHooks();
  const runId = 'wrong-scope-share';
  const messages = [user('我的昨天战绩'), ...reportMessages.slice(1)];
  finalize({ runId, messages, lastAssistantMessage: report }, groupCtx);
  finalize({ runId, messages, lastAssistantMessage: '无法确认。' }, groupCtx);
  finalize({ runId, messages: reportMessages, lastAssistantMessage: report }, groupCtx);
  assert.deepEqual(decisions, [[runId, true], [runId, true], [runId, false]]);
});

const filledDamageArgs = {
  actorPlayer: 'all', victimPlayer: 'all', source: 'GUN', meleeKind: 'OTHER',
  selector: { type: 'relative_period', value: 'today' }, refresh: false,
};

test('the current native all-team damage question overrides every invented direction and action filter', () => {
  for (const [i, [question, period]] of [
    ['今日队内误伤', 'today'], ['昨日队内误伤', 'yesterday'], ['@111111 帮忙查一下 昨天的队内误伤详情？', 'yesterday'],
    ['今天队友误伤统计', 'today'], ['前天队内误伤记录', 'day_before_yesterday'],
  ].entries()) {
    const run = 'damage-all-' + i;
    const turn = nativeReport(run, question, { senderJid: memberId, selfMention: question.startsWith('@') }, {}, memberId);
    assert.match(turn.hint?.appendSystemContext ?? '', /pubg_query_team_damage.*全部/u);
    const tool = guardHooks().before_tool_call!;
    const input = { ...filledDamageArgs, sessionId: 'request', ...(i === 1 ? { actorPlayer: 'alpha', victimPlayer: 'beta' } : {}) };
    const ctx = { ...groupCtx, channelId: '123-456@g.us', requester: { senderId: memberId, accountId: 'secondary', channel: 'whatsapp' }, runId: run };
    const event = { toolName: 'pubg_query_team_damage', params: input };
    const params = applyLikeOpenClaw(input, tool(event, ctx));
    assert.deepEqual(params.selector, { type: 'relative_period', value: period });
    assert.equal(params.sessionId, 'request');
    assert.equal(params.refresh, true);
    for (const k of ['actorPlayer','victimPlayer','source','meleeKind']) assert.equal(params[k], undefined, k);
    assert.equal(tool({ ...event, runId: 'different' }, ctx), undefined);
    for (const requester of [{ senderId: 'unrelated' }, { accountId: 'wrong' }, { channel: 'telegram' }]) {
      assert.equal(tool(event, { ...ctx, requester }), undefined);
    }
    assert.equal(tool(event, { ...ctx, sessionKey: group + '-other' }), undefined);
    assert.equal(tool(event, { ...ctx, channelId: '555@g.us' }), undefined);
    assert.deepEqual(turn.query(), personal);
  }
});

test('team damage filters are preserved on named, filtered, quoted, forwarded, expired and conflicting turns', t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const plain = '今日队内误伤';
  const tool = guardHooks().before_tool_call!;
  const cases: [string, object?, object?, object?][] = [
    ['今日小王对小张的队内误伤'], ['昨日队内误伤只看飞踢'], ['今天的拳击误伤'], ['我的今日队内误伤'],
    ['@别人 今日队内误伤'], ['今日队内误伤\n只看小王'], ['昨天的队内误伤和今天的战绩'],
    [plain, { forwarded: true }], [plain, { batched: true }], [plain, {}, { replyToId: 'another' }],
    [plain, {}, {}, { accountId: 'wrong' }], [plain, {}, {}, { conversationId: '999@g.us' }],
  ];
  for (const [i, [q, transport, event, dispatch]] of cases.entries()) {
    const run = 'damage-filter-' + i;
    const turn = nativeReport(run, q, { senderJid: memberId, ...transport }, event, memberId, dispatch);
    assert.equal(turn.hint, undefined);
    assert.equal(tool({ toolName: 'pubg_query_team_damage', params: filledDamageArgs }, { ...groupCtx, runId: run }), undefined);
  }
  const runId = 'damage-expire';
  nativeReport(runId, plain, { senderJid: memberId }, {}, memberId);
  t.mock.timers.tick(120_001);
  assert.equal(tool({ toolName: 'pubg_query_team_damage', params: filledDamageArgs }, { ...groupCtx, runId }), undefined);
});

test('the same report takes different group reactions verbatim without a prescribed lead or fallback', async t => {
  const { FIXTURES } = await import('./shared-glue-fixtures.js');
  const { jsonToolResult } = await import('../src/index.js');
  textProjection(t);
  const { finalize, send } = deliveryHooks();
  const body = '昨日战绩';
  const tool = jsonToolResult('pubg_query_stats', structuredClone(FIXTURES.stats_ok.envelope) as never, undefined, undefined, true);
  assert.equal(tool.content[0].type, 'text');
  const raw = JSON.parse(tool.content[0].text);
  assert.equal(raw.commentaryLead, undefined);
  const card = raw.displayText + '\n\n🔗 https://share.example/s/AAAAAAAAAAAAAAAAAAAAAA';
  const ctx = { ...groupCtx, channel: 'whatsapp', senderId: memberId };
  const valid = [
    '你刚才还说没人肯扶你。你再看看救援那栏，是不是该换你请客了？',
    '布丁给谁这件事我可没答应当裁判啊，助攻那栏我倒是看得有点高兴。🍮',
    '我看你是想听人夸你。好吧，昨天这场均确实漂亮。',
    '004 是伤害第一，布丁也该归他？等会，刚才说好要给 007 这个救援王留一份的。',
  ];
  for (const [i, intro] of [...valid, '', '007 是伤害第一。', '九十九杀，真离谱。', '你们赢了99局。', '去看 https://untrusted.example/', '开头。\n另起一段。', '@小王 好厉害。', '咦'.repeat(150)].entries()) {
    const runId = 'paragraph-' + i;
    const turn = nativeReport(runId, body, { senderJid: memberId }, {}, memberId);
    assert.match(turn.hint.appendSystemContext, /人设.*一段锐评吐槽/u);
    assert.doesNotMatch(turn.hint.appendSystemContext, /commentaryLead|35～70|已写好|硬凑吐槽/u);
    const text = wire((intro && intro + '\n') + '全队战绩');
    const result = { ...statsResult, content: JSON.stringify({ ...raw, displayText: card, commentaryLead: '不可信的替换文本' }) };
    assert.equal(finalize({ runId, messages: [user(body), statsCall('stats'), result], lastAssistantMessage: text }, ctx), undefined);
    assert.equal(send(runId, { text }), valid.includes(intro) ? intro + '\n\n' + card : card);
    assert.equal(send(runId, { text }), undefined);
  }
});

test('a group reply guide belongs to one live stats call in the originating session', async t => {
  const { takeTeamReportCall } = await import('../src/evidence-guard.js');
  textProjection(t);
  const before = guardHooks().before_tool_call!;
  const origin = { sessionKey: group, messageChannel: 'whatsapp', agentAccountId: 'secondary', requesterSenderId: memberId };
  function bind(id: string, body = '昨日战绩', context = {}) {
    const runId = 'guide-' + id;
    const turn = nativeReport(runId, body, { senderJid: memberId }, {}, memberId);
    before({ toolName: 'pubg_query_stats', toolCallId: id, params: { team: true } }, { ...groupCtx, runId, ...context });
    return turn;
  }
  bind('unique');
  for (const override of [{ sessionKey: 'other' }, { requesterSenderId: 'other' }, { agentAccountId: 'other' }, { messageChannel: 'telegram' }]) {
    assert.equal(takeTeamReportCall('unique', { ...origin, ...override }), false);
  }
  assert.equal(takeTeamReportCall('other', origin), false);
  assert.equal(takeTeamReportCall('unique', origin), true);
  assert.equal(takeTeamReportCall('unique', origin), false);
  bind('personal', '我昨日的战绩');
  bind('conflict', '昨日战绩', { toolCallId: 'another' });
  bind('mismatch', '昨日战绩', { requester: { senderId: 'other' } });
  bind('invalid').prompt({ amadeusMessageId: 'changed' });
  for (const id of ['personal', 'conflict', 'another', 'mismatch', 'invalid']) {
    assert.equal(takeTeamReportCall(id, origin), false, id);
  }
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  bind('expired');
  t.mock.timers.tick(120_001);
  assert.equal(takeTeamReportCall('expired', origin), false);
});

test('reviewed group names are applied to the model paragraph only, never the verified PUBG card', async t => {
  textProjection(t, reviewedRoster);
  const { FIXTURES } = await import('./shared-glue-fixtures.js');
  const { jsonToolResult } = await import('../src/index.js');
  const body = '昨日战绩';
  const { tool, envelope } = FIXTURES.stats_ok;
  const block = jsonToolResult(tool, structuredClone(envelope) as never, undefined, undefined, true).content[0]!;
  assert.equal(block.type, 'text');
  const raw = JSON.parse(block.text);
  assert.match(raw.replyGuide, /本群名册.*称呼/u);
  const ctx = { ...groupCtx, channel: 'whatsapp', senderId: memberId };
  const msg = { ...statsResult, content: block.text };
  const messages = [user(body), statsCall('stats'), msg];
  for (const [i, intro, expected] of [
    [1, '004 这个助攻王，得给 SG_LabmemNo007 留一口吧。', '阿蓝 这个助攻王，得给 小雨 留一口吧。'],
    [2, '小雨是伤害第一，布丁给他。', ''],
    [3, '你刚才还笑他呢，结果救援王是小雨。', '你刚才还笑他呢，结果救援王是小雨。'],
    [4, '007 这救援王当得，队友一倒就得去上班。说好开黑，怎么就你在值夜班？', '小雨 这救援王当得，队友一倒就得去上班。说好开黑，怎么就你在值夜班？'],
  ] as const) {
    const runId = 'address-stats-' + i;
    const { hint } = nativeReport(runId, body, { senderJid: memberId }, {}, memberId);
    assert.match(hint.appendSystemContext, /本群名册/u);
    const text = wire(intro + '\n全队战绩');
    const { before_agent_finalize: finalize, reply_payload_sending: send } = guardHooks();
    assert.equal(finalize!({ runId, messages, lastAssistantMessage: text }, ctx), undefined);
    const outgoing = send!({ payload: { text }, runId, sessionKey: group }, { channelId: 'whatsapp' });
    assert.equal(outgoing.payload.text, (expected && expected + '\n\n') + raw.displayText);
  }
});

const reviewedRoster: ReadGroupRoster = scopeId => {
  assert.equal(scopeId, '123-456@g.us');
  return [['阿蓝', 'SG_LabmemNo004'], ['小雨', 'SG_LabmemNo007']].map(([addressAs, externalId]) => ({
    scopeId, addressAs, account: externalId,
  }));
};

test('group damage commentary keeps the exact card, account IDs and reaction, and ignores unrelated messages', async t => {
  textProjection(t, reviewedRoster);
  const { FIXTURES } = await import('./shared-glue-fixtures.js');
  const { jsonToolResult } = await import('../src/index.js');
  const body = '昨日队内误伤';
  const { tool, envelope } = FIXTURES.team_damage;
  const block = jsonToolResult(tool, structuredClone(envelope) as never, undefined, undefined, true).content[0]!;
  assert.equal(block.type, 'text');
  const raw = JSON.parse(block.text);
  assert.match(raw.replyGuide, /一段锐评吐槽.*本群名册/u);
  const msg = { ...statsResult, toolName: tool, toolCallId: 'damage', content: block.text };
  const call = { role: 'assistant', content: [{ type: 'toolCall', name: tool, id: 'damage', arguments: { selector: yesterday } }] };
  const messages = [user(body), call, msg];
  const intro = 'SG_LabmemNo007，刚才还好意思笑 004！';
  const ctx = { ...groupCtx, channel: 'whatsapp', senderId: memberId };
  for (const [i, [current, card, who]] of [
    [messages, raw.displayText, memberId],
    [[...messages, user('别的事')], raw.displayText, memberId],
    [messages, raw.displayText, 'other'],
    [messages, raw.displayText.replace('SG_LabmemNo004', 'X'), memberId],
    [[user(body), call, { ...msg, isError: true }], raw.displayText, memberId],
    [[user(body), call, { ...msg, toolCallId: 'unrelated' }], raw.displayText, memberId],
    [[...messages, msg], raw.displayText, memberId],
  ].entries()) {
    const runId = 'address-damage-' + i;
    const { hint } = nativeReport(runId, body, { senderJid: memberId }, {}, memberId);
    assert.match(hint.appendSystemContext, /锐评吐槽.*本群名册/u);
    const text = wire(intro + '\n\n' + card + '\n\n007 你看呢？[react:🙃]');
    const { before_agent_finalize: finalize, reply_payload_sending: send } = guardHooks();
    assert.equal(finalize!({ runId, messages: current, lastAssistantMessage: text }, { ...ctx, senderId: who }), undefined);
    const evt = { payload: { text }, runId, sessionKey: group };
    if (i === 0) {
      assert.equal(send!(evt, { channelId: 'whatsapp', conversationId: 'other@g.us' }).cancel, true);
      const output = send!(evt, { channelId: 'whatsapp' });
      assert.equal(output.payload.text, wire('小雨，刚才还好意思笑 阿蓝！\n\n' + card + '\n\n小雨 你看呢？[react:🙃]'));
      assert.equal(send!(evt, { channelId: 'whatsapp' }).cancel, true);
    } else {
      assert.equal(send!(evt, { channelId: 'whatsapp' }), undefined);
    }
  }
});
