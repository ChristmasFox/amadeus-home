import { runtimeState } from './runtime-state.js';
import type { SpeechFeedback } from './speech-feedback.js';
import { bindSelection } from './group-art-memory.js';
import { nativeArtReceipt } from './art-history.js';
import { foregroundArt } from './sticker-stock.js';
import { playDuelSticker } from './duel-play.js';
import type { StickerDuel } from './sticker-duel.js';
import { StickerChoice } from './sticker-choice.js';
import { deliverSticker, type StickerRequest } from './sticker.js';
import { photoPrefix, resolvePhoto } from './status-photo.js';
import { LabLifeStateStore } from './lab-life-state.js';
import { mediaArtist, albumScope, type DrawingTheater } from './drawing-theater.js';
import { animationCheckpoint, restoreAnimation } from './animation-assets.js';
import type { OpenClawPluginApi } from 'openclaw/plugin-sdk/core';
import { configFor } from './config.js';
import { inboundArtwork, bindImageDelivery, resolveRegisteredImageAsset } from './image-assets.js';
import { deliveryRuns, type ArtPlan } from './delivery-runs.js';
import { validateDeliveryEnvelope, type AttachmentPart, type DeliveryEnvelope } from './delivery-envelope.js';
import { deliverySettlementState as settlement, settleDelivery } from './delivery-settlement.js';
import { createDeliverySpeech } from './delivery-speech.js';
import { speakerVoiceForSessionKey } from './speech-profile.js';
import { createAttachmentSender, type ResolvedDeliveryAsset } from './delivery-assets.js';
import { extractReactTag, reactAfterDelivery } from './whatsapp-react.js';
import { isWhatsAppDirectFallbackNotice } from './fallback-notice.js';
import { deliverDelegation, deliverDirectMayuriArt, duplicateArtwork, observeArtwork } from './art-delegate.js';
import { getIntentCoordinator } from './intent/coordinator.js';
import type { ContextSpeakerKind } from './intent/schema.js';
import type { ArtBrief } from './mayuri-art.js';
import type { DeliveryBoundaryOptions, ImageDelegate, WhatsAppDeliveryPort } from './delivery-boundary.js';
import { endImageStatus, imageTaskId, type createImageDelivery } from './delivery-image.js';

// Group accounts have independent runs but share the inbound WhatsApp message.
const stickerOrders = new Set<string>();
async function runStickerOrder(port: WhatsAppDeliveryPort, action: StickerRequest['action'], deliver: () => Promise<void>) {
  if (action !== 'save' && action !== 'send' && port.conversationId.endsWith('@g.us') && port.messageId) {
    const key = JSON.stringify([port.conversationId, port.messageId]);
    if (stickerOrders.has(key)) return;
    // Let Mayuri handle quick lettering changes herself when both accounts respond.
    if ((action === 'revise' || action === 'caption') && port.accountId !== 'mayuri') {
      await new Promise(resolve => setTimeout(resolve, 2000));
      if (stickerOrders.has(key)) return;
    }
    stickerOrders.add(key);
    // Keep the claim after completion for late runs, including uncertain sends.
    setTimeout(() => stickerOrders.delete(key), 30 * 60_000).unref();
  }
  await foregroundArt(deliver());
  port.delivered?.();
}

export function createWhatsAppTransport(
  api: OpenClawPluginApi,
  options: DeliveryBoundaryOptions,
  hooks: {
    groupRoundsEnabled: (groupId: string) => boolean;
    isResetStatusNotice: (payload: unknown) => boolean;
    inboundRequest: ReturnType<typeof createImageDelivery>['inboundRequest'];
    stickerDuel: StickerDuel;
    speechFeedback: SpeechFeedback;
  },
) {
  const { groupRoundsEnabled, isResetStatusNotice, inboundRequest, stickerDuel, speechFeedback } = hooks;
  const { completionPorts, imageStatusPorts } = runtimeState;
  const intentCoordinator = getIntentCoordinator();
  const speech = createDeliverySpeech(api);
  return {
    createWhatsAppPlan(port: WhatsAppDeliveryPort) {
      let visible = false;
      let taskReceipt = false;
      // Provider acceptance belongs to this inbound message, never the next turn.
      const progressText: WhatsAppDeliveryPort['sendText'] = async (text, progress, receipt) => {
        const sent = await port.sendText(text, progress, receipt);
        if (sent.messageId && receipt && progress) {
          visible = true;
          taskReceipt = true;
        }
        return sent;
      };
      let deferred = false;
      const artPlan: ArtPlan = {};
      let finalized = false;
      let animationRun: string | undefined;
      let animationTheater: DrawingTheater | undefined;
      let animationDelegate: ImageDelegate | undefined;
      const beginAnimationStatus = async (id: string, delegate?: ImageDelegate) => {
        if (animationRun) return;
        animationRun = id;
        animationDelegate = delegate;
        try {
          if (delegate) {
            await port.beginImageStatus?.('').catch(() => undefined);
            await delegate.react('🎨');
          } else await port.beginImageStatus?.();
        } catch { /* progress is best effort */ }
      };
      const finishAnimation = async (success: boolean) => {
        if (!animationRun) return;
        animationRun = undefined;
        void animationTheater?.finish(success);
        try {
          const emoji = success ? '✅' : '❌';
          if (animationDelegate) await animationDelegate.react(emoji);
          else await port.endImageStatus?.(emoji);
        } catch { /* keep delivery outcome */ }
      };
      let resetReacted = false;
      const ackResetByReaction = (): void => {
        visible = true;
        if (resetReacted) return;
        resetReacted = true;
        // sendReaction resolves only after plan.finalize() settles the staged status controller; never await it inside prepare/deliver.
        try { void Promise.resolve(port.sendReaction?.('✅')).catch(() => undefined); } catch { /* reaction failure never turns a reset into a text error */ }
      };
      let runId = `whatsapp:${port.accountId}:${port.conversationId}:${port.messageId}`;
      deliveryRuns.start({ runId, sessionKey: port.sessionKey, channel: 'whatsapp', origin: port.inboundVoice ? 'inbound_voice' : 'external_user' }, { bindSession: false });
      const prepare = async (payload: unknown, info: { kind: string }) => {
        if (taskReceipt || info.kind !== 'final' || duplicateArtwork(runId) || deliveryRuns.delegationFor(runId,port.sessionKey) || deliveryRuns.directArtFor(runId, port.sessionKey) || deliveryRuns.stickerFor(runId, port.sessionKey)) return null;
        if (isResetStatusNotice(payload)) {
          ackResetByReaction();
          return null;
        }
        if (isWhatsAppDirectFallbackNotice('whatsapp', port.sessionKey, payload)) {
          api.logger.info('amadeus whatsapp dm model fallback notice suppressed');
          return null;
        }
        const row = payload && typeof payload === 'object' ? payload as Record<string, unknown> : {};
        const channelData = row.channelData as Record<string, unknown> | undefined;
        const prepared = channelData?.amadeusDelivery;
        if (validateDeliveryEnvelope(prepared) && deliveryRuns.owns(prepared)) {
          if (prepared.sessionKey !== port.sessionKey || prepared.channel !== 'whatsapp') throw new Error('delivery_route_mismatch');
          return { channelData: { amadeusDelivery: prepared } };
        }
        const exactRunId = deliveryRuns.has(runId) ? runId : (deliveryRuns.runIdFor(port.sessionKey) ?? runId);
        if (deliveryRuns.backgroundAnimation(exactRunId)) {
          deliveryRuns.decode(exactRunId, row.text);
          return null;
        }
        const envelope = await deliveryRuns.prepare(exactRunId, row.text);
        return { channelData: { amadeusDelivery: envelope } };
      };
      const settleTyped = async (envelope: DeliveryEnvelope, delegate?: ImageDelegate, theater?: DrawingTheater): Promise<void> => {
        const config = configFor(api);
        if (animationRun && envelope.runId === 'image-generation:animation-' + animationRun + ':accepted') animationTheater = theater;
        const sendAnimation = animationRun === envelope.runId && animationDelegate?.sendVideo;
        const batch = envelope.parts.filter(part => part.kind === 'attachment' && part.mimeType.startsWith('image/')).length > 1;
        let imageSender: ArtBrief['sender'] | undefined;
        const provider = sendAnimation ? {
          ...port, sendVideo: (asset: ResolvedDeliveryAsset) => sendAnimation(asset),
        } : delegate || batch ? {
          ...port,
          sendImage: async (asset: ResolvedDeliveryAsset, caption?: string) => {
            const receipt = await delegate?.sendImage(asset, caption, batch);
            if (receipt) imageSender = 'mayuri';
            // No listener before submission is safe to fall back from. Never resend after an ambiguous failure.
            return receipt ?? port.sendImage(asset, caption, batch);
          },
        } : port;
        const sendAttachment = createAttachmentSender(async part => {
          if (!part.assetId.startsWith(photoPrefix)) return resolveRegisteredImageAsset(config, part);
          const records = new LabLifeStateStore(config.labLifeStateFile).recentStatuses();
          const photo = resolvePhoto(config, port.sessionKey, records, part.assetId.slice(photoPrefix.length));
          if (!photo || photo.route.account !== port.accountId || photo.route.group !== port.conversationId
            || photo.part.sha256 !== part.sha256 || part.disposition !== 'inline') throw Error('status_photo_unavailable');
          return photo.read();
        }, provider, envelope.runId);
        const recordSpeech = speechFeedback.recorder(envelope);
        const speakerKind: ContextSpeakerKind | undefined =
          port.accountId === 'secondary'
            ? 'main'
            : port.accountId === 'okabe' || port.accountId === 'mayuri'
              ? port.accountId
              : undefined;
        const contextChatKey = port.conversationId
          ? (port.conversationId.endsWith('@g.us')
            ? `group:${port.conversationId}`
            : `dm:${port.accountId}:${port.conversationId}`)
          : undefined;
        const isUserReplyOrigin = envelope.origin === 'external_user' || envelope.origin === 'inbound_voice';
        const recordBotContext = (rawText: string, messageId?: string) => {
          if (!speakerKind || !contextChatKey || !isUserReplyOrigin) return;
          const cleaned = extractReactTag(rawText).text.trim();
          if (!cleaned) return;
          intentCoordinator.recordContextMessage(contextChatKey, {
            ...(messageId ? { id: messageId } : {}),
            speakerKind,
            text: cleaned,
            timestampMs: Date.now(),
          });
        };
        let recordedText = false;
        let voiceFallback: { text: string; messageId?: string } | undefined;
        const result = await settleDelivery(envelope, {
          sendText: async (part) => {
            const lifecycle = envelope.source === 'image_generation_lifecycle';
            const internal = lifecycle || deliveryRuns.animationFailed(envelope.runId);
            const receipt = await port.sendText(part.text, lifecycle, theater, internal ? 'art_handoff' : undefined);
            visible = true;
            if (!lifecycle) {
              recordedText = true;
              recordBotContext(part.text, receipt.messageId);
            }
            return receipt;
          },
          synthesize: (input) => speech({ ...input, speakerVoice: speakerVoiceForSessionKey(envelope.sessionKey) }),
          sendVoice: async (part, audio) => {
            const receipt = await port.sendVoice(audio);
            visible = true;
            voiceFallback = { text: part.speechText, ...(receipt.messageId ? { messageId: receipt.messageId } : {}) };
            return receipt;
          },
          sendAttachment: async (part: AttachmentPart) => {
            if (animationRun === envelope.runId && part.mimeType.startsWith('video/')) {
              animationTheater?.progress({ stage: 'sending' });
            } else if (envelope.origin === 'media_completion' && part.mimeType.startsWith('image/')) {
              const taskId = imageTaskId(envelope.runId);
              if (taskId) imageStatusPorts.get(taskId)?.theater?.progress({ stage: 'sending' });
            }
            const receipt = await sendAttachment(part); visible = true;
            if (receipt.messageId && !part.assetId.startsWith(photoPrefix)) {
              const video = receipt.providerPrimitive === 'video';
              const id = video ? envelope.runId : imageTaskId(envelope.runId);
              if (id) nativeArtReceipt(port.conversationId, video ? 'animation' : 'image', id, receipt.messageId, part, imageSender);
            }
            if (receipt.providerPrimitive === 'video') {
              api.logger.info('amadeus animation sent caption_present=' + Boolean(!sendAnimation && part.caption));
            } else if (receipt.messageId && !part.assetId.startsWith(photoPrefix)) {
              try { await bindImageDelivery(config, part.assetId, receipt.messageId, { channel: 'whatsapp', conversationId: port.conversationId, runId: envelope.runId }); }
              catch { api.logger.warn('amadeus asset delivery correlation failed'); }
            }
            return receipt;
          },
          record: (event) => {
            recordSpeech?.(event);
            api.logger.info(`amadeus delivery ${JSON.stringify(event)}`);
          },
        }, settlement);
        if (result.final_status !== 'duplicate' && !recordedText && voiceFallback) {
          recordBotContext(voiceFallback.text, voiceFallback.messageId);
        }
        if (result.final_status === 'failed') {
          const taskId = imageTaskId(envelope.runId);
          if (animationRun === envelope.runId) await finishAnimation(false);
          if (taskId && envelope.origin === 'media_completion') await endImageStatus(taskId, '❌');
          throw new Error(`delivery_failed:${result.failure_stage}`);
        }
        if (animationRun === envelope.runId) {
          if (result.final_status !== 'duplicate') await finishAnimation(result.provider_primitives.includes('video'));
        } else if (result.final_status !== 'duplicate' && envelope.origin !== 'media_completion') {
          void reactAfterDelivery(envelope.runId, port.sendReaction, api.logger);
          if (envelope.runId === runId && envelope.origin === 'external_user' && port.sendSavedSticker) {
            const choice = deliveryRuns.stickerChoice(runId, port.sessionKey);
            if (choice && choice.group === albumScope(port.sessionKey, port.conversationId) && mediaArtist(port.sessionKey, port.accountId, port.conversationId, groupRoundsEnabled)) {
              try {
                if (await choice.send(port.sendSavedSticker)) visible = true;
              } catch { api.logger.warn('amadeus optional sticker unavailable'); }
            }
          }
        }
        if (envelope.origin === 'media_completion' && imageTaskId(envelope.runId)) {
          const captionSource = deliveryRuns.captionSourceFor(envelope.runId) ?? 'none';
          const taskId = imageTaskId(envelope.runId);
          if (taskId && result.final_status !== 'duplicate') await endImageStatus(taskId, delegate || captionSource === 'native_completion' || (imageStatusPorts.get(taskId)?.theater && result.provider_primitives.includes('image')) ? '✅' : '❌');
          if (result.final_status === 'duplicate') api.logger.info(`amadeus image completion ${JSON.stringify({ event: 'image_completion_duplicate_ignored', run_id: envelope.runId, delivery_id: envelope.deliveryId, channel: envelope.channel })}`);
          api.logger.info(`amadeus image completion ${JSON.stringify({ event: captionSource === 'native_completion' ? 'image_completion_caption_ready' : 'image_completion_caption_fallback', run_id: envelope.runId, delivery_id: envelope.deliveryId, channel: envelope.channel, caption_source: captionSource, elapsed_ms: 0 })}`);
          api.logger.info(`amadeus image completion ${JSON.stringify({ event: 'image_completion_delivery_settled', run_id: envelope.runId, delivery_id: envelope.deliveryId, channel: envelope.channel, caption_source: captionSource })}`);
        }
      };
      completionPorts.set(port.sessionKey, { messageId: port.messageId, progressText, openMayuri: port.openMayuri, beginAnimationStatus, accountId: port.accountId, conversationId: port.conversationId, send: settleTyped, beginImageStatus: port.beginImageStatus, endImageStatus: port.endImageStatus, expiresAt: Date.now() + 30 * 60_000 });
      if (completionPorts.size > 1024) completionPorts.delete(completionPorts.keys().next().value!);
      return {
        playDuelSticker: (active: () => boolean) => playDuelSticker(api, stickerDuel, port, configFor(api).labLifeStateFile,
          () => !finalized && !port.inboundVoice && groupRoundsEnabled(port.conversationId) && active(), options.duelFetch),
        async resumeWhatsAppDelivery(envelope: DeliveryEnvelope, video?: string, delegatedVideo = false) {
          if (!validateDeliveryEnvelope(envelope) || envelope.channel !== 'whatsapp' || envelope.sessionKey !== port.sessionKey || envelope.origin === 'media_completion') throw new Error('invalid_recovery_envelope');
          if (delegatedVideo) {
            const delegate = await port.openMayuri?.('animation');
            if (!delegate?.sendVideo || !delegate.online()) throw Error('animation_delegate_unavailable');
            animationDelegate = delegate;
            animationRun = envelope.runId;
          }
          await settleTyped(restoreAnimation(envelope, video));
          port.delivered?.();
        },
        dispatcherOptions: {
          onReplyStart: () => port.start(),
          onSettled: () => { port.stop(); return { visibleReplySent: visible }; },
        },
        delivery: {
          observeMessageSent: true,
          durable: () => false,
          preparePayload: prepare,
          deliver: async (payload: unknown, info: { kind: string; amadeusIntent?: string }) => {
            if (info.kind !== 'final') return { visibleReplySent: false };
            if (taskReceipt) return { visibleReplySent: true };
            if (isResetStatusNotice(payload)) {
              ackResetByReaction();
              return { visibleReplySent: true };
            }
            // OpenClaw 2026.9.4 has a final delivery callback path that may
            // bypass preparePayload. Re-run the exact same typed preparation
            // here rather than letting raw model text reach a native sender.
            const candidate = await prepare(payload, info);
            if (candidate === null && (deliveryRuns.backgroundAnimation(runId) || duplicateArtwork(runId) || deliveryRuns.delegationFor(runId,port.sessionKey) || deliveryRuns.directArtFor(runId, port.sessionKey) || deliveryRuns.stickerFor(runId, port.sessionKey))) return { visibleReplySent: false };
            if (candidate === null && isWhatsAppDirectFallbackNotice('whatsapp', port.sessionKey, payload)) return { visibleReplySent: false };
            const row = candidate && typeof candidate === 'object' ? candidate as Record<string, unknown> : {};
            const envelope = (row.channelData as Record<string, unknown> | undefined)?.amadeusDelivery;
            if (!validateDeliveryEnvelope(envelope) || !deliveryRuns.owns(envelope) || envelope.sessionKey !== port.sessionKey || envelope.channel !== 'whatsapp') throw new Error('delivery_typed_payload_required');
            if (envelope.origin !== 'media_completion') port.checkpoint?.(envelope, info.amadeusIntent, animationCheckpoint(envelope));
            await settleTyped(envelope);
            if (envelope.origin !== 'media_completion') port.delivered?.();
            return { visibleReplySent: visible };
          },
          onError: () => api.logger.warn('amadeus delivery boundary failed closed'),
        },
        replyOptions: {
          disableBlockStreaming: true,
          onAgentRunStart: (id: string) => {
            if (finalized || deliveryRuns.stickerFor(runId, port.sessionKey) || deliveryRuns.delegationFor(runId, port.sessionKey) || deliveryRuns.directArtFor(runId, port.sessionKey)) return;
            runId = id;
            const actor = mediaArtist(port.sessionKey, port.accountId, port.conversationId, groupRoundsEnabled);
            delete artPlan.runId;
            if (actor && port.deferAnimation) {
              artPlan.runId = id;
              if (port.conversationId.endsWith('@g.us') && port.messageId)
                artPlan.groupMessage = { group: port.conversationId, messageId: port.messageId, sender: actor };
            }
            const round = !port.inboundVoice && actor && port.sendSavedSticker && port.conversationId.endsWith('@g.us')
              ? stickerDuel.turn(port.conversationId, port.messageId) : undefined;
            const duel = round?.account === port.accountId ? round.number : undefined;
            const request = port.inboundVoice ? port.artTranscript?.trim() : duel ? '斗图第' + duel + '回合。请用一张贴纸接招，自由发挥。对方本轮消息：' + (port.artRequest ?? '') : port.artRequest;
            deliveryRuns.start({ runId, sessionKey: port.sessionKey, channel: 'whatsapp', origin: port.inboundVoice ? 'inbound_voice' : 'external_user' }, {
              ...(request && port.messageId && port.conversationId.endsWith('@g.us') && actor
                ? { brief: { group: port.conversationId, messageId: port.messageId, sender: actor, request, ...(port.artQuoteId ? { quoteId: port.artQuoteId } : {}), ...(duel !== undefined ? { duel } : {}), ...(port.artOrders ? { orders: port.artOrders } : {}), ...(port.preferredArtist ? { preferred: port.preferredArtist } : {}), ...(port.artRecentContext?.length ? { recentContext: port.artRecentContext } : {}) } } : {}),
              bindSession: false, backgroundAnimation: Boolean(port.deferAnimation),
              ...(actor && port.deferAnimation ? { artPlan } : {}),
              ...(!port.inboundVoice && actor && port.sendSavedSticker ? { choice: new StickerChoice(configFor(api).labLifeStateFile, albumScope(port.sessionKey, port.conversationId), actor, duel) } : {}),
            });
            const brief = deliveryRuns.artBrief(runId,port.sessionKey);
            if (brief) {
              if (port.artAuthor) brief.author = port.artAuthor;
              bindSelection(brief, port.referenceImages);
              const original = inboundArtwork(port.sessionKey, brief.messageId, port.referenceImages);
              if (!brief.selection && original) brief.original = original;
              observeArtwork(brief);
            }
            if (port.referenceImages?.length) deliveryRuns.bindAnimationImages(runId, port.sessionKey, port.referenceImages);
          },
        },
        // A deliberate silent reply from the model (it judged the group chatter not addressed to her) is a finished turn,
        // not a missing reply: the host must not answer it with its canned "didn't catch that" fallback.
        finalize: (result: { observedReplyDelivery?: boolean }) => {
          if (deferred) return true;
          finalized = true;
          delete artPlan.runId;
          if (taskReceipt || duplicateArtwork(runId)) return true;
          const delegation = deliveryRuns.delegationFor(runId,port.sessionKey);
          const directArt = deliveryRuns.directArtFor(runId, port.sessionKey);
          const sticker = deliveryRuns.stickerFor(runId, port.sessionKey);
          if ((delegation || directArt || sticker) && !deliveryRuns.ownsArtPlan(runId, artPlan)) return true;
          if (delegation && port.deferAnimation) {
            deferred = true;
            port.deferAnimation(foregroundArt(deliverDelegation(api,port,runId,delegation,options))
              .catch(() => api.logger.warn('amadeus delegation receipt failed')));
            return true;
          }
          if (directArt && port.deferAnimation) {
            deferred = true;
            port.deferAnimation(foregroundArt(deliverDirectMayuriArt(api, port, runId, directArt, options))
              .catch(() => api.logger.warn('amadeus direct art receipt failed')));
            return true;
          }
          if (sticker && port.deferAnimation && mediaArtist(port.sessionKey, port.accountId, port.conversationId, groupRoundsEnabled)) {
            deferred = true;
            const request = inboundRequest({ channel: 'whatsapp', sessionKey: port.sessionKey,
              accountId: port.accountId, conversationId: port.conversationId }, Date.now());
            const id = runId;
            port.deferAnimation(runStickerOrder(port, sticker.action, () =>
              deliverSticker(api, port, id, sticker, options,
                request?.language === 'japanese' ? 'japanese' : 'chinese'))
              .catch(() => api.logger.warn('amadeus sticker receipt failed')));
            return true;
          }
          if (port.deferAnimation && deliveryRuns.backgroundAnimation(runId) && !deliveryRuns.agentFailed(runId)) {
            deferred = true;
            const id = runId;
            port.deferAnimation((async () => {
              try {
                const envelope = await deliveryRuns.prepare(id);
                if (!deliveryRuns.animationActive(id, port.sessionKey) || envelope.silent) return;
                port.checkpoint?.(envelope, undefined, animationCheckpoint(envelope), Boolean(animationDelegate));
                await settleTyped(envelope);
                port.delivered?.();
              } catch {
                api.logger.warn('amadeus animation background delivery failed');
              } finally {
                await finishAnimation(false);
              }
            })());
            return true;
          }
          if (animationRun) void finishAnimation(false);
          return visible || result.observedReplyDelivery === true || deliveryRuns.explicitSilenceFor(deliveryRuns.has(runId) ? runId : (deliveryRuns.runIdFor(port.sessionKey) ?? runId));
        },
      };
    },
  };
}
