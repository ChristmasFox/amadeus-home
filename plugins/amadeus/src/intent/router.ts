import type { StickerContinuation } from '../mayuri-art.js';
import {
  DEFAULT_INTENT_THRESHOLDS,
  type ArtIntentKind,
  type ArtOrderMedium,
  type GroupResponderKind,
  type IntentAccount,
  type IntentSurface,
  type IntentThresholds,
  type RequestRelationKind,
  type ToolDomainKind,
  type TurnIntent,
} from './schema.js';
import { directToolsForDomain, promptHintForDomain } from './tool-domains.js';

export type RouteFacts = Readonly<{
  surface: IntentSurface;
  accountId: IntentAccount;
  mentionedAccount?: IntentAccount;
  mentionedOther?: boolean;
  hasInboundMedia: boolean;
  hasQuote: boolean;
  inboundVoice: boolean;
  duelActive: boolean;
  groupRoundsEnabled: boolean;
  stickerContinuation?: StickerContinuation | null;
  latestStickerPack?: StickerContinuation;
}>;

export type DirectArtGroupRoute = Readonly<{
  kind: 'direct_art_group';
  ownerAccount: IntentAccount;
  task: ArtOrderMedium;
  stickerKind?: 'static' | 'animated';
  relation: RequestRelationKind;
  verbatimFallbackAllowed: boolean;
  continuation?: StickerContinuation;
}>;

export type WorkshopModelTurnRoute = Readonly<{
  kind: 'workshop_model_turn';
  task: ArtOrderMedium;
  stickerKind?: 'static' | 'animated';
  relation: RequestRelationKind;
  promptHint: string;
}>;

export type SilentTurnRoute = Readonly<{
  kind: 'silent';
  reason: 'addressed_elsewhere' | 'group_responder_none';
}>;

export type ChatTurnRoute = Readonly<{
  kind: 'chat';
  modalityHint?: 'voice' | 'text';
  suggestSilence?: boolean;
  targetAccount?: IntentAccount;
  toolDomain?: ToolDomainKind;
  directTools?: readonly string[];
  toolPromptHint?: string;
}>;

export type ResolvedRoute = DirectArtGroupRoute | WorkshopModelTurnRoute | ChatTurnRoute | SilentTurnRoute | Readonly<{
  kind: 'clarify_sticker_continuation';
  ownerAccount: IntentAccount;
}>;

function mapArtTask(
  kind: Exclude<ArtIntentKind, 'none'>,
): Readonly<{ task: ArtOrderMedium; stickerKind?: 'static' | 'animated'; promptHint: string }> {
  switch (kind) {
    case 'create_sticker_static':
      return {
        task: 'sticker',
        stickerKind: 'static',
        promptHint: '前置意图判定：本条是原创静态贴纸请求。请直接调用一次 amadeus_sticker（action="create"）提交创作，纯文字新作无需索要参考图。',
      };
    case 'create_sticker_animated':
      return {
        task: 'sticker',
        stickerKind: 'animated',
        promptHint: '前置意图判定：本条是原创动态贴纸请求。请直接调用一次 amadeus_sticker（action="animate"）提交创作，纯文字新作无需索要参考图。',
      };
    case 'create_image':
      return {
        task: 'image',
        promptHint: '前置意图判定：本条是原创生图请求。请直接调用一次 image_generate 提交创作，纯文字新作无需索要参考图。',
      };
    case 'create_animation':
      return {
        task: 'animation',
        promptHint: '前置意图判定：本条是原创动画请求。请直接调用一次 amadeus_animation 提交创作，纯文字新作无需索要参考图。',
      };
    default: {
      const _exhaustive: never = kind;
      return _exhaustive;
    }
  }
}

function mapResponderAccount(responder: GroupResponderKind): IntentAccount | undefined {
  switch (responder) {
    case 'kurisu':
      return 'secondary';
    case 'okabe':
      return 'okabe';
    case 'mayuri':
      return 'mayuri';
    case 'any':
    case 'none':
      return undefined;
    default: {
      const _exhaustive: never = responder;
      return _exhaustive;
    }
  }
}

function resolveChatRoute(
  facts: RouteFacts,
  intent: Extract<TurnIntent, { kind: 'classified' }>,
  policy: IntentThresholds,
): ChatTurnRoute | SilentTurnRoute {
  const canGroupShortCircuit =
    facts.surface === 'whatsapp_group' &&
    facts.groupRoundsEnabled &&
    !facts.mentionedAccount &&
    !facts.hasQuote;

  let targetAccount: IntentAccount | undefined;
  if (
    canGroupShortCircuit &&
    !facts.mentionedOther &&
    intent.groupResponder &&
    intent.groupResponder.probability >= policy.responderProbability &&
    intent.groupResponder.confidence >= policy.responderConfidence
  ) {
    targetAccount = mapResponderAccount(intent.groupResponder.value);
  }

  if (canGroupShortCircuit && !targetAccount) {
    if (
      intent.groupResponder?.value === 'none' &&
      intent.groupResponder.probability >= policy.responderNoneProbability &&
      intent.groupResponder.confidence >= policy.responderConfidence
    ) {
      return { kind: 'silent', reason: 'group_responder_none' };
    }
    if (
      !intent.groupResponder &&
      facts.mentionedOther &&
      (intent.addressedElsewhere?.probability ?? 0) >= policy.hardSilenceProbability
    ) {
      return { kind: 'silent', reason: 'addressed_elsewhere' };
    }
  }

  let modalityHint: 'voice' | 'text' | undefined;
  if (
    (intent.modality.value === 'voice' || intent.modality.value === 'text') &&
    intent.modality.probability >= policy.modalityProbability &&
    intent.modality.confidence >= policy.modalityProbability
  ) {
    modalityHint = intent.modality.value;
  }
  const suggestSilence =
    facts.surface === 'whatsapp_group' &&
    facts.accountId === 'secondary' &&
    !facts.mentionedAccount &&
    !facts.hasQuote &&
    !targetAccount &&
    (intent.addressedElsewhere?.probability ?? 0) >= policy.silenceProbability;

  let toolDomain: ToolDomainKind | undefined;
  let directTools: readonly string[] | undefined;
  let toolPromptHint: string | undefined;
  const confident = intent.toolDomain && intent.toolDomain.probability >= policy.toolDomainProbability &&
    intent.toolDomain.confidence >= policy.toolDomainConfidence;
  if (intent.toolDomain && (confident || intent.toolDomain.value === 'homelab_ops')) {
    toolDomain = intent.toolDomain.value;
    const tools = directToolsForDomain(toolDomain);
    if (tools.length > 0) directTools = confident ? tools :
      tools.filter(name => name === 'amadeus_cloud_pc' || name.startsWith('amadeus_ibm5100_'));
    toolPromptHint = promptHintForDomain(toolDomain);
  }

  return {
    kind: 'chat',
    ...(modalityHint ? { modalityHint } : {}),
    ...(suggestSilence ? { suggestSilence: true } : {}),
    ...(targetAccount ? { targetAccount } : {}),
    ...(toolDomain ? { toolDomain } : {}),
    ...(directTools ? { directTools } : {}),
    ...(toolPromptHint ? { toolPromptHint } : {}),
  };
}

export function resolveTurnRoute(
  facts: RouteFacts,
  intent: TurnIntent,
  policy: IntentThresholds = DEFAULT_INTENT_THRESHOLDS,
): ResolvedRoute {
  const continuation = facts.stickerContinuation;
  if (continuation !== undefined && facts.surface === 'whatsapp_group' && facts.groupRoundsEnabled &&
      !facts.mentionedOther && !facts.duelActive && (!facts.hasInboundMedia || facts.hasQuote)) {
    const ownerAccount = facts.mentionedAccount ?? 'secondary';
    if (!continuation) return { kind: 'clarify_sticker_continuation', ownerAccount };
    return { kind: 'direct_art_group', ownerAccount, task: 'sticker', stickerKind: continuation.stickerKind,
      relation: 'continue', verbatimFallbackAllowed: false, continuation };
  }
  if (intent.kind !== 'classified') return { kind: 'chat' };
  const relation = intent.requestRelation.value;
  const relationConfident =
    intent.requestRelation.probability >= policy.relationProbability &&
    intent.requestRelation.confidence >= policy.relationProbability;
  const relationBlocksArt =
    relationConfident &&
    (relation === 'status_query' ||
      relation === 'cancel' ||
      (relation === 'revise' && !facts.hasInboundMedia && !facts.hasQuote));
  const artKind = intent.art.value;
  const highConfidenceArt =
    artKind !== 'none' &&
    !relationBlocksArt &&
    !facts.mentionedOther &&
    intent.art.probability >= policy.artProbability &&
    intent.art.confidence >= policy.artConfidence &&
    intent.editSpecificMissingMedia.probability < policy.missingMediaProbability &&
    !facts.duelActive;
  if (!highConfidenceArt) return resolveChatRoute(facts, intent, policy);
  const mapped = mapArtTask(artKind);
  if (facts.surface !== 'whatsapp_group') {
    return {
      kind: 'workshop_model_turn',
      task: mapped.task,
      ...(mapped.stickerKind ? { stickerKind: mapped.stickerKind } : {}),
      relation,
      promptHint: mapped.promptHint,
    };
  }
  if (!facts.groupRoundsEnabled) return resolveChatRoute(facts, intent, policy);
  if (mapped.task !== 'sticker' && intent.explicitSelfArtist.probability >= policy.selfArtistProbability && facts.mentionedAccount) {
    if (facts.accountId === facts.mentionedAccount) {
      return { kind: 'workshop_model_turn', task: mapped.task, relation, promptHint: mapped.promptHint };
    }
    return resolveChatRoute(facts, intent, policy);
  }
  const semanticContinuation =
    mapped.task === 'sticker' && relationConfident && relation === 'continue' && facts.latestStickerPack
      ? {
          ...facts.latestStickerPack,
          ...(mapped.stickerKind ? { stickerKind: mapped.stickerKind } : {}),
        }
      : undefined;
  return {
    kind: 'direct_art_group',
    ownerAccount: facts.mentionedAccount ?? 'secondary',
    task: mapped.task,
    ...(mapped.stickerKind ? { stickerKind: mapped.stickerKind } : {}),
    relation,
    verbatimFallbackAllowed: !facts.hasInboundMedia && !facts.hasQuote && relation === 'new',
    ...(semanticContinuation ? { continuation: semanticContinuation } : {}),
  };
}
