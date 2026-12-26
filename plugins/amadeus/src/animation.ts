import type { AnimationStage } from './drawing-theater.js';
import { geometryFields, artQuality, MAX_ART_PROMPT, qualityField, referenceModeField, referenceModes, validArtPrompt } from './mayuri-art.js';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { OpenClawPluginApi } from 'openclaw/plugin-sdk/core';
import { textResult } from 'openclaw/plugin-sdk/tool-results';
import { Type, type Static } from 'typebox';
import { animationAgent, registerAnimationAsset } from './animation-assets.js';
import { generateGif, transcodeGif } from './native-gif.js';
import { animationFailure, animationFailures, type AnimationStatus } from './animation-status.js';
import { deliveryRuns } from './delivery-runs.js';
import { animationReferencePaths } from './image-assets.js';

import { introFields, type TaskIntro } from './task-intro.js';

const name = 'amadeus_animation';
const parameters = Type.Object({
  ...introFields,
  ...geometryFields,
  quality: qualityField,
  deliverAs: Type.Optional(Type.Union([Type.Literal('self'), Type.Literal('mayuri')], { description: '自己制作填 self，群内委托改用 amadeus_delegate。' })),
  prompt: Type.String({ minLength: 1, maxLength: MAX_ART_PROMPT, description: 'Describe the scene and movement. Choose your own pacing and camera.' }),
  useReference: Type.Optional(Type.Boolean({ description: 'Use the reference images attached to this request.' })),
  referenceMode: referenceModeField,
  loop: Type.Optional(Type.Boolean({ description: 'Choose true for a seamless looping GIF or repeated action. Default false for a single scene.' })),
  seconds: Type.Optional(Type.Integer({ minimum: 3, maximum: 10, default: 5 })),
}, { additionalProperties: false });
type Animation = Static<typeof parameters>;

function valid(input: Animation): boolean {
  return validArtPrompt(input?.prompt)
    && (input.loop === undefined || typeof input.loop === 'boolean')
    && (input.referenceMode === undefined || referenceModes.includes(input.referenceMode))
    && Object.keys(input).every(key => Object.hasOwn(parameters.properties, key))
    && (input.quality === undefined || Boolean(artQuality(input.quality)))
    && (input.deliverAs === undefined || input.deliverAs === 'self' || input.deliverAs === 'mayuri')
    && (input.useReference === undefined || typeof input.useReference === 'boolean')
    && (input.seconds === undefined || (Number.isInteger(input.seconds) && input.seconds >= 3 && input.seconds <= 10));
}

export async function renderAnimation(input: Pick<Animation, 'seconds' | 'loop'>, signal: AbortSignal, gif: Buffer): Promise<Buffer> {
  const dir = await mkdtemp(join(tmpdir(), 'amadeus-animation-'));
  const file = join(dir, 'clip.mp4');
  try {
    await transcodeGif(dir, gif, input.seconds ?? 5, input.loop ?? false, signal);
    if ((await stat(file)).size > 8 * 1024 * 1024) throw Error('animation_size');
    return await readFile(file);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

type AnimationNotice = (runId: string, session: string, kind: 'accepted' | 'failed', subject: string, status?: AnimationStatus, queue?: Promise<void>, intro?: TaskIntro, subscribe?: (update: (stage: AnimationStage) => void) => void) => Promise<string>;

export function registerAnimation(api: OpenClawPluginApi, renderClip: (input: Animation, signal: AbortSignal, gif: Buffer) => Promise<Buffer> = renderAnimation, notice?: AnimationNotice): void {
  api.registerTool(context => {
    if (!animationAgent(context.sessionKey)) return null;
    return {
      name, label: '短动画', parameters, catalogMode: 'direct-only',
      description: '后台制作无声短动画或动图，完成后自动回复原消息，期间可继续聊天。Describe the subject and motion in one prompt for a native GIF. Default 5s. On queued, write only the finished video caption. The system handles start notices. Never retry, claim delivery or include media paths.',
      async execute(_id, raw) {
        if (!valid(raw as Animation)) {
          return textResult('invalid_animation_parameters', { status: 'invalid_animation_parameters' });
        }
        return textResult(
          '开始通知由系统负责。现在结束工具调用，只在结构化回复的唯一 text 部分写一条符合人设的成片配文，将直接附在视频下方。JSON 外不要重复文字。不要描述进度或发语音。不要再次提交、查询进度或声称已经发送。',
          { status: 'queued' },
        );
      },
    };
  }, { name });

  // Tool execution may use a separate plugin instance. Only the gateway hook
  // owns the delivery run, and settlement must see its promise synchronously.
  // Chain the actual provider jobs, never the cancellable delivery promises.
  // A late result from a cancelled request must still release the slot first.
  let tail: Promise<void> | undefined;
  api.on('after_tool_call', (event, context) => {
    if (event.toolName !== name || event.error) return;
    const runId = event.runId ?? context.runId;
    const input = event.params as Animation;
    const outcome = event.result as { details?: { status?: string }; status?: string } | undefined;
    const status = outcome?.details?.status ?? outcome?.status;
    if (status && status !== 'queued') return;
    if (!valid(input)) {
      api.logger.warn('amadeus animation skipped: invalid GIF request');
      return;
    }
    const session = runId && deliveryRuns.claimAnimation(runId, context.sessionKey);
    if (!runId || !session) {
      api.logger.warn('amadeus animation skipped: ' + (runId && deliveryRuns.has(runId) ? 'inactive or duplicate turn' : 'missing run'));
      return;
    }
    const subject = input.prompt;
    const prior = tail;
    // Rendering can advance while the receipt is still being delivered.
    let latest: AnimationStage | undefined;
    let listener: ((stage: AnimationStage) => void) | undefined;
    const subscribe = (update: (stage: AnimationStage) => void) => {
      listener = update;
      if (latest) update(latest);
    };
    function progress(stage: AnimationStage) {
      latest = stage;
      listener?.(stage);
    }
    const notify = async (kind: 'accepted' | 'failed', status?: AnimationStatus) => {
      try { return await notice?.(runId, session, kind, subject, status, kind === 'accepted' ? prior : undefined, input, kind === 'accepted' ? subscribe : undefined); }
      catch { api.logger.warn('amadeus animation notification failed stage=' + kind); return undefined; }
    };
    const deadline = AbortSignal.timeout(480_000);
    const background = deliveryRuns.backgroundAnimation(runId);
    const references = animationReferencePaths(session, runId);
    // The tool hook ends before a background job. Its signal belongs to the foreground turn.
    const signal = context.abortSignal && (!background || context.abortSignal.aborted) ? AbortSignal.any([deadline, context.abortSignal]) : deadline;
    const active = () => deliveryRuns.animationActive(runId, session);
    const check = () => {
      signal.throwIfAborted();
      if (!active()) throw Error('expired_turn');
    };
    const accepted = notify('accepted', prior ? 'queued' : undefined);
    let stage: 'waiting' | 'image' | 'render' | 'registration' = 'waiting';
    const renderJob = (async () => {
      if (prior) await prior;
      check();
      stage = 'image';
      const gif = await generateGif(api, input, { session, runId, references }, signal, progress);
      check();
      stage = 'render';
      progress('converting');
      const bytes = await renderClip(input, signal, gif);
      check();
      stage = 'registration';
      progress('videoReady');
      const part = registerAnimationAsset(runId, bytes, input.loop === true);
      api.logger.info('amadeus animation ready format=gif seconds=' + (input.seconds ?? 5) + ' bytes=' + bytes.length);
      return [part];
    })();
    const slot = renderJob.then(() => undefined, () => undefined);
    tail = slot;
    void slot.then(() => { if (tail === slot) tail = undefined; });
    if (prior) api.logger.info('amadeus animation queued');
    const abort = new Promise<never>((_, reject) => {
      if (signal.aborted) reject(signal.reason);
      else signal.onabort = () => reject(signal.reason);
    });
    const job = Promise.race([renderJob, abort]).finally(() => { signal.onabort = null; }).then(async parts => {
      await accepted;
      return parts;
    }, async error => {
      const reason = animationFailure(stage, error, signal);
      api.logger.warn('amadeus animation failed stage=' + stage + ' reason=' + reason);
      await accepted;
      const message = active() && !signal.aborted ? await notify('failed', reason) : undefined;
      deliveryRuns.failAnimation(runId, message || animationFailures[reason], reason);
      return [];
    });
    deliveryRuns.addAssets(runId, job);
    if (!background) return job.then(() => undefined);
  }, { matcher: [name], timeoutMs: 510_000 });
}
