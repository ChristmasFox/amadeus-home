import { runtimeState } from './runtime-state.js';
import { mediaArtist, drawingTheater, type AnimationStage, type DrawingTheater } from './drawing-theater.js';
import { animationFailures, type AnimationStatus } from './animation-status.js';
import { animationAgent } from './animation-assets.js';
import type { OpenClawPluginApi } from 'openclaw/plugin-sdk/core';
import { configFor } from './config.js';
import { resolveRegisteredImageModelInput, importGeneratedCompletionAssets, type CompletionImageInput, type GeneratedCompletionAttachment } from './image-assets.js';
import { fallbackMessage, createImageGenerationMessageEnricher, type ImageGenerationMessageKind, type ImageLifecycleMessageInput } from './image-generation-messages.js';
import { ImageGenerationLifecycleCoordinator } from './image-generation-lifecycle.js';
import { settleTelegramDelivery } from './telegram-runtime.js';
import { deliveryRuns } from './delivery-runs.js';
import { createTextDelivery, type DeliveryEnvelope } from './delivery-envelope.js';
import { deliverySettlementState as settlement } from './delivery-settlement.js';
import { taskIntro, type TaskIntro } from './task-intro.js';
import { boundedText, detectImageRequestLanguage, type ImageRequestLanguage } from './image-generation-context.js';
import type { DeliveryBoundaryOptions, ImageDelegate, ImageGenerationLifecycleInput, ImageTaskPort } from './delivery-boundary.js';

const TASK_ID = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/iu;
const SESSION_REQUEST_CONTEXT_TTL_MS = 5 * 60_000;
const TASK_REQUEST_CONTEXT_TTL_MS = 30 * 60_000;
const MAX_SESSION_REQUEST_CONTEXTS = 512;
const MAX_TASK_REQUEST_CONTEXTS = 1024;

function validLifecycleInput(value: ImageGenerationLifecycleInput): boolean {
  if (!value || typeof value !== 'object') return false;
  return typeof value.taskId === 'string' && TASK_ID.test(value.taskId)
    && typeof value.sessionKey === 'string' && value.sessionKey.length > 0 && value.sessionKey.length <= 512
    && typeof value.requesterAgentId === 'string' && value.requesterAgentId.length > 0 && value.requesterAgentId.length <= 128
    && (value.channel === 'whatsapp' || value.channel === 'telegram')
    && (value.accountId === undefined || (typeof value.accountId === 'string' && value.accountId.length <= 128))
    && typeof value.conversationId === 'string' && value.conversationId.length > 0 && value.conversationId.length <= 512
    && (value.threadId === undefined || (typeof value.threadId === 'string' && value.threadId.length <= 128)
      || (typeof value.threadId === 'number' && Number.isSafeInteger(value.threadId) && value.threadId >= 0))
    && (value.requestContext === undefined || typeof value.requestContext === 'string')
    && (value.modelId === undefined || /^(?:[a-z0-9_.-]+)\/[a-z0-9_.:-]+$/iu.test(value.modelId) && value.modelId.length <= 160)
    && (value.failureReason === undefined || ['safety_refusal', 'provider_unavailable', 'account_unavailable', 'invalid_request', 'unknown'].includes(value.failureReason));
}
function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value : undefined;
}

type TimedRequestContext = Readonly<{ value: string; language: ImageRequestLanguage; expiresAt: number }>;
function pruneRequestContexts(contexts: Map<string, TimedRequestContext>, maxEntries: number, now: number): void {
  for (const [key, value] of contexts) if (value.expiresAt <= now) contexts.delete(key);
  while (contexts.size > maxEntries) contexts.delete(contexts.keys().next().value!);
}
function storeRequestContext(contexts: Map<string, TimedRequestContext>, key: string, value: string, language: ImageRequestLanguage, ttlMs: number, maxEntries: number, now: number): void {
  pruneRequestContexts(contexts, maxEntries, now);
  contexts.delete(key);
  contexts.set(key, { value, language, expiresAt: now + ttlMs });
  pruneRequestContexts(contexts, maxEntries, now);
}
function readRequestContext(contexts: Map<string, TimedRequestContext>, key: string, now: number): TimedRequestContext | undefined {
  const value = contexts.get(key);
  if (!value) return undefined;
  if (value.expiresAt <= now) { contexts.delete(key); return undefined; }
  contexts.delete(key);
  contexts.set(key, value);
  return value;
}

export function imageTaskId(runId: string) {
  return deliveryRuns.mediaCompletionFor(runId)?.taskId ?? /^image_generate:([a-f0-9-]{36}):/iu.exec(runId)?.[1];
}

const { imageStatusPorts } = runtimeState;
export async function endImageStatus(taskId: string, emoji: string): Promise<void> {
  const port = imageStatusPorts.get(taskId);
  if (!port) return;
  void port.theater?.finish(emoji === '✅');
  imageStatusPorts.delete(taskId);
  if (port.expiresAt < Date.now()) return;
  try {
    if (port.delegate?.online()) await port.delegate.react(emoji);
    else await port.endImageStatus?.(emoji);
  } catch { /* reaction failure does not change delivery */ }
}

export function createImageDelivery(
  api: OpenClawPluginApi,
  options: DeliveryBoundaryOptions,
  groupRoundsEnabled: (groupId: string) => boolean,
) {
  const lifecycleMessageEnricher = options.lifecycleMessageEnricher ?? createImageGenerationMessageEnricher(api);
  const lifecycle = new ImageGenerationLifecycleCoordinator(1024);
  // OpenClaw registers this plugin once per plugin registry (gateway, worker,
  // restart-safe recovery, ...). The WhatsApp plan is created through the
  // latest global boundary while a completion hook may run in an older
  // registration, so the per-session completion routes must be process-wide.
  const completionPorts = runtimeState.completionPorts;
  const lifecycleMessages = new Map<string, Promise<string>>();
  const sessionRequestContexts = new Map<string, TimedRequestContext>();
  const conversationRequestContexts = new Map<string, TimedRequestContext>();
  const taskRequestContexts = new Map<string, TimedRequestContext>();
  const conversationRequestContextKey = (channel: string, accountId: string | undefined, conversationId: string): string =>
    `${channel}\u0000${accountId ?? ''}\u0000${conversationId}`;

  // Keep only a short, bounded snapshot of the actual inbound user text. The
  // model-produced image prompt remains separate context; neither can affect
  // runtime-owned task identity or delivery routing.
  api.on('before_dispatch', (event, hookContext) => {
    const sessionKey = text(hookContext.sessionKey ?? event.sessionKey);
    const channel = text(hookContext.channelId ?? event.channel);
    if (!sessionKey || (channel !== 'whatsapp' && channel !== 'telegram')) return;
    const accountId = text(hookContext.accountId);
    const conversationId = text(hookContext.conversationId);
    const sessionContextKey = `${channel}:${sessionKey}`;
    const conversationContextKey = conversationId ? conversationRequestContextKey(channel, accountId, conversationId) : undefined;
    // `body` can be present but blank while normalized `content` still carries
    // the inbound user text. Choose the first non-empty string, not the first
    // non-null field, so request-language capture remains useful for DMs.
    const originalRequest = boundedText(text(event.body) ?? text(event.content), 300);
    if (!originalRequest) {
      sessionRequestContexts.delete(sessionContextKey);
      if (conversationContextKey) conversationRequestContexts.delete(conversationContextKey);
      return;
    }
    const language = detectImageRequestLanguage(originalRequest);
    storeRequestContext(sessionRequestContexts, sessionContextKey, originalRequest, language, SESSION_REQUEST_CONTEXT_TTL_MS, MAX_SESSION_REQUEST_CONTEXTS, Date.now());
    if (conversationContextKey) storeRequestContext(conversationRequestContexts, conversationContextKey, originalRequest, language, SESSION_REQUEST_CONTEXT_TTL_MS, MAX_SESSION_REQUEST_CONTEXTS, Date.now());
  });

  const inboundRequest = (input: Pick<ImageGenerationLifecycleInput, 'channel' | 'sessionKey' | 'accountId' | 'conversationId'>, now: number) => {
    const sessionRequest = readRequestContext(sessionRequestContexts, `${input.channel}:${input.sessionKey}`, now);
    const conversationRequest = input.conversationId
      ? readRequestContext(conversationRequestContexts, conversationRequestContextKey(input.channel, input.accountId, input.conversationId), now)
      : undefined;
    return !sessionRequest ? conversationRequest
      : !conversationRequest || sessionRequest.expiresAt >= conversationRequest.expiresAt ? sessionRequest : conversationRequest;
  };
  const lifecycleRequestContext = (input: ImageGenerationLifecycleInput): Readonly<{ requestContext?: string; requestLanguage: ImageRequestLanguage }> => {
    const now = Date.now();
    const existing = readRequestContext(taskRequestContexts, input.taskId, now);
    if (existing) return { requestContext: existing.value, requestLanguage: existing.language };
    const originalRequest = inboundRequest(input, now);
    const imagePrompt = boundedText(input.requestContext, 120);
    const combined = originalRequest && imagePrompt
      ? `Original user request: ${originalRequest.value} | Image prompt: ${imagePrompt}`
      : originalRequest?.value ?? imagePrompt;
    const requestContext = boundedText(combined, 480);
    // Language identity comes only from runtime-captured inbound text. A model
    // may translate taskLabel for image quality; that prompt is context, not a
    // reliable signal of the user's reply language.
    const requestLanguage = originalRequest?.language === 'japanese' ? 'japanese' : 'chinese';
    if (requestContext) storeRequestContext(taskRequestContexts, input.taskId, requestContext, requestLanguage, TASK_REQUEST_CONTEXT_TTL_MS, MAX_TASK_REQUEST_CONTEXTS, now);
    return { ...(requestContext ? { requestContext } : {}), requestLanguage };
  };

  const lifecycleSemanticInput = (input: ImageGenerationLifecycleInput, kind: ImageGenerationMessageKind): ImageLifecycleMessageInput => ({
    kind, taskId: input.taskId, agentId: input.requesterAgentId, sessionKey: input.sessionKey, channel: input.channel,
    ...(input.failureReason ? { failureReason: input.failureReason } : {}),
    ...lifecycleRequestContext(input),
  });
  const rememberLifecycleMessage = (input: ImageGenerationLifecycleInput): Promise<string> => {
    const key = `${input.taskId}:failed`;
    let pending = lifecycleMessages.get(key);
    if (!pending) {
      pending = lifecycleMessageEnricher(lifecycleSemanticInput(input, 'failed'));
      lifecycleMessages.set(key, pending);
      if (lifecycleMessages.size > 2048) lifecycleMessages.delete(lifecycleMessages.keys().next().value!);
    }
    return pending;
  };
  const lifecycleEnvelope = (input: ImageGenerationLifecycleInput, kind: 'accepted' | 'failed', message: string): DeliveryEnvelope => {
    const key = `image-generation:${input.taskId}:${kind}`;
    return createTextDelivery({
      runId: key, deliveryId: key, sessionKey: input.sessionKey, channel: input.channel, origin: 'media_completion',
    }, message, { source: 'image_generation_lifecycle' });
  };
  const sendLifecycleNotice = async (input: ImageGenerationLifecycleInput, kind: 'accepted' | 'failed', message: string, theater?: DrawingTheater): Promise<void> => {
    const envelope = lifecycleEnvelope(input, kind, message);
    if (input.channel === 'whatsapp') {
      const entry = imageStatusPorts.get(input.taskId) ?? completionPorts.get(input.sessionKey);
      if (!entry || entry.expiresAt < Date.now() || !input.conversationId
        || (input.accountId && entry.accountId !== input.accountId) || entry.conversationId !== input.conversationId) throw new Error('image_lifecycle_route_unavailable');
      await entry.send(envelope, undefined, theater);
      return;
    }
    if (!input.conversationId) throw new Error('image_lifecycle_route_unavailable');
    await settleTelegramDelivery(api, envelope, {
      ...(input.accountId ? { accountId: input.accountId } : {}), conversationId: input.conversationId!,
      ...(input.threadId !== undefined ? { threadId: input.threadId } : {}),
    });
  };

  const hooks = {
    async animationNotice(runId: string, sessionKey: string, kind: ImageGenerationMessageKind, subject: string, animationStatus?: AnimationStatus, queue?: Promise<void>, intro: TaskIntro & { deliverAs?: 'self' | 'mayuri' } = {},
      subscribe?: (update: (stage: AnimationStage) => void) => void): Promise<string> {
      const agentId = animationAgent(sessionKey);
      const port = completionPorts.get(sessionKey);
      const active = () => deliveryRuns.runIdFor(sessionKey) === runId && !deliveryRuns.agentFailed(runId)
        && completionPorts.get(sessionKey) === port && port && port.expiresAt > Date.now();
      if (!agentId || !port || !active()) return '';
      const input: ImageGenerationLifecycleInput = {
        taskId: 'animation-' + runId, requesterAgentId: agentId, channel: 'whatsapp', sessionKey,
        accountId: port.accountId, conversationId: port.conversationId, requestContext: subject,
      };
      const actor = mediaArtist(sessionKey, port.accountId, port.conversationId, groupRoundsEnabled);
      let delegate: ImageDelegate | undefined;
      if (kind === 'accepted' && intro.deliverAs === 'mayuri' && (actor === 'main' || actor === 'okabe') && port.conversationId.endsWith('@g.us')) {
        const candidate = await port.openMayuri?.('animation').catch(() => undefined);
        if (candidate?.online() && candidate.sendVideo) delegate = candidate;
      }
      if (kind === 'accepted') await port.beginAnimationStatus?.(runId, delegate);
      if (!active()) return '';
      if (actor && kind === 'failed') return animationStatus && animationStatus !== 'queued' ? animationFailures[animationStatus] : '';
      const theater = actor ? drawingTheater(taskIntro(intro), delegate ? 'mayuri' : actor, 'animation', event => api.logger.info('amadeus theater ' + event), queue) : undefined;
      const message = theater ? theater.ack || theater.first : await lifecycleMessageEnricher({ ...lifecycleSemanticInput(input, kind), medium: 'animation', ...(animationStatus ? { animationStatus } : {}) });
      if (!message || !active()) return '';
      if (kind === 'accepted') await port.send(lifecycleEnvelope(input, kind, message), undefined, theater);
      if (theater && subscribe) {
        // The renderer may resume before the receipt's queue clock starts.
        const listen = () => subscribe(stage => theater.progress({ stage }));
        if (queue) void queue.then(listen, () => {});
        else listen();
      }
      return message;
    },
    async acceptImageGeneration(input: ImageGenerationLifecycleInput): Promise<void> {
      if (!validLifecycleInput(input)) return;
      // A failed acknowledgement is observable but cannot escape into the
      // already-scheduled OpenClaw background generation.
      try {
        await lifecycle.accepted(input.taskId, async () => {
          if (input.channel === 'whatsapp') {
            const port = completionPorts.get(input.sessionKey);
            if (port && port.expiresAt > Date.now() && port.conversationId === input.conversationId && (!input.accountId || port.accountId === input.accountId)) {
              const task: ImageTaskPort = { ...port, sessionKey: input.sessionKey };
              imageStatusPorts.set(input.taskId, task);
              if (imageStatusPorts.size > 1024) {
                const oldest = imageStatusPorts.keys().next().value!;
                imageStatusPorts.get(oldest)?.theater?.cancel();
                imageStatusPorts.delete(oldest);
              }
              const account = input.requesterAgentId === 'main' ? 'secondary' : input.requesterAgentId === 'okabe' ? 'okabe' : undefined;
              const base = `agent:${input.requesterAgentId}:whatsapp:group:${port.conversationId}`;
              if (input.deliverAs === 'mayuri' && account && port.accountId === account &&
                  (input.sessionKey === base || input.sessionKey === base + ':thread:whatsapp-account-' + account) &&
                  groupRoundsEnabled(port.conversationId)) {
                const delegate = await port.openMayuri?.('image').catch(() => undefined);
                if (delegate?.online()) {
                  task.delegate = delegate;
                  task.mayuriSessionKey = `agent:mayuri:whatsapp:group:${port.conversationId}:thread:whatsapp-account-mayuri`;
                }
              }
              try {
                if (task.delegate) {
                  // Clear the delegator's transient tool reaction through the serialized status controller.
                  await port.beginImageStatus?.('').catch(() => undefined);
                  await task.delegate.react('🎨');
                } else await port.beginImageStatus?.();
              } catch { /* reaction failure does not cancel generation */ }
            }
          }
          const task = imageStatusPorts.get(input.taskId);
          const actor = task && mediaArtist(task.sessionKey, task.accountId, task.conversationId, groupRoundsEnabled);
          const intro = taskIntro(input);
          if (task && actor && actor === input.requesterAgentId) {
            const unavailable = input.deliverAs === 'mayuri' && !task.delegate && actor !== 'mayuri';
            task.theater = drawingTheater(unavailable ? '' : intro, task.delegate ? 'mayuri' : actor, 'image',
              event => api.logger.info('amadeus theater ' + event));
          }
          const theater = task?.theater;
          const message = theater ? theater.ack || theater.first : await lifecycleMessageEnricher({
            ...lifecycleSemanticInput(input, 'accepted'),
            ...(task?.delegate ? { delegated: true } : {}),
          });
          await sendLifecycleNotice(input, 'accepted', message, theater);
          theater?.progress({ stage: 'drawing' });
        });
      } catch {
        api.logger.warn(`amadeus image lifecycle ${JSON.stringify({ task_id: input.taskId, stage: 'accepted', final_status: 'notification_failed' })}`);
      }
    },
    async failImageGeneration(input: ImageGenerationLifecycleInput): Promise<void> {
      if (!validLifecycleInput(input)) throw new Error('image_lifecycle_identity_invalid');
      const failed = await lifecycle.failed(input.taskId, async () => {
        try {
          const message = imageStatusPorts.get(input.taskId)?.theater
            ? fallbackMessage(lifecycleRequestContext(input).requestLanguage, lifecycleSemanticInput(input, 'failed'))
            : await rememberLifecycleMessage(input);
          await sendLifecycleNotice(input, 'failed', message);
        } finally { await endImageStatus(input.taskId, '❌'); }
      });
      if (failed) { await endImageStatus(input.taskId, '❌'); taskRequestContexts.delete(input.taskId); }
    },
    async settleWhatsAppCompletion(envelope: DeliveryEnvelope): Promise<void> {
      if (!deliveryRuns.owns(envelope) || envelope.origin !== 'media_completion' || envelope.channel !== 'whatsapp') throw new Error('image_completion_envelope_invalid');
      const id = imageTaskId(envelope.runId);
      const task = id && imageStatusPorts.get(id);
      if (task) {
        if (task.expiresAt < Date.now() || (task.sessionKey !== envelope.sessionKey && task.mayuriSessionKey !== envelope.sessionKey)) {
          throw new Error('image_completion_route_mismatch');
        }
        return task.send(envelope, task.delegate);
      }
      const entry = completionPorts.get(envelope.sessionKey);
      if (!entry || entry.expiresAt < Date.now()) throw new Error('image_completion_route_missing');
      await entry.send(envelope);
    },
    async completeImageGeneration(input: ImageGenerationLifecycleInput & { attachments: readonly GeneratedCompletionAttachment[] }): Promise<{ completionImages?: readonly CompletionImageInput[]; mayuriSessionKey?: string }> {
      if (!validLifecycleInput(input)) throw new Error('image_completion_identity_invalid');
      let completionImages: readonly CompletionImageInput[] | undefined;
      let completed: boolean;
      try {
        completed = await lifecycle.succeeded(input.taskId, async () => {
          await lifecycle.artifacts(input.taskId, async () => {
            const requestContext = lifecycleRequestContext(input);
            const parts = await importGeneratedCompletionAssets(api, input.attachments, {
              taskId: input.taskId, agentId: input.requesterAgentId, sessionKey: input.sessionKey, channel: input.channel,
              ...requestContext,
            });
            const task = imageStatusPorts.get(input.taskId);
            if (task?.sessionKey === input.sessionKey && task.conversationId === input.conversationId)
              task.theater?.progress({ stage: 'drawn' });
            const config = configFor(api);
            try {
              completionImages = await Promise.all(parts.map((part) => resolveRegisteredImageModelInput(config, part)));
            } catch {
              completionImages = undefined;
            }
            deliveryRuns.registerMediaCompletion({
              taskId: input.taskId,
              ...(input.modelId ? { modelId: input.modelId } : {}),
              // OpenClaw's native completion handoff uses the tool-qualified
              // child session key as provenance. Keep this exact runtime-owned
              // identity so unrelated inter-session messages cannot claim the
              // generated asset.
              sourceSessionKey: `image_generate:${input.taskId}`,
              parts: Promise.resolve(parts),
              expiresAt: Date.now() + 5 * 60_000,
            });
            api.logger.info(`amadeus image completion ${JSON.stringify({ event: 'image_completion_asset_claimed', task_id: input.taskId, channel: input.channel, asset_count: parts.length, model_image_context: Boolean(completionImages) })}`);
            return parts;
          });
        });
      } catch (error) {
        await endImageStatus(input.taskId, '❌');
        throw error;
      }
      if (!completed) { await endImageStatus(input.taskId, '❌'); throw new Error('image_generation_terminal_failed'); }
      const task = imageStatusPorts.get(input.taskId);
      if (task?.delegate && task.sessionKey === input.sessionKey && task.conversationId === input.conversationId) {
        if (task.delegate.online() && task.mayuriSessionKey) {
          return { ...(completionImages ? { completionImages } : {}), mayuriSessionKey: task.mayuriSessionKey };
        }
        delete task.delegate;
        delete task.mayuriSessionKey;
        try { await task.endImageStatus?.('🎨'); } catch { /* creator takes over */ }
      }
      return completionImages ? { completionImages } : {};
    },
    async finishImageGeneration(input: ImageGenerationLifecycleInput): Promise<void> {
      if (!validLifecycleInput(input)) throw new Error('image_completion_identity_invalid');
      const runId = `image_generate:${input.taskId}:typed-completion`;
      if (deliveryRuns.isMediaCompletionSettled(input.taskId)) {
        api.logger.info(`amadeus image completion ${JSON.stringify({ event: 'image_completion_duplicate_ignored', task_id: input.taskId, delivery_id: `image-completion:${input.taskId}` })}`);
        taskRequestContexts.delete(input.taskId);
        deliveryRuns.releaseMediaCompletion(runId);
        return;
      }
      if (!deliveryRuns.has(runId)) deliveryRuns.start({ runId, sessionKey: input.sessionKey, channel: input.channel, origin: 'media_completion', deliveryId: `image-completion:${input.taskId}` }, { bindSession: false });
      if (!deliveryRuns.mediaCompletionFor(runId)) deliveryRuns.claimMediaCompletion(runId, `image_generate:${input.taskId}`);
      const envelope = await deliveryRuns.prepareToolOnly(runId);
      if (settlement.settled.has(envelope.deliveryId)) {
        api.logger.info(`amadeus image completion ${JSON.stringify({ event: 'image_completion_duplicate_ignored', task_id: input.taskId, delivery_id: envelope.deliveryId })}`);
        taskRequestContexts.delete(input.taskId);
        deliveryRuns.releaseMediaCompletion(runId);
        return;
      }
      api.logger.info(`amadeus image completion ${JSON.stringify({ event: 'image_completion_caption_fallback', task_id: input.taskId, channel: input.channel, caption_source: 'none', fallback_reason: 'native_completion_unavailable' })}`);
      if (input.channel === 'whatsapp') {
        try { await hooks.settleWhatsAppCompletion(envelope); }
        finally { await endImageStatus(input.taskId, '❌'); }
      }
      else await settleTelegramDelivery(api, envelope, { ...(input.accountId ? { accountId: input.accountId } : {}), conversationId: input.conversationId!, ...(input.threadId !== undefined ? { threadId: input.threadId } : {}) });
      deliveryRuns.markMediaCompletionSettled(input.taskId);
      taskRequestContexts.delete(input.taskId);
      deliveryRuns.releaseMediaCompletion(runId);
      api.logger.info(`amadeus image completion ${JSON.stringify({ event: 'image_completion_delivery_settled', task_id: input.taskId, delivery_id: envelope.deliveryId, caption_source: 'none' })}`);
    },
  };
  return { hooks, inboundRequest };
}
