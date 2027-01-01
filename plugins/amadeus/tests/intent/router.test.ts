import assert from 'node:assert/strict';
import test from 'node:test';
import { resolveTurnRoute, type RouteFacts } from '../../src/intent/router.js';
import type {
  ArtIntentKind,
  GroupResponderKind,
  ReplyModalityKind,
  RequestRelationKind,
  ToolDomainKind,
  TurnIntent,
} from '../../src/intent/schema.js';

function classified(options: {
  art?: ArtIntentKind;
  artP?: number;
  artConf?: number;
  relation?: RequestRelationKind;
  relationP?: number;
  relationConf?: number;
  selfArtist?: number;
  missingMedia?: number;
  modality?: ReplyModalityKind;
  modalityP?: number;
  modalityConf?: number;
  silenceP?: number;
  responder?: GroupResponderKind;
  responderP?: number;
  responderConf?: number;
  toolDomain?: ToolDomainKind;
  toolDomainP?: number;
  toolDomainConf?: number;
} = {}): Extract<TurnIntent, { kind: 'classified' }> {
  const artValue = options.art ?? 'none';
  const artP = options.artP ?? 0.92;
  const artConf = options.artConf ?? artP;
  const relationValue = options.relation ?? (artValue === 'none' ? 'uncertain' : 'new');
  const relationP = options.relationP ?? 0.90;
  const relationConf = options.relationConf ?? relationP;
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
    requestRelation: {
      value: relationValue,
      probability: relationP,
      confidence: relationConf,
      probabilities: {
        new: relationValue === 'new' ? relationP : 0.01,
        continue: relationValue === 'continue' ? relationP : 0.01,
        revise: relationValue === 'revise' ? relationP : 0.01,
        status_query: relationValue === 'status_query' ? relationP : 0.01,
        cancel: relationValue === 'cancel' ? relationP : 0.01,
        uncertain: relationValue === 'uncertain' ? relationP : 0.01,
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
    ...(options.responder !== undefined
      ? {
          groupResponder: {
            value: options.responder,
            probability: options.responderP ?? 0.92,
            confidence: options.responderConf ?? options.responderP ?? 0.92,
            probabilities: {
              any: options.responder === 'any' ? (options.responderP ?? 0.92) : 0.01,
              kurisu: options.responder === 'kurisu' ? (options.responderP ?? 0.92) : 0.01,
              okabe: options.responder === 'okabe' ? (options.responderP ?? 0.92) : 0.01,
              mayuri: options.responder === 'mayuri' ? (options.responderP ?? 0.92) : 0.01,
              none: options.responder === 'none' ? (options.responderP ?? 0.92) : 0.01,
            },
          },
        }
      : {}),
    ...(options.toolDomain !== undefined
      ? {
          toolDomain: {
            value: options.toolDomain,
            probability: options.toolDomainP ?? 0.92,
            confidence: options.toolDomainConf ?? options.toolDomainP ?? 0.92,
            probabilities: {
              none: options.toolDomain === 'none' ? (options.toolDomainP ?? 0.92) : 0.01,
              pubg: options.toolDomain === 'pubg' ? (options.toolDomainP ?? 0.92) : 0.01,
              steam: options.toolDomain === 'steam' ? (options.toolDomainP ?? 0.92) : 0.01,
              market: options.toolDomain === 'market' ? (options.toolDomainP ?? 0.92) : 0.01,
              web_search: options.toolDomain === 'web_search' ? (options.toolDomainP ?? 0.92) : 0.01,
              homelab_ops: options.toolDomain === 'homelab_ops' ? (options.toolDomainP ?? 0.92) : 0.01,
              media_nas: options.toolDomain === 'media_nas' ? (options.toolDomainP ?? 0.92) : 0.01,
              memory: options.toolDomain === 'memory' ? (options.toolDomainP ?? 0.92) : 0.01,
              art: options.toolDomain === 'art' ? (options.toolDomainP ?? 0.92) : 0.01,
            },
          },
        }
      : {}),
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
    classified({ art: 'create_sticker_static', relation: 'new', selfArtist: 0.95 }),
  );
  assert.deepEqual(staticRoute, {
    kind: 'direct_art_group',
    ownerAccount: 'secondary',
    task: 'sticker',
    stickerKind: 'static',
    relation: 'new',
    verbatimFallbackAllowed: true,
  });

  const animatedForMayuri = resolveTurnRoute(
    { ...GROUP_FACTS, accountId: 'mayuri', mentionedAccount: 'mayuri', hasInboundMedia: true },
    classified({ art: 'create_sticker_animated', relation: 'new', selfArtist: 0.95 }),
  );
  assert.deepEqual(animatedForMayuri, {
    kind: 'direct_art_group',
    ownerAccount: 'mayuri',
    task: 'sticker',
    stickerKind: 'animated',
    relation: 'new',
    verbatimFallbackAllowed: false,
  });
});

test('group image/animation routes to direct_art_group unless explicit_self_artist targets the mentioned account', () => {
  const delegated = resolveTurnRoute(
    { ...GROUP_FACTS, mentionedAccount: 'okabe', accountId: 'okabe' },
    classified({ art: 'create_image', relation: 'new', selfArtist: 0.2 }),
  );
  assert.deepEqual(delegated, {
    kind: 'direct_art_group',
    ownerAccount: 'okabe',
    task: 'image',
    relation: 'new',
    verbatimFallbackAllowed: true,
  });

  const selfArtistOkabe = resolveTurnRoute(
    { ...GROUP_FACTS, mentionedAccount: 'okabe', accountId: 'okabe' },
    classified({ art: 'create_image', relation: 'new', selfArtist: 0.85 }),
  );
  assert.equal(selfArtistOkabe.kind, 'workshop_model_turn');
  if (selfArtistOkabe.kind === 'workshop_model_turn') {
    assert.equal(selfArtistOkabe.task, 'image');
    assert.equal(selfArtistOkabe.relation, 'new');
    assert.match(selfArtistOkabe.promptHint, /image_generate/);
  }

  const peerOnSelfArtist = resolveTurnRoute(
    { ...GROUP_FACTS, mentionedAccount: 'okabe', accountId: 'secondary' },
    classified({ art: 'create_image', relation: 'new', selfArtist: 0.85 }),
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
    const route = resolveTurnRoute(DM_FACTS, classified({ art, relation: 'new' }));
    assert.equal(route.kind, 'workshop_model_turn');
    if (route.kind === 'workshop_model_turn') {
      assert.equal(route.task, expectedTask);
      assert.equal(route.stickerKind, expectedKind);
      assert.equal(route.relation, 'new');
      assert.doesNotMatch(route.promptHint, /公众人物|受版权保护的角色|特定影视场面|露骨内容/u);
    }
  }
});

test('request_relation gates status_query, cancel, unanchored revise, and verbatim fallback on continue', () => {
  assert.deepEqual(
    resolveTurnRoute(
      GROUP_FACTS,
      classified({ art: 'create_image', relation: 'status_query', relationP: 0.88, modality: 'voice', modalityP: 0.9 }),
    ),
    { kind: 'chat', modalityHint: 'voice' },
  );
  assert.deepEqual(
    resolveTurnRoute(
      DM_FACTS,
      classified({ art: 'create_sticker_static', relation: 'cancel', relationP: 0.80, modality: 'text', modalityP: 0.85 }),
    ),
    { kind: 'chat', modalityHint: 'text' },
  );
  assert.equal(
    resolveTurnRoute(
      GROUP_FACTS,
      classified({ art: 'create_image', relation: 'status_query', relationP: 0.70 }),
    ).kind,
    'direct_art_group',
  );
  assert.equal(
    resolveTurnRoute(
      GROUP_FACTS,
      classified({ art: 'create_sticker_static', relation: 'revise', relationP: 0.85 }),
    ).kind,
    'chat',
  );
  assert.deepEqual(
    resolveTurnRoute(
      { ...GROUP_FACTS, hasQuote: true },
      classified({ art: 'create_sticker_static', relation: 'revise', relationP: 0.85 }),
    ),
    {
      kind: 'direct_art_group',
      ownerAccount: 'secondary',
      task: 'sticker',
      stickerKind: 'static',
      relation: 'revise',
      verbatimFallbackAllowed: false,
    },
  );
  assert.deepEqual(
    resolveTurnRoute(
      GROUP_FACTS,
      classified({ art: 'create_sticker_animated', relation: 'continue', relationP: 0.90 }),
    ),
    {
      kind: 'direct_art_group',
      ownerAccount: 'secondary',
      task: 'sticker',
      stickerKind: 'animated',
      relation: 'continue',
      verbatimFallbackAllowed: false,
    },
  );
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
    resolveTurnRoute(GROUP_FACTS, { kind: 'unavailable', reason: 'timeout', ms: 4000 }),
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
    { kind: 'chat', modalityHint: 'text' },
  );
  assert.deepEqual(
    resolveTurnRoute(GROUP_FACTS, classified({ modality: 'any', modalityP: 0.99 })),
    { kind: 'chat' },
  );
  assert.deepEqual(
    resolveTurnRoute(GROUP_FACTS, classified({ modality: 'voice', modalityP: 0.51 })),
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
    resolveTurnRoute({ ...GROUP_FACTS, accountId: 'okabe' }, classified({ silenceP: 0.89 })),
    { kind: 'chat' },
  );
  assert.deepEqual(
    resolveTurnRoute(
      { ...GROUP_FACTS, mentionedOther: true },
      classified({ art: 'create_sticker_animated', silenceP: 0.89 }),
    ),
    { kind: 'chat', suggestSilence: true },
  );
});

test('Jev V2 hard silence short-circuits group turns only on group_responder=none or verified V1 mentionedOther', () => {
  assert.deepEqual(
    resolveTurnRoute(GROUP_FACTS, classified({ responder: 'none', responderP: 0.91 })),
    { kind: 'silent', reason: 'group_responder_none' },
  );
  assert.deepEqual(
    resolveTurnRoute({ ...GROUP_FACTS, accountId: 'okabe' }, classified({ responder: 'none', responderP: 0.91 })),
    { kind: 'silent', reason: 'group_responder_none' },
  );
  assert.deepEqual(
    resolveTurnRoute({ ...GROUP_FACTS, mentionedOther: true }, classified({ silenceP: 0.92 })),
    { kind: 'silent', reason: 'addressed_elsewhere' },
  );
  // Shared classification uses main (Kurisu) perspective: high addressed_elsewhere must not
  // hard-silence all Lab members when group_responder is any, medium-confidence Lab member, or absent without mentionedOther.
  assert.deepEqual(
    resolveTurnRoute(GROUP_FACTS, classified({ responder: 'any', responderP: 0.92, silenceP: 0.96 })),
    { kind: 'chat', suggestSilence: true },
  );
  assert.deepEqual(
    resolveTurnRoute({ ...GROUP_FACTS, accountId: 'okabe' }, classified({ responder: 'any', responderP: 0.92, silenceP: 0.96 })),
    { kind: 'chat' },
  );
  assert.deepEqual(
    resolveTurnRoute({ ...GROUP_FACTS, accountId: 'mayuri' }, classified({ responder: 'mayuri', responderP: 0.80, silenceP: 0.96 })),
    { kind: 'chat' },
  );
  assert.deepEqual(
    resolveTurnRoute(GROUP_FACTS, classified({ silenceP: 0.95 })),
    { kind: 'chat', suggestSilence: true },
  );
  assert.deepEqual(
    resolveTurnRoute({ ...GROUP_FACTS, accountId: 'okabe' }, classified({ silenceP: 0.95 })),
    { kind: 'chat' },
  );
  assert.deepEqual(
    resolveTurnRoute({ ...GROUP_FACTS, mentionedAccount: 'secondary' }, classified({ silenceP: 0.96, responder: 'none', responderP: 0.96 })),
    { kind: 'chat' },
  );
  assert.deepEqual(
    resolveTurnRoute({ ...GROUP_FACTS, hasQuote: true }, classified({ silenceP: 0.96, responder: 'none', responderP: 0.96 })),
    { kind: 'chat' },
  );
});

test('Jev V2 group_responder routes high-confidence role addressing and falls back to open chat on any or low confidence', () => {
  assert.deepEqual(
    resolveTurnRoute(GROUP_FACTS, classified({ responder: 'mayuri', responderP: 0.91, responderConf: 0.88 })),
    { kind: 'chat', targetAccount: 'mayuri' },
  );
  // Addressing a Lab member (e.g. Mayuri) from Kurisu's perspective can score high on addressed_elsewhere;
  // explicit group_responder targeting a Lab member must win over hard silence.
  assert.deepEqual(
    resolveTurnRoute(GROUP_FACTS, classified({ responder: 'mayuri', responderP: 0.99, silenceP: 0.95 })),
    { kind: 'chat', targetAccount: 'mayuri' },
  );
  assert.deepEqual(
    resolveTurnRoute(GROUP_FACTS, classified({ responder: 'okabe', responderP: 0.90, responderConf: 0.86 })),
    { kind: 'chat', targetAccount: 'okabe' },
  );
  assert.deepEqual(
    resolveTurnRoute(GROUP_FACTS, classified({ responder: 'kurisu', responderP: 0.90, responderConf: 0.86 })),
    { kind: 'chat', targetAccount: 'secondary' },
  );
  assert.deepEqual(
    resolveTurnRoute(GROUP_FACTS, classified({ responder: 'any', responderP: 0.95 })),
    { kind: 'chat' },
  );
  assert.deepEqual(
    resolveTurnRoute(GROUP_FACTS, classified({ responder: 'mayuri', responderP: 0.80 })),
    { kind: 'chat' },
  );
  assert.deepEqual(
    resolveTurnRoute({ ...GROUP_FACTS, mentionedOther: true }, classified({ responder: 'mayuri', responderP: 0.95 })),
    { kind: 'chat' },
  );
});

test('Jev V2 tool_domain attaches directTools and prompt hints when confident', () => {
  const pubgRoute = resolveTurnRoute(GROUP_FACTS, classified({ toolDomain: 'pubg', toolDomainP: 0.93 }));
  assert.equal(pubgRoute.kind, 'chat');
  assert.equal(pubgRoute.toolDomain, 'pubg');
  assert.ok(pubgRoute.directTools?.includes('pubg_query_stats'));
  assert.ok(pubgRoute.toolPromptHint?.includes('PUBG'));

  const noneRoute = resolveTurnRoute(DM_FACTS, classified({ toolDomain: 'none', toolDomainP: 0.91 }));
  assert.equal(noneRoute.kind, 'chat');
  assert.equal(noneRoute.toolDomain, 'none');
  assert.equal(noneRoute.directTools, undefined);
  assert.ok(noneRoute.toolPromptHint?.includes('普通对话'));

  const lowConf = resolveTurnRoute(DM_FACTS, classified({ toolDomain: 'steam', toolDomainP: 0.70 }));
  assert.deepEqual(lowConf, { kind: 'chat' });
});

test('PC telemetry follows the model domain in both chats, with no guess on ambiguity or failure', () => {
  for (const facts of [GROUP_FACTS, DM_FACTS]) {
    const route = resolveTurnRoute(facts, classified({ toolDomain: 'homelab_ops' }));
    assert.equal(route.kind, 'chat');
    for (const tool of ['amadeus_ibm5100_snapshot', 'amadeus_ibm5100_catalog', 'amadeus_ibm5100_history', 'amadeus_ibm5100_wake', 'amadeus_ibm5100_shutdown', 'amadeus_ibm5100_games', 'amadeus_ibm5100_launch', 'amadeus_ibm5100_prepare', 'amadeus_ibm5100_close', 'amadeus_ibm5100_boost_status', 'amadeus_ibm5100_boost']) {
      assert.ok(route.directTools?.includes(tool));
    }
    const low = resolveTurnRoute(facts, classified({ toolDomain: 'homelab_ops', toolDomainP: 0.5 }));
    assert.ok(low.kind === 'chat' && low.directTools?.includes('amadeus_cloud_pc') && !low.directTools.includes('amadeus_collector_revoke'));
    assert.deepEqual(resolveTurnRoute(facts, { kind: 'unavailable', reason: 'timeout', ms: 4000 }), { kind: 'chat' });
  }
});
