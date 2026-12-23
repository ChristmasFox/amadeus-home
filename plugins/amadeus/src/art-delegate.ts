import { rememberArt, trackNativeArt } from './art-history.js';
import { createHash } from 'node:crypto';
import type { OpenClawPluginApi } from 'openclaw/plugin-sdk/core';
import { textResult } from 'openclaw/plugin-sdk/tool-results';
import { Type } from 'typebox';
import { askMayuri, registerArtWorker, type ArtReference } from './art-worker.js';
import { deliveryRuns } from './delivery-runs.js';
import { drawingTheater, labArtist } from './drawing-theater.js';
import type { DeliveryBoundaryOptions, ImageDelegate, WhatsAppDeliveryPort } from './delivery-boundary.js';
import { configFor } from './config.js';
import { StickerAlbum } from './sticker-album.js';
import { deliverSticker, artworkCaption } from './sticker.js';
import { generateGif, imageType, readReference } from './native-gif.js';
import { renderAnimation } from './animation.js';
import { artworkSize } from './image-generation-policy.js';
import { imageReferencePrompt } from './image-assets.js';
import { taskIntro } from './task-intro.js';
import type { ArtBrief, ArtOrderState, Delegation } from './mayuri-art.js';

const name = 'amadeus_delegate';
const parameters = Type.Object(
  {
    to: Type.Literal('mayuri'),
    task: Type.Union([Type.Literal('image'), Type.Literal('animation'), Type.Literal('sticker')]),
    receiptText: Type.String({
      minLength: 1,
      maxLength: 120,
      description: '按你的性格自然提到真由理接手。续作时带上已知主题和数量，别 @，别替她设计。',
    }),
  },
  { additionalProperties: false },
);

function order(params: Record<string, unknown>): Delegation | undefined {
  const { to, task } = params;
  const receiptText = taskIntro(params);
  if (
    to === 'mayuri' &&
    (task === 'image' || task === 'animation' || task === 'sticker') &&
    receiptText &&
    Object.keys(params).every((key) => Object.hasOwn(parameters.properties, key))
  )
    return { task, receiptText };
}

// All accounts observe the same provider message ID, even with distinct agent runs.
const turns = new Map<string, { actors: Set<string>; owner?: string }>();
const stickerOnly = new WeakSet<ArtBrief>();
const duplicates = new Set<string>();
export function duplicateArtwork(id: string) {
  return duplicates.has(id);
}
export function observeArtwork(brief: ArtBrief) {
  const key = JSON.stringify([brief.group, brief.messageId]);
  const current = turns.get(key);
  if (current) {
    current.actors.add(brief.sender);
    return current;
  }
  const turn: NonNullable<ReturnType<typeof turns.get>> = { actors: new Set([brief.sender]) };
  turns.set(key, turn);
  setTimeout(() => turns.delete(key), 1800000).unref();
  return turn;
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
            async execute(_id, raw) {
              if (!order(raw as Record<string, unknown>)) throw Error('invalid_art_order');
              return textResult('已委托，系统负责回执。静默结束本轮。', { status: 'queued' });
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
      if (!brief || !id || !session) return;
      if (deliveryRuns.runIdFor(session) !== id) return block('这次请求已结束。');
      const sticker = event.toolName === 'amadeus_sticker';
      if (brief.duel !== undefined) {
        if (!brief.duel) return block('斗图已结束。');
        if (sticker && event.params.action === 'list') return;
        if (sticker && event.params.extras !== undefined) return block('斗图每回合只出一张。');
        if (sticker && event.params.action === 'send') {
          if (!deliveryRuns.stickerChoice(id, session)?.canPlay(event.params.id))
            return block('请只发本轮候选。没有合适的贴纸就由真由理现做。');
        } else if (!(sticker && brief.sender === 'mayuri' && event.params.action === 'create') &&
                   !(event.toolName === name && event.params.task === 'sticker')) {
          return block('本轮只能发一张候选贴纸，或由真由理原创一张贴纸接招。');
        }
      } else if (sticker && ['save', 'send', 'list', 'fresh'].includes(String(event.params.action))) return;
      if (!brief.duel && allowed(session) && sticker) stickerOnly.add(brief);
      if (stickerOnly.has(brief) && (event.toolName !== name || event.params.task !== 'sticker'))
        return block('群内贴纸只由真由理制作，请调用 amadeus_delegate，task 填 sticker，不能改用普通生图或动画。');
      // The nested tool hook owns the actual claim.
      if (wrapped) return;
      if (allowed(session) && event.params.deliverAs === 'mayuri')
        return block('请只调用 amadeus_delegate 委托真由理。');
      const turn = observeArtwork(brief);
      if (turn.owner || (brief.preferred && brief.preferred !== brief.sender && turn.actors.has(brief.preferred))) {
        if (turn.owner !== id) {
          duplicates.add(id);
          setTimeout(() => duplicates.delete(id), 1800000).unref();
        }
        return block('同伴已在处理，静默结束，不重试。');
      }
      turn.owner = id;
    },
    { priority: 100, matcher: [...mediaTools, 'tool_call'] },
  );
  api.on(
    'after_tool_call',
    (event, ctx) => {
      const id = event.runId ?? ctx.runId;
      if (event.error || !id || !ctx.sessionKey) return;
      if (event.toolName === 'image_generate' || event.toolName === 'amadeus_animation') {
        const brief = deliveryRuns.artBrief(id, ctx.sessionKey);
        if (!brief || observeArtwork(brief).owner !== id) return;
        if (event.toolName === 'amadeus_animation') return trackNativeArt(brief, 'animation', id, event.params);
        const details = (event.result as { details?: { taskId?: string; status?: string } } | undefined)?.details;
        if (details?.status === 'started' && typeof details.taskId === 'string') trackNativeArt(brief, 'image', details.taskId, event.params);
        return;
      }
      if (event.toolName !== name || !allowed(ctx.sessionKey)) return;
      const brief = deliveryRuns.artBrief(id, ctx.sessionKey);
      const request = order(event.params);
      if (brief && request && observeArtwork(brief).owner === id) deliveryRuns.delegate(id, ctx.sessionKey, request);
    },
    { matcher: [name, 'image_generate', 'amadeus_animation'] },
  );
}

export async function deliverDelegation(
  api: OpenClawPluginApi,
  port: WhatsAppDeliveryPort,
  runId: string,
  request: Delegation,
  options: DeliveryBoundaryOptions,
) {
  const session = port.sessionKey;
  const brief = deliveryRuns.artBrief(runId, session);
  const active = () => deliveryRuns.delegationFor(runId, session) === request;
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
  let success = false;
  let failure = '真由理现在连不上，稍后再试吧。';
  try {
    sender = await port.openMayuri?.(request.task);
    if (!sender?.online() || !active()) throw Error();
    await port.beginImageStatus?.('').catch(() => undefined);
    await sender.react(request.task === 'sticker' ? '✂️' : '🎨')?.catch(() => undefined);
    const paths = [...new Set([...(port.referenceImages ?? []), ...(port.inboundSticker ? [port.inboundSticker] : [])])];
    const refs: ArtReference[] = [];
    failure = '这次没能读到素材，请重新附图或引用原图吧。';
    let total = 0;
    for (const path of paths) {
      const ref = await readReference(api.runtime.state.resolveStateDir(), path, session);
      total += ref.buffer.length;
      if (total > 20 * 1024 * 1024 || refs.length >= 5) throw Error();
      refs.push(ref);
    }
    if (!active()) return;
    failure = '真由理这次没接上，稍后再试吧。';
    const signal = AbortSignal.timeout(360000);
    let hasDraft: boolean | undefined;
    if (request.task === 'sticker' && refs.length === 1) {
      try { hasDraft = !!new StickerAlbum(configFor(api).labLifeStateFile, brief.group).draft(refs[0]!.buffer); }
      catch { api.logger.warn('amadeus optional sticker draft lookup unavailable'); }
    }
    const { work, aside } = await askMayuri(api, brief, request.task, refs, signal, hasDraft, request.receiptText);
    if (!active()) return;
    if (work.action === 'clarify') {
      failure = '真由理的追问没能确认送达，先看看群里有没有收到。';
      outcome = 'unknown';
      const question = await sender.sendQuestion?.(work.question);
      if (!question?.messageId) throw Error('artist_question_unconfirmed');
      outcome = 'clarify';
      port.delivered?.();
      return;
    }
    const intro = aside && sender.sendIntro;
    theater = drawingTheater(intro ? aside : request.receiptText, 'mayuri', request.task, (event) =>
      api.logger.info('amadeus theater ' + event),
    );
    await port.sendText(request.receiptText, true, intro ? undefined : theater, 'art_handoff');
    if (intro && active()) await intro(aside, theater).catch(() => api.logger.warn('amadeus artist intro unavailable'));
    if (!active()) return;
    failure = '这次没能做完，稍后再试一下吧。';
    if (work.action === 'sticker') {
      await deliverSticker(api, port, runId, work.input, options.stickerRenderer, options.stickerCaption, 'chinese', {
        sender,
        sending: () => { outcome = 'unknown'; },
        reference: refs[0]?.buffer,
        active,
      }).catch((error) => {
        if (error instanceof Error && /^[\u4e00-\u9fff]/u.test(error.message)) failure = error.message;
        throw error;
      });
    } else {
      const video = work.action === 'animation';
      const count = video ? 1 : work.count;
      const useReference = work.referenceMode !== 'none';
      for (let index = 0; index < count; index++) {
        if (!active()) return;
        const itemId = index ? runId + '-image-' + index : runId;
        let bytes: Buffer;
        if (video) {
          const gif = await generateGif(api, { ...work, useReference }, { session, runId, references: paths }, signal);
          if (!active()) return;
          bytes = await (options.animationRenderer ?? renderAnimation)(work, signal, gif);
        } else {
          const model = api.config.agents?.defaults?.mediaModels?.image;
          const configuredLogicalModel = (typeof model === 'string' ? model : model?.primary)?.trim();
          if (!configuredLogicalModel) throw Error('missing_image_model');
          const size = artworkSize(work);
          const params = {
            cfg: api.config,
            imageRouteContext: { configuredLogicalModel, runId: itemId },
            quality: work.quality,
            count: 1,
            size,
            autoProviderFallback: false,
            timeoutMs: 300000,
            prompt: imageReferencePrompt(work.extraPrompts[index - 1] ?? work.prompt, work.referenceMode),
            ...(useReference ? { inputImages: refs } : {}),
          };
          const { images } = await api.runtime.imageGeneration.generate(params);
          if (images.length !== 1 || !images[0]?.buffer) throw Error('invalid_image_result');
          bytes = images[0].buffer;
        }
        if (!active()) return;
        const mimeType = video ? 'video/mp4' : imageType(bytes);
        const asset = {
          bytes, mimeType, byteSize: bytes.length, ...(video ? { gifPlayback: work.loop } : {}),
          fileName: video ? 'animation.mp4' : 'image-' + (index + 1) + '.' + mimeType.split('/')[1],
          sha256: createHash('sha256').update(bytes).digest('hex'),
        };
        const caption = video || count > 1 ? undefined :
          await artworkCaption(api, brief.group, runId, bytes, 1, brief.request, mimeType, options.captionEnricher).catch(() => undefined);
        if (!active()) return;
        failure = '没能确认作品送达，先看看群里有没有收到吧。';
        outcome = 'unknown';
        const sent = video ? await sender.sendVideo?.(asset) : await sender.sendImage(asset, caption, count > 1);
        if (!sent?.messageId) throw Error('artwork_unconfirmed');
        rememberArt(brief, sent.messageId, work.action, video ? work.prompt : work.extraPrompts[index - 1] ?? work.prompt);
        if (index + 1 < count) {
          failure = `已发出 ${index + 1} 张，其余图片这次没做完。`;
          outcome = 'failed';
        }
      }
    }
    if (!active()) return;
    outcome = 'sent';
    success = true;
    port.delivered?.();
  } catch {
    if (active() && !success && failure) {
      await port.sendText(failure, false, undefined, 'art_handoff');
      port.delivered?.();
    }
  } finally {
    record(active() ? outcome : 'unknown');
    if (active()) {
      await theater?.finish(success);
      await sender?.react(outcome === 'clarify' ? '❓' : success ? '✅' : '❌')?.catch(() => undefined);
    } else theater?.cancel();
  }
}
