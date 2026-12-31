import { watchUpdate, type Download } from './game-update.js';
import { createHash, randomBytes } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { record, type Infer } from '../../intent/structured.js';
import { installedGames, submit, waitForSteam, type GameAction } from './service.js';

const targetQuestion = '只将 target 游戏名或别名映射到 games 中唯一对应的已安装游戏，返回 {"appId":数字}。不明确返回 {}。';
export type GameRequest = { action: 'prepare'; game: string; boost: boolean; update?: 'only' | 'before_launch' }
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

async function observeLaunch(appId: number, ctx: Execution) {
  const deadline = Date.now() + 30_000;
  while (ctx.current() && Date.now() < deadline) {
    const data = await installedGames(ctx.key, ctx.signal).catch(() => undefined);
    if (!data) break;
    if (data.games.some(game => game.appId === appId && game.state === 'running')) return 'running';
    await delay(3000, undefined, { signal: ctx.signal }).catch(() => undefined);
  }
  return 'launch_requested';
}

export async function runGame(request: GameRequest, ctx: Execution) {
  const steps: Record<string, string> = {};
  const result = (status: string, appId?: number) => request.action === 'prepare'
    ? { status, steps, ...(appId && { appId }) } : { status };
  const stepId = (stage: string) => request.action === 'prepare'
    ? createHash('sha256').update(ctx.id + ':' + stage).digest('hex') : ctx.id;
  const only = request.action === 'prepare' && request.update === 'only';
  if (only && request.boost) return result('invalid_parameters');
  const boost = request.action === 'prepare' && request.boost;
  if (request.action === 'prepare' && !request.game.trim()) return result('invalid_parameters');
  if (!ctx.current()) return result('forbidden');
  let data = await installedGames(ctx.key, ctx.signal);
  if (!ctx.current()) return result('forbidden');
  if (request.action === 'prepare' && !only) {
    ctx.approve();
    if (!data) {
      steps.wake = await submit({ action: 'wake' }, stepId('wake'), ctx.key, ctx.signal);
      if (!['wake_sent', 'already_online'].includes(steps.wake)) return result(steps.wake);
      ctx.progress?.('wake');
      data = await waitForGames(ctx);
    } else steps.wake = 'already_online';
  }
  if (!ctx.current()) return result('forbidden');
  if (!data) return result('unavailable');
  if (request.action === 'prepare' && !only) ctx.progress?.(steps.wake === 'already_online' ? 'online' : 'awake');
  if ('appId' in request && !data.games.some(game => game.appId === request.appId)) return result('not_installed');
  const game = await resolveGame(request, ctx, data);
  if (!game) return result('ambiguous');
  if (!ctx.current()) return result('forbidden');
  ctx.approve();
  if (request.action === 'prepare') ctx.target?.(game.name);
  const { appId, state } = game;
  if (request.action === 'close') {
    const status = await submit({ action: 'close', appId }, ctx.id, ctx.key, ctx.signal);
    if (status === 'close_requested') ctx.progress?.('closeSent');
    return result(status);
  }
  if (request.action === 'boost_open' || request.action === 'boost_pause') {
    const status = await submit({ action: request.action, appId }, ctx.id, ctx.key, ctx.signal);
    if (status === 'ready' || status === 'paused' || status === 'accelerated')
      ctx.progress?.(status === 'ready' ? 'opened' : status);
    return result(status);
  }
  if (request.action === 'boost_status' || request.action === 'boost') {
    if (request.action === 'boost') ctx.progress?.('boost');
    return result(await accelerate(appId, ctx.id, ctx, request.action === 'boost_status'));
  }
  if (request.action === 'launch') ctx.progress?.('inventory');
  let sample: Download = game;
  if (state === 'update_required') {
    if (request.action !== 'prepare' || !request.update) {
      ctx.download?.(game.name, ['等待手动开始更新'], true);
      return result('manual_update', appId);
    }
    ctx.download?.(game.name, ['等待 Steam 开始下载 ⏳'], true);
    if (!ctx.current()) return result('forbidden', appId);
    const status = await submit({ action: 'update', appId }, stepId('update'), ctx.key, ctx.signal);
    steps.update = status;
    if (!ctx.current()) return result('forbidden', appId);
    if (status !== 'update_requested' && status !== 'updating') {
      return result(status === 'no_update_pending' && !only ? 'update_unknown' : status, appId);
    }
    sample = { state: status };
  }
  if (only) {
    if (sample.state === 'updating' || sample.state === 'update_requested') {
      ctx.follow?.(game.name, appId, sample);
      return result(sample.state, appId);
    }
    ctx.progress?.('inventory');
    return result(state === 'installed' ? 'no_update_pending' : state === 'running' ? 'game_running' : 'update_unknown', appId);
  }
  if (sample.state === 'updating' || sample.state === 'update_requested') {
    steps.update = await watchUpdate(game.name, sample, {
      active: ctx.current, signal: ctx.signal, pause: ctx.pause, display: ctx.download,
      read: async () => (await installedGames(ctx.key, ctx.signal))?.games.find(item => item.appId === appId),
    }, 120_000);
    if (steps.update !== 'updated') return result(steps.update, appId);
    if (!ctx.current()) return result('forbidden', appId);
    ctx.progress?.('updated');
  } else if (state !== 'installed' && state !== 'running') return result(state, appId);
  if (state !== 'running') {
    ctx.progress?.('steam');
    steps.steam = await waitForSteam(ctx.key, ctx.current, ctx.signal);
    if (steps.steam !== 'ready') return result(steps.steam, appId);
  }
  if (!ctx.current()) return result('forbidden', appId);
  ctx.progress?.(state === 'running' ? 'existing' : 'ready');
  if (boost) {
    ctx.progress?.('boost');
    steps.boost = await accelerate(appId, stepId('boost'), ctx, false);
    if (steps.boost !== 'accelerated') return result(steps.boost, appId);
  }
  if (!ctx.current()) return result('forbidden', appId);
  if (state !== 'running') ctx.progress?.('launch');
  steps.launch = state === 'running' ? 'running'
    : await submit({ action: 'launch', appId }, stepId('launch'), ctx.key, ctx.signal);
  if (steps.launch === 'launch_requested') {
    ctx.progress?.('submitted');
    steps.launch = await observeLaunch(appId, ctx);
  }
  return result(steps.launch, appId);
}
