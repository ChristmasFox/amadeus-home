import type { Download } from './game-update.js';
import { executeSteps, needsGame, validSequence, type Atom } from './game-plan.js';
import { createHash, randomBytes } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { record, type Infer } from '../../intent/structured.js';
import { installedGames, submit, waitForSteam, type GameAction } from './service.js';

const targetQuestion = '只将 target 游戏名或别名（吃鸡指 PUBG）映射到 games 中唯一对应的已安装游戏，返回 {"appId":数字}。不明确返回 {}。';
export type GameRequest = { action: 'prepare'; game?: string; steps: Atom[] }
  | { action: Exclude<GameAction, 'update'>; appId: number; selection?: 'named' | 'sole_running' };

type Execution = {
  key: string; id: string; infer: Infer; signal: AbortSignal;
  current: () => boolean;
  approve: () => void;
  progress?: (stage: import('./game-theater.js').Stage) => void;
  download?: ReturnType<typeof import('./game-theater.js').gameTheater>['download'];
  follow?: (name: string, appId: number, sample: Download) => void;
  target?: (name: string) => void;
  pause?: (ms: number) => Promise<void>;
};
type Inventory = NonNullable<Awaited<ReturnType<typeof installedGames>>>;

async function resolveGame(request: GameRequest, ctx: Execution, data: Inventory) {
  if (request.action === 'prepare') {
    const games = data.games.map(({ appId, name }) => ({ appId, name }));
    const target = await ctx.infer(targetQuestion, { target: request.game, games });
    if (!record(target) || Object.keys(target).length !== 1) return;
    return data.games.find(game => game.appId === target.appId);
  }
  if (request.action === 'close' && request.selection === 'sole_running') {
    const running = data.games.filter(game => game.state === 'running');
    if (running.length !== 1 || running[0]?.appId !== request.appId) return;
  }
  return data.games.find(game => game.appId === request.appId);
}

async function waitForGames(ctx: Execution) {
  const deadline = Date.now() + 150_000;
  while (ctx.current() && Date.now() < deadline) {
    const data = await installedGames(ctx.key, ctx.signal);
    if (data) return data;
    await delay(5000, undefined, { signal: ctx.signal });
  }
}

async function accelerate(appId: number, id: string, ctx: Execution, readOnly: boolean) {
  const deadline = Date.now() + 40_000;
  let pending = false;
  let attempts = 0;
  while (ctx.current() && Date.now() < deadline) {
    let status = await submit({ action: 'boost_status', appId }, randomBytes(32).toString('hex'), ctx.key, ctx.signal);
    if (!ctx.current()) return 'forbidden';
    if (status === 'not_accelerated' && !pending && !readOnly) {
      if (attempts >= 3 || Date.now() >= deadline) break;
      const step = attempts === 0 ? id : createHash('sha256').update(id + ':' + attempts).digest('hex');
      attempts++;
      status = await submit({ action: 'boost', appId }, step, ctx.key, ctx.signal);
      if (status === 'boost_requested') {
        ctx.progress?.('pending');
        pending = true;
        continue;
      }
    }
    if (!readOnly && ctx.current()) {
      if (status === 'accelerated') ctx.progress?.(attempts || pending ? 'accelerated' : 'already');
      if (status === 'client_starting') ctx.progress?.('client');
      if (status === 'boost_requested') ctx.progress?.('pending');
    }
    if (status === 'boost_requested') pending = true;
    else if (status !== 'client_starting' && !(pending && status === 'not_accelerated')) return status;
    const ms = Math.min(status === 'client_starting' ? 5000 : 3000, deadline - Date.now());
    if (ms > 0) await (ctx.pause ? ctx.pause(ms) : delay(ms, undefined, { signal: ctx.signal }));
  }
  return ctx.current() ? 'boost_unconfirmed' : 'forbidden';
}

export async function runGame(request: GameRequest, ctx: Execution) {
  const steps: Record<string, string> = {};
  const result = (status: string, appId?: number) => request.action === 'prepare'
    ? { status, steps, ...(appId && { appId }) } : { status };
  const stepId = (stage: string) => request.action === 'prepare'
    ? createHash('sha256').update(ctx.id + ':' + stage).digest('hex') : ctx.id;
  const plan = request.action === 'prepare';
  const order = plan ? request.steps : request.action === 'boost_status' ? []
    : [request.action === 'boost' ? 'boost_start' : request.action];
  if (request.action !== 'boost_status' && !validSequence(order)) return result('invalid_parameters');
  const targeted = plan ? !!request.game?.trim() : request.appId !== 0;
  if (!targeted && needsGame(order)) return result('invalid_parameters');
  if (!ctx.current()) return result('forbidden');
  const startup = plan && (order.includes('launch') || order.includes('wake'));
  let game: Inventory['games'][number] | undefined;
  if (targeted || order.includes('wake')) {
    let data = await installedGames(ctx.key, ctx.signal);
    if (!ctx.current()) return result('forbidden');
    if (order.includes('wake') && !data) {
      ctx.approve();
      steps.wake = await submit({ action: 'wake' }, stepId('wake'), ctx.key, ctx.signal);
      if (!['wake_sent', 'already_online'].includes(steps.wake)) return result(steps.wake);
      ctx.progress?.('wake');
      data = await waitForGames(ctx);
    } else if (startup && data) steps.wake = 'already_online';
    if (!ctx.current()) return result('forbidden');
    if (!data) return result('unavailable');
    if (startup) ctx.progress?.(steps.wake === 'already_online' ? 'online' : 'awake');
    if (targeted) {
      if ('appId' in request && !data.games.some(g => g.appId === request.appId)) return result('not_installed');
      game = await resolveGame(request, ctx, data);
      if (!game) return result('ambiguous');
      if (!ctx.current()) return result('forbidden');
      ctx.target?.(game.name);
    }
  }
  ctx.approve();
  if (request.action === 'boost_status') return result(await accelerate(request.appId, ctx.id, ctx, true));
  if (!validSequence(order)) return result('invalid_parameters');
  const status = await executeSteps(order, game, {
    active: ctx.current, signal: ctx.signal, wait: ctx.pause, progress: ctx.progress, download: ctx.download, follow: ctx.follow,
    read: async (appId, signal) => (await installedGames(ctx.key, signal))?.games.find(item => item.appId === appId),
    steam: () => waitForSteam(ctx.key, ctx.current, ctx.signal, ctx.pause),
    currentBoost: () => accelerate(game!.appId, ctx.id, ctx, true),
    run: (action, appId) => action === 'boost_start'
      ? accelerate(appId, stepId('boost'), ctx, false)
      : submit({ action, appId }, stepId(action), ctx.key, ctx.signal),
  }, steps);
  return result(status, game?.appId);
}
