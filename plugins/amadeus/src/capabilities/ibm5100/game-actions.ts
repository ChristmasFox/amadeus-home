import type { Download } from './game-update.js';
import { executeSteps, needsGame, validSequence, type Atom } from './game-plan.js';
import { createHash, randomBytes } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { installedTarget, waitForBoot } from './game-preflight.js';
import { installedGames, submit, waitForSteam, type GameAction } from './service.js';

export type GameRequest = { action: 'prepare'; game?: string; steps: Atom[] }
  | { action: Exclude<GameAction, 'update'>; appId: number; selection?: 'named' | 'sole_running' };

type Execution = {
  key: string; id: string; signal: AbortSignal;
  current: () => boolean;
  approve: () => void;
  progress?: (stage: import('./game-theater.js').Stage) => void;
  download?: ReturnType<typeof import('./game-theater.js').gameTheater>['download'];
  follow?: (name: string, appId: number, sample: Download) => void;
  target?: (name: string) => void;
  pause?: (ms: number) => Promise<void>;
};
type Inventory = NonNullable<Awaited<ReturnType<typeof installedGames>>>;

function resolveGame(request: GameRequest, data: Inventory) {
  if (request.action === 'prepare') {
    if (!request.game) return;
    return installedTarget(request.game.trim(), data.games);
  }
  if (request.action === 'close' && request.selection === 'sole_running') {
    const running = data.games.filter(game => game.state === 'running');
    if (running.length !== 1 || running[0]?.appId !== request.appId) return;
  }
  return data.games.find(game => game.appId === request.appId);
}

async function accelerate(appId: number, id: string, ctx: Execution, readOnly: boolean) {
  const deadline = Date.now() + 40_000;
  // The native start checks the current session before issuing its URI.
  let status = readOnly
    ? await submit({ action: 'boost_status', appId }, randomBytes(32).toString('hex'), ctx.key, ctx.signal)
    : await submit({ action: 'boost', appId }, id, ctx.key, ctx.signal);
  while (ctx.current() && Date.now() < deadline) {
    if (status !== 'client_starting' && status !== 'boost_requested') break;
    if (!readOnly) ctx.progress?.(status === 'client_starting' ? 'client' : 'pending');
    const ms = Math.min(status === 'client_starting' ? 5000 : 3000, deadline - Date.now());
    if (ms > 0) await (ctx.pause ? ctx.pause(ms) : delay(ms, undefined, { signal: ctx.signal }));
    if (!ctx.current() || Date.now() >= deadline) break;
    status = await submit({ action: 'boost_status', appId }, randomBytes(32).toString('hex'), ctx.key, ctx.signal);
  }
  return !ctx.current() ? 'forbidden' : ['client_starting', 'boost_requested'].includes(status) ? 'boost_unconfirmed' : status;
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
      data = await waitForBoot(ctx.signal, ctx.current, limit => installedGames(ctx.key, limit), ctx.pause);
    } else if (startup && data) steps.wake = 'already_online';
    if (!ctx.current()) return result('forbidden');
    if (!data) return result(steps.wake ? 'boot_timeout' : 'unavailable');
    if (startup) ctx.progress?.(steps.wake === 'already_online' ? 'online' : 'awake');
    if (targeted) {
      if ('appId' in request && !data.games.some(g => g.appId === request.appId)) return result('not_installed');
      const selected = resolveGame(request, data);
      if (!selected || typeof selected === 'string') return result(selected ?? 'ambiguous');
      game = selected;
      if (!ctx.current()) return result('forbidden');
      ctx.target?.(game.name);
    }
  }
  ctx.approve();
  if (request.action === 'boost_status') return result(await accelerate(request.appId, ctx.id, ctx, true));
  if (!validSequence(order)) return result('invalid_parameters');
  const status = await executeSteps(order, game, {
    active: ctx.current, signal: ctx.signal, wait: ctx.pause, progress: ctx.progress, download: ctx.download, follow: ctx.follow,
    read: async (appId, signal) => {
      const data = await installedGames(ctx.key, signal);
      if (!data) throw new Error('Steam unavailable');
      return data.games.find(item => item.appId === appId);
    },
    steam: () => waitForSteam(ctx.key, ctx.current, ctx.signal, ctx.pause),
    currentBoost: () => accelerate(game!.appId, ctx.id, ctx, true),
    run: (action, appId) => action === 'boost_start'
      ? accelerate(appId, stepId('boost'), ctx, false)
      : submit({ action, appId }, stepId(action), ctx.key, ctx.signal),
  }, steps);
  return result(status, game?.appId);
}
