import { setTimeout as delay } from 'node:timers/promises';
import { Type } from 'typebox';
import { Value } from 'typebox/value';
import type { Stage } from './game-stories.js';
import { watchUpdate, type Download } from './game-update.js';

// The Gemini transport selects one anyOf branch. Keep all wire choices in a string enum.
export const atoms = ['wake', 'update', 'boost_open', 'boost_start', 'launch', 'close', 'boost_pause', 'boost_exit'] as const;
export type Atom = typeof atoms[number];
export const sequence = Type.Array(Type.Enum([...atoms], { type: 'string' }), {
  minItems: 1, maxItems: atoms.length, uniqueItems: true,
  description: '按本人本轮委托顺序选独立操作，一次提交。仅限同一游戏。关闭游戏 close 不动雷神，暂停 boost_pause 不退出，退出 boost_exit 必须已暂停。',
});

export const gameTarget = Type.Optional(Type.String({ maxLength: 256,
  description: '指定游戏时填 Steam AppID 数字字符串或游戏库完整名称。只操作当前雷神、开关机、查询设备时省略。' }));

export const command = Type.Object({
  game: gameTarget,
  action: Type.Enum([...atoms, 'status', 'shutdown', 'library', 'watch_update', 'boost_status', 'resume'], {
    type: 'string', description: '本人电脑的第一项操作。status 仅查联网。准备吃鸡用 wake，next 填 ["boost_start","launch"]。' }),
  next: Type.Optional(Type.Array(sequence.items, { maxItems: atoms.length - 1, uniqueItems: true,
    description: '仅填写第一项之后的动作，不能重复 action。单项操作填空数组 []。' })),
}, { additionalProperties: false });

export function validSequence(steps: readonly string[]): steps is readonly Atom[] {
  if (!Value.Check(sequence, steps) || new Set(steps).size !== steps.length) return false;
  const has = (step: Atom) => steps.includes(step);
  if (has('wake') && steps[0] !== 'wake') return false;
  if (has('update') && steps[has('wake') ? 1 : 0] !== 'update') return false;
  if (has('boost_open') && has('boost_start') && steps.indexOf('boost_open') > steps.indexOf('boost_start')) return false;
  if (has('close') && steps[0] !== 'close') return false;
  if (has('launch') && steps.at(-1) !== 'launch') return false;
  if (has('boost_exit') && steps.at(-1) !== 'boost_exit') return false;
  // Contradictory operations can destroy progress or immediately undo a charge.
  return !((has('close') || has('boost_pause') || has('boost_exit')) &&
    (has('wake') || has('update') || has('boost_open') || has('boost_start') || has('launch')));
}

export type Game = Download & { appId: number; name: string };
export function needsGame(order: readonly string[]) {
  return order.some(op => ['launch', 'update', 'close', 'boost_start', 'watch_update'].includes(op));
}

// Never allow a receipt for a different step to mark this task successful.
const evidence = {
  update: ['update_requested', 'updating', 'no_update_pending'],
  boost_open: ['ready', 'client_running', 'detail_requested', 'accelerated'],
  // Both clients report reset_unconfirmed only after confirming target acceleration.
  boost_start: ['accelerated', 'reset_unconfirmed'],
  launch: ['launch_requested', 'running'],
  close: ['close_requested', 'not_running'],
  boost_pause: ['paused', 'already_paused', 'client_not_running'],
  boost_exit: ['booster_exited', 'client_not_running'],
};
const positive = new Set([...Object.values(evidence).flat(), 'closed', 'updated', 'shutdown_confirmed', 'online_confirmed', 'already_online']);
type Steps = Record<string, string>;
type Context = {
  active: () => boolean;
  signal: AbortSignal;
  read: (appId: number, signal: AbortSignal) => Promise<Download | undefined>;
  run: (step: Exclude<Atom, 'wake'>, appId: number) => Promise<string>;
  steam?: () => Promise<string>;
  currentBoost?: () => Promise<string>;
  progress?: ((stage: Stage) => void) | undefined;
  download?: Parameters<typeof watchUpdate>[2]['display'];
  follow?: ((name: string, appId: number, sample: Download) => void) | undefined;
  wait?: ((ms: number) => Promise<void>) | undefined;
};

// A close receipt only acknowledges WM_CLOSE. Require two fresh, positive
// observations of the same installed app, never a missing app or lost client.
export async function observeGame(appId: number, close: boolean, ctx: Pick<Context, 'active' | 'signal' | 'read' | 'wait'>) {
  const timeout = AbortSignal.timeout(close ? 35_000 : 40_000);
  const signal = AbortSignal.any([ctx.signal, timeout]);
  let stable = 0;
  try {
    for (let i = 0; i < 10 && !signal.aborted && ctx.active(); ++i) {
      if (i) await (ctx.wait ? ctx.wait(3000) : delay(3000, undefined, { signal }));
      if (signal.aborted || !ctx.active()) break;
      let sample;
      try { sample = await ctx.read(appId, signal); }
      catch { stable = 0; continue; }
      if (!sample || !ctx.active() || signal.aborted) break;
      if (!close && sample.state === 'running') return 'running';
      stable = ['installed', 'update_required', 'updating'].includes(sample.state) ? stable + 1 : 0;
      if (close && stable === 2) return 'closed';
    }
  } catch { /* Never repeat the command after a read failure. */ }
  return close ? 'close_requested' : 'launch_requested';
}

// The caller authenticates the sender, acquires the device and handles any
// explicitly requested wake before resolving the single game from that device.
export async function executeSteps(order: readonly Atom[], game: Game | undefined, ctx: Context, steps: Steps = {}) {
  const live = () => ctx.active() && !ctx.signal.aborted;
  const appId = game?.appId ?? 0;
  const launch = order.includes('launch');
  const update = order.includes('update');
  const progress = (stage: Stage) => ctx.progress?.(stage);
  const checkSteam = async () => {
    if (!live()) return 'forbidden';
    if (!ctx.steam) return 'unavailable';
    progress('steam');
    const state = await ctx.steam();
    if (!live()) return 'forbidden';
    steps.steam = state;
    if (state === 'ready') progress('ready');
    return state;
  };
  const run = async (step: Exclude<Atom, 'wake'>) => {
    if (!live()) return 'forbidden';
    const status = await ctx.run(step, appId);
    return positive.has(status) && !evidence[step].includes(status) ? 'unconfirmed' : status;
  };
  if (!validSequence(order) || !live()) return 'forbidden';
  if (!game && needsGame(order)) return 'ambiguous';
  if (game && (launch || update)) {
    const { name, state } = game;
    if (state === 'update_required' || state === 'updating') {
      let sample: Download = game;
      if (state === 'update_required') {
        if (!update) {
          ctx.download?.(name, ['等待手动开始更新'], true);
          return 'manual_update';
        }
        if (order.includes('wake')) {
          const state = await checkSteam();
          if (state !== 'ready') return state;
        }
        ctx.download?.(name, ['等待 Steam 开始下载 ⏳'], true);
        if (!live()) return 'forbidden';
        const status = await run('update');
        steps.update = status;
        if (!live()) return 'forbidden';
        if (status !== 'update_requested' && status !== 'updating')
          return status === 'no_update_pending' && launch ? 'update_unknown' : status;
        sample = { state: status };
      }
      if (order.at(-1) === 'update') {
        ctx.follow?.(name, appId, sample);
        return sample.state;
      }
      steps.update = await watchUpdate(name, sample, {
        active: live, signal: ctx.signal, display: ctx.download, pause: ctx.wait,
        read: () => ctx.read(appId, ctx.signal),
      }, 120_000);
      if (steps.update !== 'updated') return steps.update;
      progress('updated');
    } else if (update && state === 'running') return 'game_running';
    else if (state !== 'running' && state !== 'installed') return 'update_unknown';
    else if (update) {
      steps.update = 'no_update_pending';
      progress('noUpdate');
      if (order.at(-1) === 'update') return steps.update;
    }
    if (!live()) return 'forbidden';
    if (launch && state === 'running') {
      progress('existing');
      steps.launch = 'running';
      if (order.includes('boost_start')) {
        progress('boost');
        steps.boost = await ctx.currentBoost?.() ?? 'unknown';
        if (steps.boost !== 'accelerated') return steps.boost === 'not_accelerated' ? 'not_accelerated' : 'boost_unconfirmed';
        progress('already');
      }
      return 'running';
    }
    if (launch) {
      const ready = await checkSteam();
      if (ready !== 'ready') return ready;
    }
  }
  let status = 'invalid_parameters';
  for (const step of order) {
    if (!live()) return 'forbidden';
    if (step === 'wake' || step === 'update') continue;
    const stage = { close: 'closing', boost_pause: 'pausing', boost_exit: 'exiting',
      boost_open: 'opening', boost_start: 'boost', launch: 'launch' } as const;
    progress(stage[step]);
    status = await run(step);
    if (!live()) return 'forbidden';
    if ((step === 'close' && (status === 'close_requested' || (status === 'not_running' && game?.state === 'running'))) ||
        (step === 'launch' && status === 'launch_requested')) {
      progress(step === 'close' ? 'closeSent' : 'submitted');
      status = await observeGame(appId, step === 'close', ctx);
    }
    steps[step === 'boost_start' ? 'boost' : step] = status;
    if (step === 'boost_exit' && ['paused', 'already_paused'].includes(steps.boost_pause ?? '') &&
        ['unconfirmed', 'unknown', 'unavailable', 'pause_required'].includes(status)) return 'paused_exit_unconfirmed';
    if (step === 'close' && (status === 'closed' || status === 'not_running')) {
      progress(status === 'closed' ? 'closed' : 'absent');
    } else if (step === 'boost_pause' && (status === 'paused' || status === 'already_paused')) {
      progress('paused');
    } else if (step === 'boost_start' && evidence.boost_start.includes(status)) {
      progress(status === 'reset_unconfirmed' ? 'reset' : 'accelerated');
    } else if (step === 'boost_open' && evidence.boost_open.includes(status)) {
      progress('opened');
    } else return status;
  }
  return status;
}
