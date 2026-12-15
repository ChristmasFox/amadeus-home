import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { OpenClawPluginApi } from 'openclaw/plugin-sdk/core';
import { textResult } from 'openclaw/plugin-sdk/tool-results';
import { Type, type Static } from 'typebox';
import { registerAnimationAsset } from './animation-assets.js';
import { deliveryRuns } from './delivery-runs.js';

const name = 'amadeus_animation';
const templates = ['chicken', 'bounce', 'rain', 'celebrate', 'chase', 'launch'] as const;
const emoji = Type.String({ description: 'One simple emoji, e.g. 🐱, 🐶, 🍗, 🚀 or ⭐', maxLength: 4 });
const line = Type.String({ description: 'Short plain subtitle, no emoji or markup', minLength: 1, maxLength: 16 });
const parameters = Type.Object({
  template: Type.Union(templates.map(value => Type.Literal(value))),
  subject: emoji, prop: emoji, start: line, end: line,
  seconds: Type.Optional(Type.Integer({ minimum: 3, maximum: 10, default: 5 })),
}, { additionalProperties: false });
type Animation = Static<typeof parameters>;

function valid(input: Animation): boolean {
  return !!input && templates.includes(input.template)
    && [input.subject, input.prop].every(value => typeof value === 'string' && /^\p{Extended_Pictographic}\uFE0F?$/u.test(value))
    && [input.start, input.end].every(value => typeof value === 'string' && value.trim() && Array.from(value).length <= 16 && !/[\p{C}\p{Extended_Pictographic}]/u.test(value))
    && (input.seconds === undefined || Number.isInteger(input.seconds) && input.seconds >= 3 && input.seconds <= 10);
}

async function render(input: Animation, signal?: AbortSignal): Promise<Buffer> {
  const dir = await mkdtemp(join(tmpdir(), 'amadeus-animation-'));
  const file = join(dir, 'clip.mp4');
  try {
    await new Promise<void>((resolve, reject) => {
      const child = execFile('/usr/bin/python3', ['-I', '/opt/amadeus/animation.py', file], {
        timeout: 30000, killSignal: 'SIGKILL', maxBuffer: 65536, signal,
        env: { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' },
      }, error => error ? reject(new Error('animation_render_failed')) : resolve());
      child.stdin?.on('error', reject);
      child.stdin?.end(JSON.stringify(input));
    });
    if ((await stat(file)).size > 8 * 1024 * 1024) throw Error('animation_size');
    return await readFile(file);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

export function registerAnimation(api: OpenClawPluginApi, renderClip = render): void {
  const result = (status: string) => textResult(JSON.stringify({ status }), { status });
  api.registerTool(context => {
    const session = context.sessionKey;
    if (!session || !/^agent:main:whatsapp:(?:direct|group):/u.test(session)) return null;
    return {
      name, label: '短动画', parameters, catalogMode: 'direct-only',
      description: '制作并随本条回复发送原创无声短动画或动图。Choose chicken (cat paw steals chicken), bounce (subject bounces on prop), rain (prop rains on subject), celebrate (prop confetti), chase (subject pursues prop) or launch (subject flies to prop). Pick two emoji and two short Chinese lines for setup and punchline. Default 5s. On queued, reply briefly without claiming delivery or retrying, never include media paths.',
      async execute(_id, raw) {
        return result(valid(raw as Animation) ? 'queued' : 'invalid_animation_parameters');
      },
    };
  }, { name });

  // Tool execution may use a separate plugin instance. Only the gateway hook
  // owns the delivery run, and settlement must see its promise synchronously.
  let active = 0;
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
    if (active >= 2) {
      deliveryRuns.failAnimation(runId);
      api.logger.warn('amadeus animation busy');
      return;
    }
    active++;
    const job = (async () => {
      try {
        const bytes = await renderClip(input, context.abortSignal);
        if (context.abortSignal?.aborted || deliveryRuns.runIdFor(session) !== runId || !deliveryRuns.has(runId)) {
          api.logger.warn('amadeus animation expired');
          return [];
        }
        const part = registerAnimationAsset(runId, bytes);
        api.logger.info('amadeus animation ready template=' + input.template + ' seconds=' + (input.seconds ?? 5) + ' bytes=' + bytes.length);
        return [part];
      } catch {
        deliveryRuns.failAnimation(runId);
        api.logger.warn('amadeus animation render or registration failed');
        return [];
      } finally {
        active--;
      }
    })();
    deliveryRuns.addAssets(runId, job);
    return job.then(() => undefined);
  }, { matcher: [name], timeoutMs: 35000 });
}
