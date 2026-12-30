export const INTENT_MODES = ['off', 'shadow', 'active'] as const;
export type IntentMode = typeof INTENT_MODES[number];

export const ART_INTENT_KINDS = [
  'none',
  'create_sticker_static',
  'create_sticker_animated',
  'create_image',
  'create_animation',
] as const;
export type ArtIntentKind = typeof ART_INTENT_KINDS[number];

export const ART_ORDER_STATUSES = [
  'working',
  'clarify',
  'failed',
  'unknown',
  'sent',
  'submission_timeout',
  'submission_rejected',
  'not_submitted',
] as const;
export type ArtOrderStatus = typeof ART_ORDER_STATUSES[number];

export const REQUEST_RELATION_KINDS = [
  'new',
  'continue',
  'revise',
  'status_query',
  'cancel',
  'uncertain',
] as const;
export type RequestRelationKind = typeof REQUEST_RELATION_KINDS[number];

export const CONTEXT_SPEAKER_KINDS = [
  'human',
  'main',
  'okabe',
  'mayuri',
  'external_ai',
] as const;
export type ContextSpeakerKind = typeof CONTEXT_SPEAKER_KINDS[number];

export const REPLY_MODALITY_KINDS = ['voice', 'text', 'any'] as const;
export type ReplyModalityKind = typeof REPLY_MODALITY_KINDS[number];

export const GROUP_RESPONDER_KINDS = ['any', 'kurisu', 'okabe', 'mayuri', 'none'] as const;
export type GroupResponderKind = typeof GROUP_RESPONDER_KINDS[number];

export const DUEL_KINDS = ['start','continue','stop','none'] as const;
export const UPSCALE_KINDS = ['double','quadruple','2k','4k','none'] as const;
export const MEMORY_KINDS = ['none','standalone','recall','observe','schedule','decline'] as const;
export const TOOL_DOMAIN_KINDS = [
  'none',
  'pubg',
  'steam',
  'market',
  'web_search',
  'homelab_ops',
  'media_nas',
  'memory',
  'art',
] as const;
export type ToolDomainKind = typeof TOOL_DOMAIN_KINDS[number];

export type IntentSurface = 'whatsapp_group' | 'whatsapp_dm';
export type IntentActor = 'main' | 'okabe' | 'mayuri';
export type IntentAccount = 'secondary' | 'okabe' | 'mayuri';
export type ArtOrderMedium = 'sticker' | 'image' | 'animation';

export type RecentArtOrder = Readonly<{
  medium: ArtOrderMedium;
  status: ArtOrderStatus;
}>;

export type ContextMessage = Readonly<{
  id?: string;
  speakerKind: ContextSpeakerKind;
  speakerLabel?: string;
  text: string;
  timestampMs?: number;
}>;

export type MentionedTarget = Readonly<{
  kind: ContextSpeakerKind;
  actor?: IntentActor;
  label?: string;
}>;

export type CalibratedChoice<T extends string> = Readonly<{
  value: T;
  probability: number;
  confidence: number;
  probabilities: Readonly<Record<T, number>>;
}>;

export type CalibratedNoul = Readonly<{
  probability: number;
}>;

export type TurnIntent =
  | Readonly<{ kind: 'skipped'; reason: 'off' | 'non_human' | 'deterministic' | 'empty' }>
  | Readonly<{ kind: 'unavailable'; reason: 'missing_auth' | 'timeout' | 'http_error' | 'invalid_payload'; ms: number }>
  | Readonly<{
      kind: 'classified';
      model: string;
      ms: number;
      art: CalibratedChoice<ArtIntentKind>;
      requestRelation: CalibratedChoice<RequestRelationKind>;
      explicitSelfArtist: CalibratedNoul;
      editSpecificMissingMedia: CalibratedNoul;
      modality: CalibratedChoice<ReplyModalityKind>;
      addressedElsewhere?: CalibratedNoul;
      groupResponder?: CalibratedChoice<GroupResponderKind>;
      duel?: CalibratedChoice<typeof DUEL_KINDS[number]>;
      household?: CalibratedChoice<'yes' | 'no'>;
      upscale?: CalibratedChoice<typeof UPSCALE_KINDS[number]>;
      memoryScope?: CalibratedChoice<'here'|'attributed'|'outside'>;
      memory?: CalibratedChoice<typeof MEMORY_KINDS[number]>;
      toolDomain?: CalibratedChoice<ToolDomainKind>;
    }>;

export type IntentThresholds = Readonly<{
  artProbability: number;
  artConfidence: number;
  relationProbability: number;
  selfArtistProbability: number;
  missingMediaProbability: number;
  modalityProbability: number;
  silenceProbability: number;
  hardSilenceProbability: number;
  responderProbability: number;
  responderConfidence: number;
  responderNoneProbability: number;
  toolDomainProbability: number;
  toolDomainConfidence: number;
}>;

export const DEFAULT_INTENT_THRESHOLDS: IntentThresholds = {
  artProbability: 0.85,
  artConfidence: 0.80,
  relationProbability: 0.75,
  selfArtistProbability: 0.75,
  missingMediaProbability: 0.70,
  modalityProbability: 0.80,
  silenceProbability: 0.85,
  hardSilenceProbability: 0.92,
  responderProbability: 0.88,
  responderConfidence: 0.85,
  responderNoneProbability: 0.90,
  toolDomainProbability: 0.85,
  toolDomainConfidence: 0.80,
};

export type IntentInput = Readonly<{
  surface: IntentSurface;
  actor: IntentActor;
  text: string;
  hasImage: boolean;
  hasSticker: boolean;
  hasQuote: boolean;
  isGroup: boolean;
  currentMessageId?: string;
  mentionedActor?: IntentActor;
  mentionedOther?: boolean;
  mentionedTargets?: readonly MentionedTarget[];
  quotedMessage?: ContextMessage;
  recentMessages?: readonly ContextMessage[];
  recentOrders?: readonly RecentArtOrder[];
}>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isUnitProbability(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1;
}

export function parseCalibratedChoice<T extends string>(
  raw: unknown,
  allowed: readonly T[],
): CalibratedChoice<T> | undefined {
  if (!isRecord(raw) || raw.type !== 'choice') return undefined;
  const choice = allowed.find((item) => item === raw.choice);
  if (!choice || !isRecord(raw.probabilities)) return undefined;
  const rawProbabilities = raw.probabilities;
  if (!isUnitProbability(rawProbabilities[choice])) return undefined;
  const probabilities = {} as Record<T, number>;
  for (const key of allowed) {
    const value = rawProbabilities[key];
    if (value === undefined) {
      probabilities[key] = 0;
    } else if (isUnitProbability(value)) {
      probabilities[key] = value;
    } else {
      return undefined;
    }
  }
  const probability = probabilities[choice];
  if (raw.confidence !== undefined && !isUnitProbability(raw.confidence)) return undefined;
  const confidence = raw.confidence ?? probability;
  return { value: choice, probability, confidence, probabilities };
}

export function parseCalibratedNoul(raw: unknown): CalibratedNoul | undefined {
  if (!isRecord(raw) || raw.type !== 'noul' || !isUnitProbability(raw.noul)) return undefined;
  return { probability: raw.noul };
}

export function parseJevResponse(
  raw: unknown,
  options: Readonly<{ requireAddressedElsewhere: boolean; fallbackModel: string; ms: number }>,
): TurnIntent {
  if (!isRecord(raw) || !isRecord(raw.answers)) {
    return { kind: 'unavailable', reason: 'invalid_payload', ms: options.ms };
  }
  const { answers } = raw;
  const duel = parseCalibratedChoice(answers.duel, DUEL_KINDS);
  const household = parseCalibratedChoice(answers.household, ['yes','no'] as const);
  const upscale = parseCalibratedChoice(answers.upscale, UPSCALE_KINDS);
  const scope = answers.memory_scope;
  const memoryScope = isRecord(scope) && isRecord(scope.probabilities) &&
    Object.keys(scope.probabilities).length === 3 &&
    ['here','attributed','outside'].every(k => isUnitProbability((scope.probabilities as Record<string,unknown>)[k]))
    ? parseCalibratedChoice(scope, ['here','attributed','outside'] as const) : undefined;
  const memory = parseCalibratedChoice(answers.memory, MEMORY_KINDS);
  const art = parseCalibratedChoice(answers.art_intent, ART_INTENT_KINDS);
  const requestRelation = parseCalibratedChoice(answers.request_relation, REQUEST_RELATION_KINDS);
  const explicitSelfArtist = parseCalibratedNoul(answers.explicit_self_artist);
  const editSpecificMissingMedia = parseCalibratedNoul(answers.edit_specific_missing_media);
  const modality = parseCalibratedChoice(answers.reply_modality, REPLY_MODALITY_KINDS);
  const addressedElsewhere =
    answers.addressed_elsewhere !== undefined ? parseCalibratedNoul(answers.addressed_elsewhere) : undefined;
  const groupResponder =
    answers.group_responder !== undefined ? parseCalibratedChoice(answers.group_responder, GROUP_RESPONDER_KINDS) : undefined;
  const toolDomain =
    answers.tool_domain !== undefined ? parseCalibratedChoice(answers.tool_domain, TOOL_DOMAIN_KINDS) : undefined;
  if (
    !art ||
    !requestRelation ||
    !explicitSelfArtist ||
    !editSpecificMissingMedia ||
    !modality ||
    (options.requireAddressedElsewhere && !addressedElsewhere) ||
    (answers.addressed_elsewhere !== undefined && !addressedElsewhere) ||
    (answers.group_responder !== undefined && !groupResponder) ||
    (answers.tool_domain !== undefined && !toolDomain)
  ) {
    return { kind: 'unavailable', reason: 'invalid_payload', ms: options.ms };
  }
  const model = typeof raw.model === 'string' && raw.model.trim() ? raw.model.trim() : options.fallbackModel;
  return {
    kind: 'classified',
    model,
    ms: options.ms,
    art,
    requestRelation,
    explicitSelfArtist,
    editSpecificMissingMedia,
    modality,
    ...(addressedElsewhere ? { addressedElsewhere } : {}),
    ...(groupResponder ? { groupResponder } : {}),
    ...(duel ? { duel } : {}),
    ...(household ? { household } : {}),
    ...(upscale ? { upscale } : {}),
    ...(memoryScope ? { memoryScope } : {}),
    ...(memory ? { memory } : {}),
    ...(toolDomain ? { toolDomain } : {}),
  };
}
