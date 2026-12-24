import assert from 'node:assert/strict';
import test from 'node:test';
import { classifyTurnIntent, resolveSystemOneUrl } from '../../src/intent/jev-client.js';
import { buildJevRequest } from '../../src/intent/questions.js';
import {
  ART_INTENT_KINDS,
  parseCalibratedChoice,
  parseCalibratedNoul,
  parseJevResponse,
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

  // Jev 1.16 noul has no confidence field.
  assert.deepEqual(parseCalibratedNoul({ type: 'noul', noul: 0.82 }), { probability: 0.82 });
  assert.equal(parseCalibratedNoul({ type: 'noul', noul: -0.1 }), undefined);
  assert.equal(parseCalibratedNoul({ type: 'noul', noul: '0.8' }), undefined);
  assert.equal(parseCalibratedNoul({ type: 'choice', noul: 0.8 }), undefined);
});

test('parseJevResponse validates group vs DM required answers strictly', () => {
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
    assert.equal(parsedDm.addressedElsewhere, undefined);
  }

  const missingGroupSilence = parseJevResponse(
    { answers: dmAnswers },
    { requireAddressedElsewhere: true, fallbackModel: 'amadeus-intent', ms: 18 },
  );
  assert.deepEqual(missingGroupSilence, { kind: 'unavailable', reason: 'invalid_payload', ms: 18 });
});

test('buildJevRequest bounds message text and includes addressed_elsewhere only for groups', () => {
  const groupReq = buildJevRequest('amadeus-intent', {
    ...GROUP_INPUT,
    text: 'a'.repeat(750) + '\u0000tail',
    mentionedActor: 'okabe',
    recentOrders: ['sticker', 'image', 'animation', 'sticker'],
  });
  assert.equal(groupReq.model, 'amadeus-intent');
  assert.equal(groupReq.state.message.length, 600);
  assert.equal(groupReq.state.mentioned_actor, 'okabe');
  assert.deepEqual(groupReq.state.recent_orders, ['sticker', 'image', 'animation']);
  assert.ok(groupReq.questions.addressed_elsewhere);
  assert.equal(groupReq.questions.art_intent.type, 'choice');
  assert.equal(groupReq.questions.explicit_self_artist.type, 'noul');
  assert.equal(groupReq.questions.edit_specific_missing_media.type, 'noul');
  assert.equal(groupReq.questions.reply_modality.type, 'choice');

  const dmReq = buildJevRequest('amadeus-intent', DM_INPUT);
  assert.equal(dmReq.questions.addressed_elsewhere, undefined);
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
    timeoutMs: 1800,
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
    assert.equal(ok.ms, 25);
  }

  const missingAuth = await classifyTurnIntent({
    config: {},
    input: GROUP_INPUT,
    model: 'amadeus-intent',
    timeoutMs: 1800,
    apiKey: '',
  });
  assert.deepEqual(missingAuth, { kind: 'unavailable', reason: 'missing_auth', ms: 0 });

  const httpFail = await classifyTurnIntent({
    config: {},
    input: GROUP_INPUT,
    model: 'amadeus-intent',
    timeoutMs: 1800,
    apiKey: 'k',
    fetchImpl: async () => new Response('boom', { status: 503 }),
  });
  assert.equal(httpFail.kind, 'unavailable');
  if (httpFail.kind === 'unavailable') assert.equal(httpFail.reason, 'http_error');

  const timeoutFail = await classifyTurnIntent({
    config: {},
    input: GROUP_INPUT,
    model: 'amadeus-intent',
    timeoutMs: 1800,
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
    timeoutMs: 1800,
    apiKey: 'k',
    fetchImpl: async () => new Response('{not-json', { status: 200 }),
  });
  assert.equal(invalidJson.kind, 'unavailable');
  if (invalidJson.kind === 'unavailable') assert.equal(invalidJson.reason, 'invalid_payload');
});
