import assert from 'node:assert/strict';
import test from 'node:test';
import { classifyTurnIntent, resolveSystemOneUrl } from '../../src/intent/jev-client.js';
import {
  buildJevRequest,
  MAX_CONTEXT_BUDGET_CHARS,
  MAX_QUOTED_MESSAGE_CHARS,
  MAX_RECENT_MESSAGE_CHARS,
  MAX_RECENT_MESSAGES,
  MAX_STATE_MESSAGE_CHARS,
  normalizeIntentContext,
  toMayuriReferenceContext,
} from '../../src/intent/questions.js';
import {
  ART_INTENT_KINDS,
  parseCalibratedChoice,
  parseCalibratedNoul,
  parseJevResponse,
  REQUEST_RELATION_KINDS,
  type IntentInput,
} from '../../src/intent/schema.js';

const GROUP_INPUT: IntentInput = {
  surface: 'whatsapp_group',
  actor: 'main',
  text: '给大黄做一张会动的贴纸',
  hasImage: false,
  hasSticker: false,
  hasQuote: false,
  isGroup: true,
};

const DM_INPUT: IntentInput = {
  surface: 'whatsapp_dm',
  actor: 'main',
  text: '帮我画一只晒太阳的橘猫',
  hasImage: false,
  hasSticker: false,
  hasQuote: false,
  isGroup: false,
};

function groupResponse(overrides: Record<string, unknown> = {}) {
  return {
    model: 'jev-1.16.0',
    answers: {
      art_intent: {
        type: 'choice',
        choice: 'create_sticker_animated',
        confidence: 0.93,
        probabilities: {
          none: 0.01,
          create_sticker_static: 0.03,
          create_sticker_animated: 0.93,
          create_image: 0.02,
          create_animation: 0.01,
        },
      },
      request_relation: {
        type: 'choice',
        choice: 'new',
        confidence: 0.91,
        probabilities: {
          new: 0.91,
          continue: 0.04,
          revise: 0.01,
          status_query: 0.01,
          cancel: 0.01,
          uncertain: 0.02,
        },
      },
      explicit_self_artist: { type: 'noul', noul: 0.06 },
      edit_specific_missing_media: { type: 'noul', noul: 0.04 },
      reply_modality: {
        type: 'choice',
        choice: 'voice',
        probabilities: { voice: 0.72, text: 0.14, any: 0.14 },
      },
      addressed_elsewhere: { type: 'noul', noul: 0.02 },
      ...overrides,
    },
  };
}

test('parseCalibratedChoice and parseCalibratedNoul match Jev 1.16 wire payloads and reject malformed data', () => {
  const withConf = parseCalibratedChoice(
    {
      type: 'choice',
      choice: 'create_image',
      confidence: 0.88,
      probabilities: { create_image: 0.91, none: 0.09 },
    },
    ART_INTENT_KINDS,
  );
  assert.ok(withConf);
  assert.equal(withConf.value, 'create_image');
  assert.equal(withConf.probability, 0.91);
  assert.equal(withConf.confidence, 0.88);
  assert.equal(withConf.probabilities.create_animation, 0);

  const relationChoice = parseCalibratedChoice(
    {
      type: 'choice',
      choice: 'status_query',
      probabilities: { status_query: 0.89 },
    },
    REQUEST_RELATION_KINDS,
  );
  assert.ok(relationChoice);
  assert.equal(relationChoice.value, 'status_query');
  assert.equal(relationChoice.confidence, 0.89);

  const withoutConf = parseCalibratedChoice(
    {
      type: 'choice',
      choice: 'none',
      probabilities: { none: 0.86 },
    },
    ART_INTENT_KINDS,
  );
  assert.ok(withoutConf);
  assert.equal(withoutConf.probability, 0.86);
  assert.equal(withoutConf.confidence, 0.86);

  assert.equal(parseCalibratedChoice({ type: 'choice', choice: 'unknown', probabilities: { unknown: 0.9 } }, ART_INTENT_KINDS), undefined);
  assert.equal(parseCalibratedChoice({ type: 'choice', choice: 'none', probabilities: { none: 1.5 } }, ART_INTENT_KINDS), undefined);
  assert.equal(parseCalibratedChoice({ type: 'noul', noul: 0.9 }, ART_INTENT_KINDS), undefined);

  assert.deepEqual(parseCalibratedNoul({ type: 'noul', noul: 0.82 }), { probability: 0.82 });
  assert.equal(parseCalibratedNoul({ type: 'noul', noul: -0.1 }), undefined);
  assert.equal(parseCalibratedNoul({ type: 'noul', noul: '0.8' }), undefined);
  assert.equal(parseCalibratedNoul({ type: 'choice', noul: 0.8 }), undefined);
});

test('parseJevResponse validates request_relation and group vs DM required answers strictly', () => {
  const parsedGroup = parseJevResponse(groupResponse(), {
    requireAddressedElsewhere: true,
    fallbackModel: 'amadeus-intent',
    ms: 42,
  });
  assert.equal(parsedGroup.kind, 'classified');
  if (parsedGroup.kind === 'classified') {
    assert.equal(parsedGroup.model, 'jev-1.16.0');
    assert.equal(parsedGroup.art.value, 'create_sticker_animated');
    assert.equal(parsedGroup.art.confidence, 0.93);
    assert.equal(parsedGroup.requestRelation.value, 'new');
    assert.equal(parsedGroup.requestRelation.confidence, 0.91);
    assert.equal(parsedGroup.modality.confidence, 0.72);
    assert.equal(parsedGroup.addressedElsewhere?.probability, 0.02);
  }

  const dmAnswers = groupResponse().answers;
  delete (dmAnswers as Record<string, unknown>).addressed_elsewhere;
  const parsedDm = parseJevResponse(
    { answers: dmAnswers },
    { requireAddressedElsewhere: false, fallbackModel: 'amadeus-intent', ms: 18 },
  );
  assert.equal(parsedDm.kind, 'classified');
  if (parsedDm.kind === 'classified') {
    assert.equal(parsedDm.model, 'amadeus-intent');
    assert.equal(parsedDm.requestRelation.value, 'new');
    assert.equal(parsedDm.addressedElsewhere, undefined);
  }

  const missingGroupSilence = parseJevResponse(
    { answers: dmAnswers },
    { requireAddressedElsewhere: true, fallbackModel: 'amadeus-intent', ms: 18 },
  );
  assert.deepEqual(missingGroupSilence, { kind: 'unavailable', reason: 'invalid_payload', ms: 18 });

  const missingRelationAnswers = groupResponse().answers;
  delete (missingRelationAnswers as Record<string, unknown>).request_relation;
  assert.deepEqual(
    parseJevResponse(
      { answers: missingRelationAnswers },
      { requireAddressedElsewhere: true, fallbackModel: 'amadeus-intent', ms: 15 },
    ),
    { kind: 'unavailable', reason: 'invalid_payload', ms: 15 },
  );

  assert.deepEqual(
    parseJevResponse(
      groupResponse({ request_relation: { type: 'choice', choice: 'bogus', probabilities: { bogus: 0.9 } } }),
      { requireAddressedElsewhere: true, fallbackModel: 'amadeus-intent', ms: 15 },
    ),
    { kind: 'unavailable', reason: 'invalid_payload', ms: 15 },
  );
});

test('normalizeIntentContext enforces chronological order, quote priority, dedup, and 600-char hard budget', () => {
  const quoteText = 'Q'.repeat(220);
  const res = normalizeIntentContext({
    currentMessageId: 'cur-1',
    quotedMessage: {
      id: 'q-1',
      speakerKind: 'mayuri',
      text: `  ${quoteText}\u0000 `,
      timestampMs: 200,
    },
    recentMessages: [
      { id: 'm-3', speakerKind: 'human', text: '第三条', timestampMs: 300 },
      { id: 'm-1', speakerKind: 'okabe', text: '第一条旧版', timestampMs: 100 },
      { id: 'm-1', speakerKind: 'okabe', text: '第一条新版', timestampMs: 150 },
      { id: 'q-1', speakerKind: 'mayuri', text: '重复的引用ID', timestampMs: 200 },
      { speakerKind: 'mayuri', text: quoteText, timestampMs: 205 },
      { id: 'cur-1', speakerKind: 'human', text: '当前消息应被排除', timestampMs: 400 },
      { id: 'm-empty', speakerKind: 'human', text: '  \u0007  ', timestampMs: 250 },
      { id: 'm-2', speakerKind: 'external_ai', speakerLabel: '古德曼', text: '第二条', timestampMs: 220 },
    ],
  });

  assert.equal(res.quoted_message?.speaker_kind, 'mayuri');
  assert.equal(res.quoted_message?.text.length, MAX_QUOTED_MESSAGE_CHARS);
  assert.deepEqual(res.recent_messages, [
    { speaker_kind: 'okabe', text: '第一条新版' },
    { speaker_kind: 'external_ai', speaker_label: '古德曼', text: '第二条' },
    { speaker_kind: 'human', text: '第三条' },
  ]);

  const overBudget = normalizeIntentContext({
    quotedMessage: { id: 'q-big', speakerKind: 'main', text: '引'.repeat(200) },
    recentMessages: Array.from({ length: 8 }, (_, index) => ({
      id: `msg-${index + 1}`,
      speakerKind: 'human' as const,
      text: `${index + 1}` + '文'.repeat(150),
      timestampMs: (index + 1) * 100,
    })),
  });
  assert.equal(overBudget.quoted_message?.text.length, MAX_QUOTED_MESSAGE_CHARS);
  assert.equal(overBudget.recent_messages?.length, 3);
  assert.deepEqual(
    overBudget.recent_messages?.map((item) => item.text[0]),
    ['6', '7', '8'],
  );
  for (const item of overBudget.recent_messages ?? []) {
    assert.ok(item.text.length <= MAX_RECENT_MESSAGE_CHARS);
  }
  const totalChars =
    (overBudget.quoted_message?.text.length ?? 0) +
    (overBudget.recent_messages ?? []).reduce((sum, item) => sum + item.text.length, 0);
  assert.ok(totalChars <= MAX_CONTEXT_BUDGET_CHARS);

  const maxFive = normalizeIntentContext({
    recentMessages: Array.from({ length: 8 }, (_, index) => ({
      id: `short-${index + 1}`,
      speakerKind: 'human' as const,
      text: `短${index + 1}`,
      timestampMs: (index + 1) * 10,
    })),
  });
  assert.equal(maxFive.recent_messages?.length, MAX_RECENT_MESSAGES);
  assert.deepEqual(
    maxFive.recent_messages?.map((item) => item.text),
    ['短4', '短5', '短6', '短7', '短8'],
  );
});

test('toMayuriReferenceContext outputs chronological quote-marked items with clean speaker labels and no JIDs', () => {
  const ctx = toMayuriReferenceContext({
    currentMessageId: 'cur-msg',
    quotedMessage: { id: 'm2', speakerKind: 'mayuri', text: '这是刚才画的蓝伞' },
    recentMessages: [
      { id: 'm1', speakerKind: 'human', speakerLabel: '13800138000@s.whatsapp.net', text: '想看蓝伞', timestampMs: 100 },
      { id: 'm2', speakerKind: 'mayuri', text: '这是刚才画的蓝伞', timestampMs: 200 },
      { id: 'm3', speakerKind: 'main', text: '细节挺不错的', timestampMs: 300 },
      { id: 'm4', speakerKind: 'okabe', text: '哼哼，命运石之门的选择', timestampMs: 400 },
      { id: 'm5', speakerKind: 'external_ai', speakerLabel: '古德曼', text: '有意思', timestampMs: 500 },
      { id: 'cur-msg', speakerKind: 'human', text: '当前请求', timestampMs: 600 },
    ],
  });
  assert.deepEqual(ctx, [
    { speaker: '群友', text: '想看蓝伞' },
    { speaker: '真由理', text: '这是刚才画的蓝伞', quoted: true },
    { speaker: '红莉栖', text: '细节挺不错的' },
    { speaker: '冈伦', text: '哼哼，命运石之门的选择' },
    { speaker: '古德曼', text: '有意思' },
  ]);

  const sanitizedExternal = toMayuriReferenceContext({
    recentMessages: [{ speakerKind: 'external_ai', speakerLabel: '+15550100004', text: 'hello' }],
  });
  assert.deepEqual(sanitizedExternal, [{ speaker: '外部AI', text: 'hello' }]);
});

test('buildJevRequest bounds message text, emits structured recent_orders/context/mentions, and isolates background', () => {
  const groupReq = buildJevRequest('amadeus-intent', {
    ...GROUP_INPUT,
    currentMessageId: 'cur-1',
    text: 'a'.repeat(750) + '\u0000tail',
    mentionedActor: 'okabe',
    mentionedOther: false,
    mentionedTargets: [
      { kind: 'okabe', actor: 'okabe' },
      { kind: 'external_ai', label: '古德曼' },
      { kind: 'human', label: '+8613800138000' },
    ],
    quotedMessage: { id: 'q1', speakerKind: 'mayuri', text: '刚刚发出去的贴纸' },
    recentMessages: [
      { id: 'r1', speakerKind: 'human', text: '先画一张大黄', timestampMs: 10 },
      { id: 'r2', speakerKind: 'main', text: '交给真由理了', timestampMs: 20 },
    ],
    recentOrders: [
      { medium: 'sticker', status: 'working' },
      { medium: 'image', status: 'sent' },
      { medium: 'animation', status: 'clarify' },
      { medium: 'sticker', status: 'failed' },
    ],
  });
  assert.equal(groupReq.model, 'amadeus-intent');
  assert.equal(groupReq.state.message.length, MAX_STATE_MESSAGE_CHARS);
  assert.equal(groupReq.state.mentioned_actor, 'okabe');
  assert.equal(groupReq.state.mentioned_other, false);
  assert.deepEqual(groupReq.state.mentioned_targets, [
    { kind: 'okabe', actor: 'okabe' },
    { kind: 'external_ai', label: '古德曼' },
    { kind: 'human' },
  ]);
  assert.deepEqual(groupReq.state.quoted_message, { speaker_kind: 'mayuri', text: '刚刚发出去的贴纸' });
  assert.deepEqual(groupReq.state.recent_messages, [
    { speaker_kind: 'human', text: '先画一张大黄' },
    { speaker_kind: 'main', text: '交给真由理了' },
  ]);
  assert.deepEqual(groupReq.state.recent_orders, [
    { medium: 'sticker', status: 'working' },
    { medium: 'image', status: 'sent' },
    { medium: 'animation', status: 'clarify' },
  ]);
  assert.ok(groupReq.questions.addressed_elsewhere);
  assert.equal(groupReq.questions.art_intent.type, 'choice');
  assert.equal(groupReq.questions.request_relation.type, 'choice');
  assert.equal(groupReq.questions.explicit_self_artist.type, 'noul');
  assert.equal(groupReq.questions.edit_specific_missing_media.type, 'noul');
  assert.equal(groupReq.questions.reply_modality.type, 'choice');
  const preference = groupReq.questions.reply_modality;
  assert.match(preference.instructions, /只识别当前说话人.*不要根据话题、篇幅、输入形式/);
  assert.match(preference.criteria.any, /未表达偏好.*转述/);
  assert.doesNotMatch(preference.criteria.text, /排障|代码|数据查询/);
  assert.match(groupReq.questions.art_intent.instructions, /quoted_message.*recent_messages.*recent_orders.*background/u);
  assert.match(groupReq.questions.art_intent.instructions, /mentioned_targets.*mentioned_other/u);
  assert.match(groupReq.questions.request_relation.instructions, /quoted_message.*recent_messages.*recent_orders.*background/u);
  assert.match(groupReq.questions.addressed_elsewhere.instructions, /mentioned_targets.*mentioned_other/u);

  const dmReq = buildJevRequest('amadeus-intent', DM_INPUT);
  assert.equal(dmReq.questions.addressed_elsewhere, undefined);
  assert.equal(dmReq.questions.request_relation.type, 'choice');
});

test('resolveSystemOneUrl normalizes 9router base URLs', () => {
  assert.equal(resolveSystemOneUrl({}), 'http://9router:20128/v1/systemone');
  assert.equal(
    resolveSystemOneUrl({ models: { providers: { nine_router: { baseUrl: 'http://9router:20128/v1/' } } } }),
    'http://9router:20128/v1/systemone',
  );
  assert.equal(
    resolveSystemOneUrl({ models: { providers: { nine_router: { baseUrl: 'http://127.0.0.1:20128' } } } }),
    'http://127.0.0.1:20128/v1/systemone',
  );
  assert.equal(
    resolveSystemOneUrl({ models: { providers: { nine_router: { baseUrl: 'http://proxy:8080/api/v1' } } } }),
    'http://proxy:8080/api/v1/systemone',
  );
});

test('classifyTurnIntent calls /v1/systemone and fails open on auth, HTTP, timeout, and payload errors', async () => {
  let capturedUrl = '';
  let capturedAuth = '';
  let capturedBody: Record<string, unknown> | undefined;
  let tick = 1000;
  const now = () => (tick += 25);

  const ok = await classifyTurnIntent({
    config: { models: { providers: { nine_router: { baseUrl: 'http://9router:20128/v1' } } } },
    input: GROUP_INPUT,
    model: 'amadeus-intent',
    timeoutMs: 4000,
    apiKey: 'test-token',
    now,
    fetchImpl: async (url, init) => {
      capturedUrl = String(url);
      capturedAuth = String((init?.headers as Record<string, string>)?.authorization ?? '');
      capturedBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return new Response(JSON.stringify(groupResponse()), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    },
  });
  assert.equal(capturedUrl, 'http://9router:20128/v1/systemone');
  assert.equal(capturedAuth, 'Bearer test-token');
  assert.equal(capturedBody?.model, 'amadeus-intent');
  assert.equal(ok.kind, 'classified');
  if (ok.kind === 'classified') {
    assert.equal(ok.art.value, 'create_sticker_animated');
    assert.equal(ok.requestRelation.value, 'new');
    assert.equal(ok.ms, 25);
  }

  const missingAuth = await classifyTurnIntent({
    config: {},
    input: GROUP_INPUT,
    model: 'amadeus-intent',
    timeoutMs: 4000,
    apiKey: '',
  });
  assert.deepEqual(missingAuth, { kind: 'unavailable', reason: 'missing_auth', ms: 0 });

  const httpFail = await classifyTurnIntent({
    config: {},
    input: GROUP_INPUT,
    model: 'amadeus-intent',
    timeoutMs: 4000,
    apiKey: 'k',
    fetchImpl: async () => new Response('boom', { status: 503 }),
  });
  assert.equal(httpFail.kind, 'unavailable');
  if (httpFail.kind === 'unavailable') assert.equal(httpFail.reason, 'http_error');

  const timeoutFail = await classifyTurnIntent({
    config: {},
    input: GROUP_INPUT,
    model: 'amadeus-intent',
    timeoutMs: 4000,
    apiKey: 'k',
    fetchImpl: async () => {
      const error = new Error('timed out');
      error.name = 'TimeoutError';
      throw error;
    },
  });
  assert.equal(timeoutFail.kind, 'unavailable');
  if (timeoutFail.kind === 'unavailable') assert.equal(timeoutFail.reason, 'timeout');

  const invalidJson = await classifyTurnIntent({
    config: {},
    input: GROUP_INPUT,
    model: 'amadeus-intent',
    timeoutMs: 4000,
    apiKey: 'k',
    fetchImpl: async () => new Response('{not-json', { status: 200 }),
  });
  assert.equal(invalidJson.kind, 'unavailable');
  if (invalidJson.kind === 'unavailable') assert.equal(invalidJson.reason, 'invalid_payload');
});

test('Jev V2 buildJevRequest and parseJevResponse handle group_responder and tool_domain', () => {
  const groupReq = buildJevRequest('amadeus-intent', GROUP_INPUT);
  assert.ok(groupReq.questions.group_responder);
  assert.ok(groupReq.questions.tool_domain);

  const dmReq = buildJevRequest('amadeus-intent', DM_INPUT);
  assert.equal(dmReq.questions.group_responder, undefined);
  assert.ok(dmReq.questions.tool_domain);

  const parsed = parseJevResponse(
    groupResponse({
      group_responder: {
        type: 'choice',
        choice: 'mayuri',
        confidence: 0.91,
        probabilities: { any: 0.04, kurisu: 0.02, okabe: 0.02, mayuri: 0.91, none: 0.01 },
      },
      tool_domain: {
        type: 'choice',
        choice: 'pubg',
        confidence: 0.94,
        probabilities: { pubg: 0.94, none: 0.06 },
      },
    }),
    { requireAddressedElsewhere: true, fallbackModel: 'amadeus-intent', ms: 42 },
  );
  assert.equal(parsed.kind, 'classified');
  if (parsed.kind === 'classified') {
    assert.equal(parsed.groupResponder?.value, 'mayuri');
    assert.equal(parsed.groupResponder?.probability, 0.91);
    assert.equal(parsed.toolDomain?.value, 'pubg');
    assert.equal(parsed.toolDomain?.probability, 0.94);
  }

  const badResponder = parseJevResponse(
    groupResponse({ group_responder: { type: 'choice', choice: 'unknown_role', probabilities: { unknown_role: 1 } } }),
    { requireAddressedElsewhere: true, fallbackModel: 'amadeus-intent', ms: 10 },
  );
  assert.equal(badResponder.kind, 'unavailable');

  const badToolDomain = parseJevResponse(
    groupResponse({ tool_domain: { type: 'choice', choice: 'invalid_domain', probabilities: { invalid_domain: 1 } } }),
    { requireAddressedElsewhere: true, fallbackModel: 'amadeus-intent', ms: 10 },
  );
  assert.equal(badToolDomain.kind, 'unavailable');
});
