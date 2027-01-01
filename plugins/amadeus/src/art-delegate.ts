import { record } from './intent/structured.js';
import { runtimeState } from './runtime-state.js';
import { artFailureText, cappedStickerOrder } from './art-failure.js';
import { animationFailure, animationFailures } from './animation-status.js';
import { classifyImageGenerationFailure } from '../../../integrations/openclaw/delivery-boundary/image-failure.mjs';
import { fallbackMessage } from './image-generation-messages.js';
import { bindArtwork, rememberArt, trackNativeArt } from './art-history.js';
import { createHash } from 'node:crypto';
import type { OpenClawPluginApi } from 'openclaw/plugin-sdk/core';
import { textResult } from 'openclaw/plugin-sdk/tool-results';
import { Type } from 'typebox';
import { askMayuri, registerArtWorker, SubmissionFailure, type ArtReference, type Work } from './art-worker.js';
import { deliveryRuns } from './delivery-runs.js';
import { bindArtCall, executeArtCall, notQueued } from './art-call.js';
import { drawingTheater, labArtist } from './drawing-theater.js';
import type { DeliveryBoundaryOptions, ImageDelegate, WhatsAppDeliveryPort } from './delivery-boundary.js';
import { configFor } from './config.js';
import { StickerAlbum } from './sticker-album.js';
import { deliverSticker, artworkCaption, listStickers, resolveSticker, workshopHandoff, startStickerReceipt, stickerArtist, StickerFailure } from './sticker.js';
import { generateGif, imageType, readReference } from './native-gif.js';
import { renderAnimation } from './animation.js';
import { artworkSize } from './image-generation-policy.js';
import { imageReferencePrompt, imageAssetAttachment, importImageBytes } from './image-assets.js';
import { singleImageReceipt, taskIntro } from './task-intro.js';
import { MAX_ART_PROMPT, validArtPrompt, type ArtBrief, type ArtOrderState, type Delegation } from './mayuri-art.js';

const name = 'amadeus_delegate';
const parameters = Type.Object(
  {
    to: Type.Literal('mayuri'),
    task: Type.Union([Type.Literal('image'), Type.Literal('animation'), Type.Literal('sticker')]),
    stickerKind: Type.Optional(Type.Union([Type.Literal('static'), Type.Literal('animated')], {
      description: '贴纸委托的动静类型。动态贴纸新增和修改配字也选 animated。',
    })),
    requestedCount: Type.Optional(Type.Integer({
      minimum: 1, maximum: Number.MAX_SAFE_INTEGER, description: '贴纸或图片按用户指定的原始张数填写，超过单次上限也照填并接单。',
    })),
    receiptText: Type.String({
      minLength: 1,
      maxLength: 120,
      description: '按你的性格自然提到真由理接手。续作时带上已知主题和数量，别 @，别替她设计。',
    }),
  },
  { additionalProperties: false },
);

function order(params: Record<string, unknown>): Delegation | undefined {
  const { to, task, requestedCount, stickerKind } = params;
  if (stickerKind !== undefined && stickerKind !== 'static' && stickerKind !== 'animated') return;
  if (requestedCount !== undefined && (typeof requestedCount !== 'number' || !Number.isSafeInteger(requestedCount) || requestedCount < 1)) return;
  const receiptText = taskIntro(params);
  if (
    to === 'mayuri' &&
    (task === 'image' || task === 'animation' || task === 'sticker') &&
    receiptText &&
    Object.keys(params).every((key) => Object.hasOwn(parameters.properties, key))
  )
    return {
      task, receiptText,
      ...(task === 'sticker' && stickerKind ? { stickerKind } : {}),
      ...(task !== 'animation' && requestedCount ? { requestedCount } : {}),
    };
}

// All accounts observe the same provider message ID, even with distinct agent runs.
export type ArtTurn = { actors: Set<string>; owner?: string };
const turns = runtimeState.artTurns;
const stickerOnly = new WeakSet<ArtBrief>();
const duplicates = new Set<string>();
export function duplicateArtwork(id: string) {
  return duplicates.has(id);
}
type ArtMessage = Pick<ArtBrief, 'group' | 'messageId' | 'sender' | 'preferred'>;
export function observeArtwork(brief: ArtMessage) {
  const key = JSON.stringify([brief.group, brief.messageId]);
  const current = turns.get(key);
  if (current) {
    current.actors.add(brief.sender);
    return current;
  }
  const turn: ArtTurn = { actors: new Set([brief.sender]) };
  turns.set(key, turn);
  setTimeout(() => turns.delete(key), 1800000).unref();
  return turn;
}

function taken(brief: ArtMessage, id: string) {
  const turn = observeArtwork(brief);
  if (!turn.owner && !(brief.preferred && brief.preferred !== brief.sender && turn.actors.has(brief.preferred))) return false;
  if (turn.owner !== id && !deliveryRuns.stickerFor(id) && !deliveryRuns.delegationFor(id) && !deliveryRuns.directArtFor(id)) {
    duplicates.add(id);
    setTimeout(() => duplicates.delete(id), 1800000).unref();
  }
  return true;
}

export function registerArtDelegate(api: OpenClawPluginApi, enabled: (group: string) => boolean) {
  registerArtWorker(api);
  function allowed(session: string) {
    const match = /^agent:(main|okabe):whatsapp:group:([0-9-]+@g\.us)(?::|$)/u.exec(session);
    return match && labArtist(session, match[1] === 'main' ? 'secondary' : 'okabe', match[2]!) && enabled(match[2]!);
  }
  api.registerTool(
    (ctx) =>
      !ctx.sessionKey || !allowed(ctx.sessionKey)
        ? null
        : {
            name,
            label: '委托真由理',
            parameters,
            catalogMode: 'direct-only',
            description:
              '群聊内部委托。新作只需文字描述即可委托，不必索图。贴纸含动态贴图、配文、改字和转换选 sticker，图片选 image，动画选 animation。自动传递本条原话和附件。只调用一次。',
            async execute(id, raw, signal) {
              return executeArtCall(name, ctx.sessionKey!, id, raw, signal) ?? notQueued();
            },
          },
    { name },
  );
  const mediaTools: [string, ...string[]] = [name, 'amadeus_sticker', 'image_generate', 'amadeus_animation'];
  api.on(
    'before_tool_call',
    (event, ctx) => {
      const wrapped = event.toolName === 'tool_call' && ['image_generate', 'amadeus_animation'].includes(String(event.params.id));
      if (!wrapped && !mediaTools.includes(event.toolName)) return;
      if (event.toolName === 'image_generate' && event.params.action && event.params.action !== 'generate') return;
      const id = event.runId ?? ctx.runId;
      const session = ctx.sessionKey;
      const brief = id && session ? deliveryRuns.artBrief(id, session) : undefined;
      const block = (blockReason: string) => ({ block: true, blockReason });
      if (event.toolName === name && (!session || !allowed(session) || !brief || !order(event.params)))
        return block('需要本群用户的原始消息和有效的委托参数。');
      if (!id || !session) return event.toolName === 'amadeus_sticker' ? block('本次调用缺少会话，未接单。') : undefined;
      if (!brief && event.toolName !== 'amadeus_sticker') return;
      if (deliveryRuns.runIdFor(session) !== id) return block('这次请求已结束。');
      if (brief?.selection?.mode === 'clarify') return block('请先问清要用哪一版或请对方补充缺失的素材。');
      const sticker = event.toolName === 'amadeus_sticker';
      const plan = deliveryRuns.artPlanFor(id, session);
      let message: ArtMessage | undefined = brief;
      let handoff: Delegation | undefined;
      if (sticker) {
        const command = event.params.command;
        const chat = brief?.sender === 'mayuri' && brief.duel === undefined && workshopHandoff(session);
        if (!stickerArtist(session, enabled)) return block('当前会话不能使用贴纸工坊。');
        if (chat && record(command) && command.action === 'workshop' && Object.keys(event.params).length === 1) {
          const { action, ...fields } = command;
          if (!('to' in fields || 'task' in fields)) handoff = order({ ...fields, to: 'mayuri', task: 'sticker' });
          if (!handoff) return block('请核对贴纸数量、格式和接单话。');
        } else {
          const { input, error, empty } = resolveSticker(event.params, session, id);
          if (chat && input && ['create', 'edit', 'animate'].includes(input.action))
            return block('请用 workshop 交给工坊设计，不填写单张创作参数。');
          if (empty !== undefined || input?.action === 'list') message = undefined;
          else if (!brief?.duel) {
            if (input?.action === 'save' || input?.action === 'send') message = undefined;
            else if (input?.action === 'fresh') message = plan?.groupMessage;
            else if (allowed(session)) {
              if (brief) stickerOnly.add(brief);
              return block('群内贴纸只由真由理制作，请调用 amadeus_delegate，task 填 sticker。');
            } else message ??= plan?.groupMessage;
          }
          if (error) return block(error);
          if (brief?.duel && input?.action === 'create') {
            const hint = deliveryRuns.stickerChoice(id, session)?.reuseHint();
            if (hint) return block(hint);
          }
        }
      } else if (brief?.duel !== undefined) {
        if (!brief.duel) return block('斗图已结束。');
        const hint = deliveryRuns.stickerChoice(id, session)?.reuseHint();
        if (hint) return block(hint);
        if (event.toolName !== name || event.params.task !== 'sticker')
          return block('本轮只能发一张候选贴纸，或由真由理原创一张贴纸接招。');
      }
      if (!sticker && brief && stickerOnly.has(brief) && (event.toolName !== name || event.params.task !== 'sticker'))
        return block('群内贴纸只由真由理制作，请调用 amadeus_delegate，task 填 sticker，不能改用普通生图或动画。');
      // The nested tool hook owns the actual claim.
      if (wrapped) return;
      if (allowed(session) && event.params.deliverAs === 'mayuri')
        return block('请只调用 amadeus_delegate 委托真由理。');
      if (duplicateArtwork(id) || (message && taken(message, id))) return block('同伴已在处理，静默结束，不重试。');
      if (!sticker && event.toolName !== name) {
        if (message) observeArtwork(message).owner = id;
        return;
      }
      const callId = event.toolCallId ?? ctx.toolCallId;
      if ((ctx.runId && ctx.runId !== id) || (ctx.toolCallId && ctx.toolCallId !== callId))
        return block('调用与当前请求不匹配，未接单。');
      if (!plan || !bindArtCall(event.toolName, session, callId, event.params, params => {
        if (deliveryRuns.artPlanFor(id, session) !== plan || deliveryRuns.artBrief(id, session) !== brief) return;
        if (duplicateArtwork(id) || (message && taken(message, id))) return textResult('同伴已在处理，静默结束，不重试。', { status: 'duplicate' });
        if (handoff) {
          if (!stickerArtist(session, enabled) || !deliveryRuns.claimDirectArt(id, session, handoff)) return;
        } else if (sticker) {
          if (!stickerArtist(session, enabled)) return;
          const { input, empty } = resolveSticker(params, session, id);
          if (empty !== undefined) return textResult(empty, { status: 'empty' });
          if (!input) return;
          if (input.action === 'list') return listStickers(api, session, id);
          if (!deliveryRuns.claimSticker(id, session, input)) return;
        } else {
          const request = order(params);
          if (!allowed(session) || !request || !brief || (stickerOnly.has(brief) && request.task !== 'sticker')
              || !deliveryRuns.delegate(id, session, request)) return;
        }
        if (message) observeArtwork(message).owner = id;
        return textResult(sticker ? '已提交给贴纸工坊，由系统负责回执和投递。结束本轮，不重复调用。'
          : '已转交委托，尚未确认制作或送达。系统负责回执，静默结束本轮。', { status: 'queued' });
      })) return block('这次请求无法关联到有效的投递任务，未接单。');
    },
    { priority: 100, matcher: [...mediaTools, 'tool_call'] },
  );
  api.on(
    'after_tool_call',
    (event, ctx) => {
      const id = event.runId ?? ctx.runId;
      if (event.error || !id || !ctx.sessionKey || (event.toolName !== 'image_generate' && event.toolName !== 'amadeus_animation')) return;
      const brief = deliveryRuns.artBrief(id, ctx.sessionKey);
      if (!brief || observeArtwork(brief).owner !== id) return;
      if (event.toolName === 'amadeus_animation') return trackNativeArt(brief, 'animation', id, event.params);
      const details = (event.result as { details?: { taskId?: string; status?: string } } | undefined)?.details;
      if (details?.status === 'started' && typeof details.taskId === 'string') trackNativeArt(brief, 'image', details.taskId, event.params);
    },
    { matcher: ['image_generate', 'amadeus_animation'] },
  );
}

function verbatimFallbackWork(request: Delegation, brief: ArtBrief): Work | undefined {
  const cleaned = brief.request
    .replace(/\p{C}/gu, (ch) => (ch === '\n' || ch === '\r' || ch === '\t' || ch === '\u200d' ? ch : ''))
    .trim();
  const prompt = [...cleaned].slice(0, MAX_ART_PROMPT).join('').trim();
  if (!validArtPrompt(prompt)) return undefined;
  if (request.task === 'sticker') {
    const desc = [...prompt.replace(/[\p{C}\s]+/gu, ' ').trim()].slice(0, 60).join('').trim() || '原创贴纸';
    return {
      action: 'sticker',
      input: {
        action: request.stickerKind === 'animated' ? 'animate' : 'create',
        prompt,
        quality: 'auto',
        referenceMode: 'none',
        description: desc,
      },
    };
  }
  if (request.task === 'image') {
    return {
      action: 'image',
      prompt,
      quality: 'auto',
      referenceMode: 'none',
      size: '',
      aspectRatio: '',
      resolution: '',
      requestedCount: request.requestedCount ?? 1,
    };
  }
  return {
    action: 'animation',
    prompt,
    quality: 'auto',
    referenceMode: 'none',
    size: '',
    aspectRatio: '',
    resolution: '',
    seconds: 5,
    loop: true,
  };
}

function directMayuriSender(port: WhatsAppDeliveryPort): ImageDelegate {
  return {
    online: () => true,
    react: (emoji) =>
      emoji === '🎨' || emoji === '✂️' ? port.beginImageStatus?.(emoji) : port.endImageStatus?.(emoji),
    sendArtistText: (line) => port.sendText(line, false, undefined, 'art_handoff'),
    sendImage: (asset, caption, batch) => port.sendImage(asset, caption, batch),
    ...(port.sendVideo ? { sendVideo: (asset) => port.sendVideo!(asset) } : {}),
    ...(port.sendSticker ? { sendSticker: (bytes, caption) => port.sendSticker!(bytes, caption) } : {}),
    ...(port.sendStickerPack ? { sendStickerPack: (pack) => port.sendStickerPack!(pack) } : {}),
  };
}

export async function deliverDelegation(
  api: OpenClawPluginApi,
  port: WhatsAppDeliveryPort,
  runId: string,
  request: Delegation,
  options: DeliveryBoundaryOptions,
) {
  return runMayuriOrder(api, port, runId, request, options, false);
}

export async function deliverDirectMayuriArt(
  api: OpenClawPluginApi,
  port: WhatsAppDeliveryPort,
  runId: string,
  request: Delegation,
  options: DeliveryBoundaryOptions,
) {
  return runMayuriOrder(api, port, runId, request, options, true);
}

async function runMayuriOrder(
  api: OpenClawPluginApi,
  port: WhatsAppDeliveryPort,
  runId: string,
  request: Delegation,
  options: DeliveryBoundaryOptions,
  directSelf: boolean,
) {
  const session = port.sessionKey;
  const brief = deliveryRuns.artBrief(runId, session);
  const active = () =>
    directSelf
      ? deliveryRuns.directArtFor(runId, session) === request
      : deliveryRuns.delegationFor(runId, session) === request;
  if (!brief || !active()) return;
  const record = (status: ArtOrderState) => {
    try { brief.orders?.record(request.task, status); }
    catch { api.logger.warn('amadeus art order history unavailable'); }
    api.logger.info('amadeus delegation ' + request.task + ' ' + status);
  };
  record('working');
  let outcome: ArtOrderState = 'failed';
  let sender: ImageDelegate | undefined;
  let theater: ReturnType<typeof drawingTheater> | undefined;
  let sticker: ReturnType<typeof startStickerReceipt> | undefined;
  let success = false;
  let failure = directSelf ? '制作准备时中断，尚未开始制作。' : '未能联系上真由理，委托尚未交接。';
  let accepted = false;
  let clarificationAttempted = false;
  let cap = request.task === 'sticker' ? cappedStickerOrder(request.requestedCount,
    request.stickerKind && request.stickerKind === 'animated') : undefined;
  try {
    sender = directSelf ? directMayuriSender(port) : await port.openMayuri?.(request.task);
    if (!sender?.online() || !active()) throw Error();
    accepted = true;
    failure = '接单时中断，制作尚未开始。';
    if (request.task === 'sticker') {
      if (!directSelf) void port.beginImageStatus?.('').catch(() => undefined);
      sticker = startStickerReceipt(api, port, request.receiptText, 'mayuri', active, directSelf ? undefined : sender, cap?.makeCount);
    } else if (directSelf) {
      await port.beginImageStatus?.('🎨')?.catch(() => undefined);
    } else {
      await port.beginImageStatus?.('').catch(() => undefined);
      await sender.react('🎨')?.catch(() => undefined);
    }
    const paths = brief.continuation ? [] :
      [...new Set([...(port.referenceImages ?? []), ...(port.inboundSticker ? [port.inboundSticker] : [])])];
    const refs: ArtReference[] = [];
    failure = '这次没能读到素材，请重新附图或引用原图吧。';
    let total = 0;
    if (paths.length) sticker?.progress({ stage: 'preparing' });
    for (const path of paths) {
      const ref = await readReference(api.runtime.state.resolveStateDir(), path, session, request.task === 'sticker');
      total += ref.buffer.length;
      if (total > 20 * 1024 * 1024 || refs.length >= 5) throw Error();
      refs.push(ref);
    }
    if (!active()) return;
    failure = '已接单，制作任务未能提交。';
    const signal = AbortSignal.timeout(360000);
    let hasDraft: boolean | undefined;
    if (request.task === 'sticker' && refs.length === 1) {
      try { hasDraft = !!new StickerAlbum(configFor(api).labLifeStateFile, brief.group).draft(refs[0]!.buffer); }
      catch { api.logger.warn('amadeus optional sticker draft lookup unavailable'); }
    }
    const canVerbatim =
      request.passthroughOnNoSubmit !== false &&
      !brief.selection && refs.length === 0 &&
      !brief.duel &&
      (request.task === 'image' || !request.requestedCount || request.requestedCount === 1) &&
      brief.request.trim().length > 0;
    sticker?.progress({ stage: 'planning' });
    const { work, aside } = await askMayuri(api, brief, request.task, refs, signal, hasDraft, request.receiptText, request).catch(
      (error: unknown) => {
        const fallback =
          canVerbatim &&
          error instanceof SubmissionFailure &&
          (error.status === 'not_submitted' || error.status === 'submission_rejected')
            ? verbatimFallbackWork(request, brief)
            : undefined;
        if (!fallback) throw error;
        api.logger.info('amadeus delegation ' + request.task + ' verbatim_passthrough');
        return { work: fallback, aside: '' };
      },
    );
    if (!active()) return;
    if (work.action === 'clarify') {
      failure = '还没开始制作，之前的提问未能确认送达。';
      outcome = 'unknown';
      if (!sender.sendArtistText) throw Error('artist_offline');
      clarificationAttempted = true;
      const question = await sender.sendArtistText(work.question);
      if (!question?.messageId) throw Error('artist_question_unconfirmed');
      outcome = 'clarify';
      port.delivered?.();
      return;
    }
    if (sticker) {
      if (!directSelf && aside) void sender.sendIntro?.(aside).catch(() => api.logger.warn('amadeus artist intro unavailable'));
    } else {
      const intro = !directSelf && aside ? sender.sendIntro : undefined;
      const receipt = work.action === 'image' && (work.requestedCount > 1 || (request.requestedCount ?? 1) > 1)
        ? singleImageReceipt(request) : request.receiptText;
      theater = drawingTheater(intro ? aside : receipt, 'mayuri', request.task, (event) =>
        api.logger.info('amadeus theater ' + event),
      );
      failure = '接单消息未能确认送达，制作尚未开始。';
      await port.sendText(receipt, true, intro ? undefined : theater, 'art_handoff');
      if (intro && active()) await intro(aside, theater).catch(() => api.logger.warn('amadeus artist intro unavailable'));
    }
    if (!active()) return;
    failure = '制作未完成，原因尚未确认。';
    if (work.action === 'sticker') {
      if (!sticker) throw Error('sticker_order_required');
      await deliverSticker(api, port, runId, work.input, options, 'chinese', {
        sender,
        progress: sticker.progress,
        trace: sticker.trace,
        reference: refs[0]?.buffer,
        active,
      });
    } else {
      const video = work.action === 'animation';
      const useReference = work.referenceMode !== 'none';
      let bytes: Buffer;
      if (video) {
        let stage: 'image' | 'render' = 'image';
        try {
          const gif = await generateGif(api, { ...work, useReference }, { session, runId, references: paths }, signal,
            stage => theater?.progress({ stage }));
          if (!active()) return;
          stage = 'render';
          theater?.progress({ stage: 'converting' });
          bytes = await (options.animationRenderer ?? renderAnimation)(work, signal, gif);
        } catch (error) {
          failure = animationFailures[animationFailure(stage, error, signal)];
          throw error;
        }
      } else {
        const model = api.config.agents?.defaults?.mediaModels?.image;
        const configuredLogicalModel = (typeof model === 'string' ? model : model?.primary)?.trim();
        if (!configuredLogicalModel) throw Error('missing_image_model');
        const size = artworkSize(work);
        const params = {
          cfg: api.config,
          imageRouteContext: { configuredLogicalModel, runId },
          quality: work.quality,
          count: 1,
          size,
          autoProviderFallback: false,
          timeoutMs: 300000,
          prompt: imageReferencePrompt(work.prompt, work.referenceMode),
          ...(useReference ? { inputImages: refs } : {}),
        };
        theater?.progress({ stage: 'drawing', completed: 0, total: 1 });
        const { images } = await api.runtime.imageGeneration.generate(params).catch(error => {
          const reason = classifyImageGenerationFailure(error);
          if (reason !== 'unknown') failure = fallbackMessage('chinese', {
            kind: 'failed', taskId: runId, agentId: 'mayuri', channel: 'whatsapp', sessionKey: session, failureReason: reason,
          });
          throw error;
        });
        if (images.length !== 1 || !images[0]?.buffer) throw Error('invalid_image_result');
        bytes = images[0].buffer;
      }
      if (!active()) return;
      theater?.progress(video ? { stage: 'videoReady' } : { stage: 'drawn', completed: 1, total: 1 });
      const mimeType = video ? 'video/mp4' : imageType(bytes);
      const asset = {
        bytes, mimeType, byteSize: bytes.length, ...(video ? { gifPlayback: work.loop } : {}),
        fileName: video ? 'animation.mp4' : 'image-1.' + mimeType.split('/')[1],
        sha256: createHash('sha256').update(bytes).digest('hex'),
      };
      const caption = video ? undefined :
        await artworkCaption(api, brief.group, runId, bytes, 1, brief.request, mimeType, options.captionEnricher).catch(() => undefined);
      if (!active()) return;
      failure = '当前作品已尝试发送，送达情况未确认。';
      outcome = 'unknown';
      theater?.progress({ stage: 'sending' });
      const sent = video ? await sender.sendVideo?.(asset) : await sender.sendImage(asset, caption, false);
      if (!sent?.messageId) throw Error('artwork_unconfirmed');
      rememberArt(brief, sent.messageId, work.action, work.prompt, caption ?? '');
      if (!video && brief.orders?.scope) {
        try {
          const stored = await importImageBytes(configFor(api), bytes, mimeType, 'generated',
            { channel: 'whatsapp', conversationId: brief.group, messageId: sent.messageId }, AbortSignal.timeout(5000));
          bindArtwork(brief, sent.messageId, imageAssetAttachment(stored, 'inline'), directSelf ? brief.sender : 'mayuri');
        } catch { api.logger.warn('amadeus shared artwork registration unavailable'); }
      }
    }
    if (!active()) return;
    outcome = 'sent';
    success = true;
    port.delivered?.();
  } catch (error) {
    // A clarification may already be visible even when its acknowledgement was lost.
    if (!active() || success || clarificationAttempted) return;
    if (error instanceof StickerFailure) {
      outcome = error.outcome;
      failure = error.message;
      cap = error.cap;
    } else if (error instanceof SubmissionFailure) {
      outcome = error.status;
      failure = error.message;
    }
    const line = await artFailureText(api, accepted ? 'mayuri' : brief.sender, request.task, cap ?? brief.request, failure);
    if (!active()) return;
    // Once acknowledged, never retry on a different account, even on an ambiguous send.
    const receipt = accepted
      ? await sender?.sendArtistText?.(line)
      : await port.sendText(line, false, undefined, 'art_handoff');
    if (receipt?.messageId) port.delivered?.();
    else api.logger.warn('amadeus delegation failure notice unconfirmed');
  } finally {
    record(active() ? outcome : 'unknown');
    if (sticker) {
      sticker.finish(outcome === 'sent' || outcome === 'unknown' || outcome === 'clarify' ? outcome : 'failed');
    } else if (active()) {
      await theater?.finish(outcome === 'unknown' || outcome === 'clarify' ? outcome : success);
      const terminalIcon = outcome === 'clarify' ? '❓' : success ? '✅' : '❌';
      if (accepted) {
        if (directSelf) await port.endImageStatus?.(terminalIcon)?.catch(() => undefined);
        else await sender?.react(terminalIcon)?.catch(() => undefined);
      }
    } else theater?.cancel();
  }
}
