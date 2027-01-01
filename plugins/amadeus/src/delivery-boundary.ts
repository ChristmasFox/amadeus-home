import { runtimeState } from './runtime-state.js';
import { SpeechFeedback } from './speech-feedback.js';
import { StickerDuel } from './sticker-choice.js';
import type { StickerDeliveryOptions } from './sticker.js';
import type { StickerPack } from './sticker-pack.js';
import { readFileSync } from 'node:fs';
import type { DrawingTheater } from './drawing-theater.js';
import { TEST_GROUP_IDS } from './thinking-level.js';
import { matchesAi, readExternalAis, groupAis, resetExternalInvitations, resolveAiMentions } from './external-ais.js';
import type { OpenClawPluginApi } from 'openclaw/plugin-sdk/core';
import { groupMemberWhatsAppMentions, resolveGroupMemberMentions } from './identity.js';
import { prepareGroupRoster, type GroupRoute } from './group-roster.js';
import { isOwnerDirectSession, ownerLookups, type Completer } from './dm-digest.js';
import { configFor, ownerRouting, type AmadeusConfig } from './config.js';
import type { ImageCaptionEnricher } from './image-caption.js';
import type { ImageGenerationFailureReason, ImageGenerationMessageEnricher } from './image-generation-messages.js';
import { deliveryRuns } from './delivery-runs.js';
import type { DeliveryEnvelope } from './delivery-envelope.js';
import type { DeliveryReceipt } from './delivery-settlement.js';
import type { ResolvedDeliveryAsset } from './delivery-assets.js';
import type { TaskIntro } from './task-intro.js';
import type { ArtReferenceContextItem } from './mayuri-art.js';
import { createImageDelivery } from './delivery-image.js';
import { createDeliveryIntent } from './delivery-intent.js';
import { createPubgHooks } from './delivery-pubg.js';
import { createWhatsAppTransport } from './delivery-whatsapp.js';

export const DELIVERY_BOUNDARY_GLOBAL = '__amadeusDeliveryBoundaryV2_20260930';
export type ImageGenerationLifecycleInput = Readonly<TaskIntro & {
  taskId: string;
  sessionKey: string;
  requesterAgentId: string;
  channel: 'whatsapp' | 'telegram';
  accountId?: string;
  conversationId?: string;
  threadId?: string | number;
  requestContext?: string;
  deliverAs?: 'self' | 'mayuri';
  failureReason?: ImageGenerationFailureReason;
  modelId?: string;
}>;
export type ImageDelegate = {
  sendArtistText?(text: string): Promise<DeliveryReceipt | undefined>;
  sendIntro?(text: string, theater?: DrawingTheater): Promise<DeliveryReceipt>;
  sendVideo?(asset: ResolvedDeliveryAsset): Promise<DeliveryReceipt>;
  sendStickerPack?(pack: StickerPack): Promise<DeliveryReceipt | undefined>;
  sendSticker?(bytes: Buffer, caption?: string): Promise<DeliveryReceipt | undefined>;
  online(): boolean;
  react(emoji: string): Promise<unknown> | undefined;
  sendImage(asset: ResolvedDeliveryAsset, caption?: string, batch?: boolean): Promise<DeliveryReceipt | undefined>;
};
export type WhatsAppDeliveryPort = Readonly<{
  sessionKey: string; accountId: string; conversationId: string; messageId: string;
  inboundVoice: boolean;
  artOrders?: import('./mayuri-art.js').ArtOrders;
  artRequest?: string;
  artQuoteId?: string;
  artAuthor?: string;
  artTranscript?: string;
  artRecentContext?: readonly ArtReferenceContextItem[];
  preferredArtist?: string;
  inboundSticker?: string;
  inboundTimestampMs?: number;
  sendSavedSticker?(bytes: Buffer, batch?: boolean): Promise<DeliveryReceipt>;
  referenceImages?: readonly string[];
  deferAnimation?(job: Promise<void>): void;
  checkpoint?(envelope: DeliveryEnvelope, intent?: string, video?: string, delegatedVideo?: boolean): void;
  delivered?(): void;
  sendText(text: string, progress?: boolean, theater?: import('./async-receipt.js').AsyncReceipt, purpose?: 'art_handoff'): Promise<DeliveryReceipt>;
  sendVoice(audio: { audio: Buffer; mimeType: string; waveform?: Uint8Array }): Promise<DeliveryReceipt>;
  sendImage(asset: ResolvedDeliveryAsset, caption?: string, batch?: boolean): Promise<DeliveryReceipt>;
  sendVideo?(asset: ResolvedDeliveryAsset, caption?: string): Promise<DeliveryReceipt>;
  sendDocument(asset: ResolvedDeliveryAsset): Promise<DeliveryReceipt>;
  /** Reacts on the inbound message (replaces the ack 👀). */
  sendReaction?(emoji: string): Promise<unknown>;
  sendStickerPack?(pack: StickerPack): Promise<DeliveryReceipt | undefined>;
  sendSticker?(bytes: Buffer, caption?: string): Promise<DeliveryReceipt>;
  openMayuri?(purpose?: 'sticker' | 'image' | 'animation'): Promise<ImageDelegate | undefined>;
  beginImageStatus?(emoji?: string): Promise<unknown>;
  endImageStatus?(emoji: string): Promise<unknown>;
  start(): void; stop(): void;
}>;
export type DeliveryBoundaryOptions = Readonly<StickerDeliveryOptions & {
  animationRenderer?: typeof import("./animation.js").renderAnimation;
  captionEnricher?: ImageCaptionEnricher;
  lifecycleMessageEnricher?: ImageGenerationMessageEnricher;
  intentFetch?: typeof fetch;
  duelFetch?: typeof fetch;
  directArtReceiptCompleter?: Completer;
}>;

export type CompletionPort = {
  messageId: string;
  progressText: WhatsAppDeliveryPort['sendText'];
  beginAnimationStatus?: (runId: string, delegate?: ImageDelegate) => Promise<void>;
  accountId: string;
  conversationId: string;
  send: (envelope: DeliveryEnvelope, delegate?: ImageDelegate, theater?: DrawingTheater) => Promise<void>;
  expiresAt: number;
  beginImageStatus: WhatsAppDeliveryPort['beginImageStatus'];
  endImageStatus: WhatsAppDeliveryPort['endImageStatus'];
  openMayuri: WhatsAppDeliveryPort['openMayuri'];
};
export type ImageTaskPort = CompletionPort & {
  sessionKey: string;
  delegate?: ImageDelegate;
  theater?: DrawingTheater;
  mayuriSessionKey?: string;
};

export function turnProgress(turn: { session: string; account: string; messageId: string }) {
  const port = runtimeState.completionPorts.get(turn.session);
  if (port && port.expiresAt > Date.now() && port.accountId === turn.account && port.messageId === turn.messageId)
    return port.progressText;
}

function isResetStatusNotice(payload: unknown): boolean {
  if (!payload || typeof payload !== 'object') return false;
  const row = payload as { isStatusNotice?: unknown; text?: unknown };
  return row.isStatusNotice === true && typeof row.text === 'string' && /^✅\s*(?:Session reset|New session started|ACP session reset)\b/u.test(row.text.trim());
}

export function labGroupEnabled(api: OpenClawPluginApi, groupId: string, config?: AmadeusConfig): boolean {
  if (TEST_GROUP_IDS.has(groupId)) return true;
  try {
    return groupId === readFileSync((config ?? configFor(api)).labChatterGroupTargetFile, 'utf8').trim();
  } catch {
    return false;
  }
}

export function registerDeliveryBoundary(api: OpenClawPluginApi, options: DeliveryBoundaryOptions = {}) {
  const groupRoundsEnabled = (groupId: string) => labGroupEnabled(api, groupId);
  const images = createImageDelivery(api, options, groupRoundsEnabled);
  // Starting the artist worker may register a fresh plugin instance in this gateway.
  const stickerDuel = runtimeState.stickerDuel ??= new StickerDuel();
  const speechFeedback = runtimeState.speechFeedback ??= new SpeechFeedback();

  const boundary = {
    version: 2 as const,
    companionChain: runtimeState.companionChain,
    companionHumanEvents: runtimeState.companionHumanEvents,
    afterWhatsAppCaption: deliveryRuns.afterWhatsAppCaption.bind(deliveryRuns),
    speechFeedback,
    stickerDuel,
    ...createDeliveryIntent(api, options, groupRoundsEnabled),
    ...createPubgHooks(api),
    ...images.hooks,
    ...createWhatsAppTransport(api, options, {
      groupRoundsEnabled, isResetStatusNotice, inboundRequest: images.inboundRequest, stickerDuel, speechFeedback,
    }),
    matchesAi, groupAis, resetExternalInvitations, resolveAiMentions,
    wrappedReceiptEdit(session: string, account: string) {
      return account === ownerRouting(api).ownerWhatsappAccountId &&
        session.startsWith('agent:main:whatsapp:' + account + ':direct:') &&
        isOwnerDirectSession(session, ownerLookups(api, {}).getSync());
    },
    groupRoundsEnabled,
    prepareGroupRoster: (route: GroupRoute, groupId: string) => prepareGroupRoster(api, route, groupId, labGroupEnabled),
    mainStickerGroup: (groupId: string) => !TEST_GROUP_IDS.has(groupId) && labGroupEnabled(api, groupId),
    externalAis: () => readExternalAis(configFor(api).externalAisFile),
    resolveGroupMemberMentions(groupId: string, text: string, excludeE164?: string): string {
      try {
        return resolveGroupMemberMentions(text, groupMemberWhatsAppMentions(configFor(api), groupId), excludeE164);
      } catch {
        return text;
      }
    },
  };
  (globalThis as Record<string, unknown>)[DELIVERY_BOUNDARY_GLOBAL] = boundary;
  return boundary;
}
