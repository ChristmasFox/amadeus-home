import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { OpenClawPluginApi } from 'openclaw/plugin-sdk/core';
import { textResult } from 'openclaw/plugin-sdk/tool-results';
import { Type, type Static } from 'typebox';
import { registerAnimationAsset } from './animation-assets.js';
import { generateStoryboard, renderStoryboard } from './illustrated-animation.js';
import { deliveryRuns } from './delivery-runs.js';

const name = 'amadeus_animation';
const templates = ['chicken', 'bounce', 'rain', 'celebrate', 'chase', 'launch', 'illustrated', 'loop'] as const;
const emoji = Type.String({ description: 'One simple emoji, e.g. 🐱, 🐶, 🍗, 🚀 or ⭐', maxLength: 4 });
const line = Type.String({ description: 'Short plain subtitle, no emoji or markup', minLength: 1, maxLength: 16 });
const parameters = Type.Object({
  template: Type.Union(templates.map(value => Type.Literal(value))),
  subject: Type.Optional(emoji), prop: Type.Optional(emoji),
  shots: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 300 }), {
    description: 'loop: nine consecutive poses of one action returning to the first pose, with subject and style in the first. illustrated: four distinct story shots.',
    minItems: 4, maxItems: 9,
  })),
  useReference: Type.Optional(Type.Boolean({ description: 'loop or illustrated: use the reference images attached to this request.' })),
  start: Type.Optional(line), end: Type.Optional(line),
  seconds: Type.Optional(Type.Integer({ minimum: 3, maximum: 10, default: 5 })),
}, { additionalProperties: false });
type Animation = Static<typeof parameters>;

function valid(input: Animation): boolean {
  if (!input || !templates.includes(input.template)) return false;
  if (![input.start, input.end].every(value => (input.template === 'loop' && value === undefined) || typeof value === 'string' && value.trim() && Array.from(value).length <= 16 && !/[\p{C}\p{Extended_Pictographic}]/u.test(value))) return false;
  if (input.seconds !== undefined && (!Number.isInteger(input.seconds) || input.seconds < 3 || input.seconds > 10)) return false;
  if (input.template === 'illustrated' || input.template === 'loop') {
    const count = input.template === 'loop' ? 9 : 4;
    return Array.isArray(input.shots) && input.shots.length === count
      && input.shots.every(shot => typeof shot === 'string' && shot.trim() && shot.length <= 300 && !/\p{C}/u.test(shot))
      && new Set(input.shots.map(shot => shot.trim())).size === count
      && (input.useReference === undefined || typeof input.useReference === 'boolean');
  }
  return !input.shots && !input.useReference
    && [input.subject, input.prop].every(value => typeof value === 'string' && /^\p{Extended_Pictographic}\uFE0F?$/u.test(value));
}

async function render(input: Animation, signal: AbortSignal, sheet?: Buffer): Promise<Buffer> {
  const dir = await mkdtemp(join(tmpdir(), 'amadeus-animation-'));
  const file = join(dir, 'clip.mp4');
  try {
    if (sheet) {
      await renderStoryboard(dir, sheet, { loop: input.template === 'loop', start: input.start ?? '', end: input.end ?? '', seconds: input.seconds ?? 5 }, signal);
    } else await new Promise<void>((resolve, reject) => {
      const child = execFile('/usr/bin/python3', ['-I', '/opt/amadeus/animation.py', file], {
        timeout: 30000, killSignal: 'SIGKILL', maxBuffer: 65536, signal,
        env: { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' },
      }, error => error ? reject(new Error('animation_render_failed')) : resolve());
      child.stdin?.on('error', reject);
      const { template, subject, prop, start, end, seconds } = input;
      child.stdin?.end(JSON.stringify({ template, subject, prop, start, end, seconds }));
    });
    if ((await stat(file)).size > 8 * 1024 * 1024) throw Error('animation_size');
    return await readFile(file);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

export function registerAnimation(api: OpenClawPluginApi, renderClip = render): void {
  api.registerTool(context => {
    const session = context.sessionKey;
    if (!session || !/^agent:(?:main|okabe|mayuri):whatsapp:(?:direct|group):/u.test(session)) return null;
    return {
      name, label: '短动画', parameters, catalogMode: 'direct-only',
      description: '制作并随本条回复发送原创无声短动画或动图。Default to loop with exactly nine shots for frame-by-frame motion or animated stickers. No subtitles in loop. Use illustrated with four shots only for multi-scene storyboards. For simple emoji gags use subject + prop and choose chicken (cat paw steals chicken), bounce (subject bounces on prop), rain (prop rains on subject), celebrate (prop confetti), chase (subject pursues prop) or launch (subject flies to prop). Except for loop, start and end are required short Chinese subtitles. Default 5s. On queued, reply briefly without claiming delivery or retrying, never include media paths.',
      async execute(_id, raw) {
        if (!valid(raw as Animation)) {
          return textResult('invalid_animation_parameters', { status: 'invalid_animation_parameters' });
        }
        return textResult(
          '动画分镜已受理，系统会把视频附在本次回复中。现在结束工具调用，直接返回一条简短的中文配文。不要再次提交、查询进度或声称已经发送。',
          { status: 'queued' },
        );
      },
    };
  }, { name });

  // Tool execution may use a separate plugin instance. Only the gateway hook
  // owns the delivery run, and settlement must see its promise synchronously.
  let active = 0;
  let illustrating = false;
  api.on('after_tool_call', (event, context) => {
    if (event.toolName !== name || event.error) return;
    const runId = event.runId ?? context.runId;
    const input = event.params as Animation;
    const outcome = event.result as { details?: { status?: string }; status?: string } | undefined;
    const status = outcome?.details?.status ?? outcome?.status;
    if (status && status !== 'queued') return;
    if (!valid(input)) {
      api.logger.warn('amadeus animation skipped: invalid storyboard');
      return;
    }
    const session = runId && deliveryRuns.claimAnimation(runId, context.sessionKey);
    if (!runId || !session) {
      api.logger.warn('amadeus animation skipped: ' + (runId && deliveryRuns.has(runId) ? 'inactive or duplicate turn' : 'missing run'));
      return;
    }
    const illustrated = input.template === 'illustrated' || input.template === 'loop';
    if (active >= 2 || (illustrated && illustrating)) {
      deliveryRuns.failAnimation(runId);
      api.logger.warn('amadeus animation busy');
      return;
    }
    active++;
    if (illustrated) illustrating = true;
    const deadline = AbortSignal.timeout(illustrated ? 240_000 : 32_000);
    const signal = context.abortSignal ? AbortSignal.any([deadline, context.abortSignal]) : deadline;
    const current = () => !signal.aborted && deliveryRuns.runIdFor(session) === runId
      && deliveryRuns.has(runId) && !deliveryRuns.agentFailed(runId);
    let stage = 'image';
    const renderJob = (async () => {
      try {
        signal.throwIfAborted();
        const sheet = illustrated && input.shots
          ? await generateStoryboard(api, { shots: input.shots, useReference: !!input.useReference }, { session, runId }, signal)
          : undefined;
        if (!current()) throw Error('expired_turn');
        stage = input.template === 'loop' ? 'loop' : illustrated ? 'hyperframes' : 'emoji';
        const bytes = await renderClip(input, signal, sheet);
        if (!current()) throw Error('expired_turn');
        stage = 'registration';
        const part = registerAnimationAsset(runId, bytes);
        api.logger.info('amadeus animation ready template=' + input.template + ' seconds=' + (input.seconds ?? 5) + ' bytes=' + bytes.length);
        return [part];
      } finally {
        active--;
        if (illustrated) illustrating = false;
      }
    })();
    // The provider has no AbortSignal input. Release settlement on abort but
    // keep the generation slot occupied until the provider actually stops.
    const abort = new Promise<never>((_, reject) => {
      signal.onabort = () => reject(signal.reason);
    });
    const job = Promise.race([renderJob, abort]).catch((error: unknown) => {
      deliveryRuns.failAnimation(runId);
      const reason = error instanceof Error && /^animation_reference_(missing|path|size)$/u.test(error.message)
        ? ' reason=' + error.message : '';
      api.logger.warn('amadeus animation failed stage=' + stage + ' expired=' + !current() + reason);
      return [];
    }).finally(() => { signal.onabort = null; });
    deliveryRuns.addAssets(runId, job);
    return job.then(() => undefined);
  }, { matcher: [name], timeoutMs: 250_000 });
}
