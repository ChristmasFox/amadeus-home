import assert from 'node:assert/strict';
import test from 'node:test';
import { resolveTurnRoute, type RouteFacts } from '../../src/intent/router.js';
import type { ArtIntentKind, ReplyModalityKind, TurnIntent } from '../../src/intent/schema.js';

function classified(options: {
  art?: ArtIntentKind;
  artP?: number;
  artConf?: number;
  selfArtist?: number;
  missingMedia?: number;
  modality?: ReplyModalityKind;
  modalityP?: number;
  modalityConf?: number;
  silenceP?: number;
} = {}): Extract<TurnIntent, { kind: 'classified' }> {
  const artValue = options.art ?? 'none';
  const artP = options.artP ?? 0.92;
  const artConf = options.artConf ?? artP;
  const modalityValue = options.modality ?? 'any';
  const modalityP = options.modalityP ?? 0.5;
  const modalityConf = options.modalityConf ?? modalityP;
  return {
    kind: 'classified',
    model: 'jev-1.16.0',
    ms: 120,
    art: {
      value: artValue,
      probability: artP,
      confidence: artConf,
      probabilities: {
        none: artValue === 'none' ? artP : 0.01,
        create_sticker_static: artValue === 'create_sticker_static' ? artP : 0.01,
        create_sticker_animated: artValue === 'create_sticker_animated' ? artP : 0.01,
        create_image: artValue === 'create_image' ? artP : 0.01,
        create_animation: artValue === 'create_animation' ? artP : 0.01,
      },
    },
    explicitSelfArtist: { probability: options.selfArtist ?? 0.05 },
    editSpecificMissingMedia: { probability: options.missingMedia ?? 0.05 },
    modality: {
      value: modalityValue,
      probability: modalityP,
      confidence: modalityConf,
      probabilities: {
        voice: modalityValue === 'voice' ? modalityP : 0.1,
        text: modalityValue === 'text' ? modalityP : 0.1,
        any: modalityValue === 'any' ? modalityP : 0.1,
      },
    },
    ...(options.silenceP !== undefined ? { addressedElsewhere: { probability: options.silenceP } } : {}),
  };
}

const GROUP_FACTS: RouteFacts = {
  surface: 'whatsapp_group',
  accountId: 'secondary',
  hasInboundMedia: false,
  hasQuote: false,
  inboundVoice: false,
  duelActive: false,
  groupRoundsEnabled: true,
};

const DM_FACTS: RouteFacts = {
  surface: 'whatsapp_dm',
  accountId: 'secondary',
  hasInboundMedia: false,
  hasQuote: false,
  inboundVoice: false,
  duelActive: false,
  groupRoundsEnabled: false,
};

test('group sticker creation always routes to direct_art_group even if explicit_self_artist is high', () => {
  const staticRoute = resolveTurnRoute(
    GROUP_FACTS,
    classified({ art: 'create_sticker_static', selfArtist: 0.95 }),
  );
  assert.deepEqual(staticRoute, {
    kind: 'direct_art_group',
    ownerAccount: 'secondary',
    task: 'sticker',
    stickerKind: 'static',
    verbatimFallbackAllowed: true,
  });

  const animatedForMayuri = resolveTurnRoute(
    { ...GROUP_FACTS, accountId: 'mayuri', mentionedAccount: 'mayuri', hasInboundMedia: true },
    classified({ art: 'create_sticker_animated', selfArtist: 0.95 }),
  );
  assert.deepEqual(animatedForMayuri, {
    kind: 'direct_art_group',
    ownerAccount: 'mayuri',
    task: 'sticker',
    stickerKind: 'animated',
    verbatimFallbackAllowed: false,
  });
});

test('group image/animation routes to direct_art_group unless explicit_self_artist targets the mentioned account', () => {
  const delegated = resolveTurnRoute(
    { ...GROUP_FACTS, mentionedAccount: 'okabe', accountId: 'okabe' },
    classified({ art: 'create_image', selfArtist: 0.2 }),
  );
  assert.deepEqual(delegated, {
    kind: 'direct_art_group',
    ownerAccount: 'okabe',
    task: 'image',
    verbatimFallbackAllowed: true,
  });

  const selfArtistOkabe = resolveTurnRoute(
    { ...GROUP_FACTS, mentionedAccount: 'okabe', accountId: 'okabe' },
    classified({ art: 'create_image', selfArtist: 0.85 }),
  );
  assert.equal(selfArtistOkabe.kind, 'workshop_model_turn');
  if (selfArtistOkabe.kind === 'workshop_model_turn') {
    assert.equal(selfArtistOkabe.task, 'image');
    assert.match(selfArtistOkabe.promptHint, /image_generate/);
  }

  const peerOnSelfArtist = resolveTurnRoute(
    { ...GROUP_FACTS, mentionedAccount: 'okabe', accountId: 'secondary' },
    classified({ art: 'create_image', selfArtist: 0.85 }),
  );
  assert.equal(peerOnSelfArtist.kind, 'chat');
});

test('DM art creation always routes to workshop_model_turn with clean prompt hints', () => {
  for (const [art, expectedTask, expectedKind] of [
    ['create_sticker_static', 'sticker', 'static'],
    ['create_sticker_animated', 'sticker', 'animated'],
    ['create_image', 'image', undefined],
    ['create_animation', 'animation', undefined],
  ] as const) {
    const route = resolveTurnRoute(DM_FACTS, classified({ art }));
    assert.equal(route.kind, 'workshop_model_turn');
    if (route.kind === 'workshop_model_turn') {
      assert.equal(route.task, expectedTask);
      assert.equal(route.stickerKind, expectedKind);
      assert.doesNotMatch(route.promptHint, /公众人物|受版权保护的角色|特定影视场面|露骨内容/u);
    }
  }
});

test('missing-media gate, duel gate, low confidence, and unavailable intents fail open to chat', () => {
  assert.equal(
    resolveTurnRoute(GROUP_FACTS, classified({ art: 'create_image', missingMedia: 0.72 })).kind,
    'chat',
  );
  assert.equal(
    resolveTurnRoute({ ...GROUP_FACTS, duelActive: true }, classified({ art: 'create_sticker_static' })).kind,
    'chat',
  );
  assert.equal(
    resolveTurnRoute({ ...GROUP_FACTS, groupRoundsEnabled: false }, classified({ art: 'create_image' })).kind,
    'chat',
  );
  assert.equal(
    resolveTurnRoute(GROUP_FACTS, classified({ art: 'create_image', artP: 0.84 })).kind,
    'chat',
  );
  assert.equal(
    resolveTurnRoute(GROUP_FACTS, classified({ art: 'create_image', artP: 0.90, artConf: 0.79 })).kind,
    'chat',
  );
  assert.deepEqual(
    resolveTurnRoute(GROUP_FACTS, { kind: 'unavailable', reason: 'timeout', ms: 1800 }),
    { kind: 'chat' },
  );
  assert.deepEqual(
    resolveTurnRoute(GROUP_FACTS, { kind: 'skipped', reason: 'off' }),
    { kind: 'chat' },
  );
});

test('chat route emits calibrated modalityHint and group silence suggestion with guardrails', () => {
  assert.deepEqual(
    resolveTurnRoute(GROUP_FACTS, classified({ modality: 'voice', modalityP: 0.86, silenceP: 0.1 })),
    { kind: 'chat', modalityHint: 'voice' },
  );
  assert.deepEqual(
    resolveTurnRoute(DM_FACTS, classified({ modality: 'text', modalityP: 0.90 })),
    { kind: 'chat', modalityHint: 'text' },
  );
  assert.deepEqual(
    resolveTurnRoute({ ...GROUP_FACTS, inboundVoice: true }, classified({ modality: 'text', modalityP: 0.95 })),
    { kind: 'chat' },
  );
  assert.deepEqual(
    resolveTurnRoute(GROUP_FACTS, classified({ silenceP: 0.91 })),
    { kind: 'chat', suggestSilence: true },
  );
  assert.deepEqual(
    resolveTurnRoute({ ...GROUP_FACTS, mentionedAccount: 'secondary' }, classified({ silenceP: 0.95 })),
    { kind: 'chat' },
  );
  assert.deepEqual(
    resolveTurnRoute({ ...GROUP_FACTS, hasQuote: true }, classified({ silenceP: 0.95 })),
    { kind: 'chat' },
  );
  assert.deepEqual(
    resolveTurnRoute({ ...GROUP_FACTS, accountId: 'okabe' }, classified({ silenceP: 0.95 })),
    { kind: 'chat' },
  );
  assert.deepEqual(
    resolveTurnRoute(
      { ...GROUP_FACTS, mentionedOther: true },
      classified({ art: 'create_sticker_animated', silenceP: 0.92 }),
    ),
    { kind: 'chat', suggestSilence: true },
  );
});
