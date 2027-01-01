import { pollSteam } from '../ibm5100/service.js';
import { watchUpdate } from '../ibm5100/game-update.js';
import { executeSteps, needsGame, validSequence, type Atom } from '../ibm5100/game-plan.js';
import { createHash } from 'node:crypto';
import { setTimeout as pause } from 'node:timers/promises';
import { installedTarget, waitForBoot } from '../ibm5100/game-preflight.js';
import { record } from '../../intent/structured.js';
import { readPrivateToken } from './protocol.js';
import type { gameTheater } from '../ibm5100/game-theater.js';

export type Plan = { steps: Atom[]; game: string };

type Reply = { status: string; detail?: string };
type Active = () => boolean;
const unknown = { status: 'unknown' };
export async function requestControl(personId: string, id: string, action: string, appId: number,
  signal: AbortSignal, active: Active, transport = fetch,
  token = () => readPrivateToken('/run/secrets/amadeus_collector_token'), wait = () => pause(1000, undefined, { signal })): Promise<Reply> {
  const secret = await token();
  if (!secret) return { status: 'unavailable' };
  const deadline = Date.now() + 62_000;
  let pending = 'unknown';
  for (let i = 0; Date.now() < deadline && active() && !signal.aborted; ++i) {
    const timeout = AbortSignal.timeout(Math.max(1, Math.min(5000, deadline - Date.now())));
    const res = await transport('http://collector:19284/internal/control', {
      method: 'POST', redirect: 'error', signal: AbortSignal.any([signal, timeout]),
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + secret },
      body: JSON.stringify({ personId, op: i ? 'receipt' : 'submit', id, action, appId }),
    }).catch(() => undefined);
    if (!res || res.status >= 500 || res.status === 429) {
      if (signal.aborted || !active()) return unknown;
      await wait();
      continue;
    }
    const data: unknown = res.ok && await res.json().catch(() => undefined);
    if (!record(data) || typeof data.status !== 'string' || !active()) return unknown;
    if (!['queued', 'delivered', 'received'].includes(data.status))
      return { status: data.status, ...(typeof data.detail === 'string' && { detail: data.detail.slice(0, 3000) }) };
    pending = data.status;
    await wait();
  }
  return {status: pending === 'received' ? 'result_unconfirmed' : pending === 'delivered' ? 'delivery_unconfirmed' : 'unknown'};
}

function listing(detail: string) {
  return detail.split('\n').flatMap(line => {
    const fields = line.split(' | ');
    if (fields.length !== 3) return [];
    const [game, state, bytes] = fields;
    const appId = Number(game?.split(' ')[0]);
    if (!game?.startsWith(appId + ' ') || !state || !['installed', 'running', 'updating', 'update_required', 'state_unknown'].includes(state)) return [];
    const name = game.slice(game.indexOf(' ') + 1).trim();
    const [done, size] = (bytes ?? '').split('/');
    const downloaded = Number(done);
    const total = Number(size);
    if (![downloaded, total].every(n => Number.isSafeInteger(n) && n >= 0) || bytes !== downloaded + '/' + total) return [];
    return name && Number.isSafeInteger(appId) && appId > 0 && appId < 10_000_000
      ? [{ appId, name, state, downloaded, total }] : [];
  });
}

export type UpdateFollow = {
  live: Active;
  start: (task: Promise<string>) => void;
};

export async function memberTask(actions: string | readonly Atom[], target: string, id: string, resolve: () => Promise<string | undefined>,
  signal: AbortSignal, active: Active, theater?: ReturnType<typeof gameTheater>, send = requestControl,
  accepted?: (person: string, id: string) => void, follow?: UpdateFollow,
  startup?: { power?: () => Promise<string>; wait?: () => Promise<void> }): Promise<Reply> {
  const order = typeof actions === 'string' ? [actions] : actions;
  const action = order[0];
  if (!action) return { status: 'invalid_parameters' };
  const person = await resolve();
  if (!person || !active()) return { status: 'forbidden' };
  const stepId = (step: string) => createHash('sha256').update(JSON.stringify([id, person, step])).digest('hex');
  const run = async (step: string, appId = 0, key = step, limit = signal) => {
    if (await resolve() !== person || !active() || limit.aborted) return { status: 'forbidden' };
    return send(person, stepId(key), step, appId, limit, active);
  };
  if (order.length === 1 && (action === 'library' || action === 'shutdown' || (action === 'boost_status' && !target))) {
    const result = await run(action);
    if (action === 'shutdown' && result.status === 'shutdown_requested') {
      accepted?.(person, stepId(action));
      theater?.progress('shutting');
    }
    return result;
  }
  const watch = order.length === 1 && action === 'watch_update';
  const status = order.length === 1 && action === 'boost_status';
  const plan = validSequence(order) ? order : undefined;
  if (!watch && !status && !plan) return { status: 'unsupported' };
  const activeNow = () => active() && !signal.aborted;
  let checks = 0;
  const steam = () => pollSteam(limit => run('steam_status', 0, 'steam:' + ++checks, limit),
    activeNow, signal, startup?.wait);
  const liveGame = !!target || needsGame(order);
  const app = Number(target);
  const targetId = Number.isSafeInteger(app) && app > 0 && app < 10_000_000 && String(app) === target ? app : 0;
  let targeted = true;
  let poll = 0;
  const inventory = async (appId: number, limit: AbortSignal, live = active): Promise<Reply> => {
    if (await resolve() !== person || !live() || limit.aborted) return {status: 'forbidden'};
    const sample = await send(person, stepId('library:' + ++poll), 'library', targeted ? appId : 0, limit, live);
    if (targeted && appId && sample.status === 'upgrade_required') {
      targeted = false;
      return inventory(0, limit, live);
    }
    return sample;
  };
  const read = async (appId: number, limit: AbortSignal, live = active) => {
    const sample = await inventory(appId, limit, live);
    if (['busy','timeout','expired','unknown','unavailable','steam_unavailable','delivery_unconfirmed','result_unconfirmed'].includes(sample.status))
      throw new Error('Steam unavailable');
    if (!['library','library_partial'].includes(sample.status)) return;
    if (!sample.detail || !live() || limit.aborted) return;
    const matches = listing(sample.detail).filter(row => row.appId === appId);
    if (matches.length === 1) return matches[0];
  };
  let last: Reply | undefined;
  const perform = async (step: string, appId: number) => {
    last = await run(step, appId);
    return last.status;
  };
  const result = (status: string) => last?.status === status ? last : {status};
  const clientOnly = async () => result(plan ? await executeSteps(plan, undefined, {
    run: perform, active, signal, read, progress: theater?.progress,
  }) : 'unsupported');
  if (!liveGame && !order.includes('wake')) return clientOnly();
  if (!startup) theater?.progress('inventory');
  let library = await inventory(targetId, signal);
  const disconnected = (status: string) => ['unavailable', 'expired'].includes(status);
  const waiting = (status: string) => disconnected(status) || ['steam_unavailable', 'busy', 'timeout', 'delivery_unconfirmed', 'result_unconfirmed'].includes(status);
  if (startup && waiting(library.status)) {
    if (disconnected(library.status)) {
      if (!startup.power || !order.includes('wake')) return { status: 'client_unavailable' };
      if (await resolve() !== person || !activeNow()) return { status: 'forbidden' };
      const power = await startup.power();
      if (!['online', 'wake_sent', 'waking'].includes(power)) return { status: power };
      if (power !== 'online') theater?.progress('wake');
    }
    const connected = await waitForBoot(signal, active, async limit => {
      const sample = await inventory(targetId, limit);
      return waiting(sample.status) ? undefined : sample;
    }, startup.wait);
    if (!activeNow()) return { status: 'forbidden' };
    if (!connected) return { status: 'boot_timeout' };
    library = connected;
  }
  if (!['library', 'library_partial'].includes(library.status)) return {status: library.status};
  if (startup) {
    theater?.progress('online');
    theater?.progress('inventory');
  }
  if (!liveGame) return clientOnly();
  const game = installedTarget(target, listing(library.detail ?? ''));
  if (game === 'not_installed' && library.status === 'library_partial') return {status: 'library_partial'};
  if (typeof game === 'string') return { status: game };
  if (status) return run('boost_status', game.appId);
  theater?.target(game.name);
  function monitor(name: string, appId: number, sample: import('../ibm5100/game-update.js').Download) {
    if (!follow || !theater) return;
    const limit = AbortSignal.timeout(750_000);
    follow.start(watchUpdate(name, sample, {
      signal: limit, active: follow.live, display: theater.download,
      read: () => read(appId, limit, follow.live),
    }));
  }
  if (watch) {
    if (game.state === 'updating') monitor(game.name, game.appId, game);
    return { status: game.state === 'installed' ? 'no_update_pending'
      : game.state === 'updating' ? 'updating' : game.state === 'update_required' ? 'manual_update' : 'update_unknown' };
  }
  if (!plan) return { status: 'unsupported' };
  return result(await executeSteps(plan, game, {
    currentBoost: () => perform('boost_status', game.appId),
    signal, active: activeNow, run: perform, steam, read, wait: startup?.wait,
    progress: theater?.progress, download: theater?.download, follow: monitor,
  }));
}

// A shutdown is delivered on a live push. Only after that acknowledgement
// can expiry of the collector's 15-second heartbeat window mean powered off.
export async function shutdownHeartbeat(personId: string, id: string, signal: AbortSignal,
  active: Active, transport = fetch, token = () => readPrivateToken('/run/secrets/amadeus_collector_token')) {
  const secret = await token();
  if (!secret || !active()) return;
  const read = async (path: string, params: object) => {
    const res = await transport('http://collector:19284/internal/' + path, {
      method: 'POST', redirect: 'error', signal,
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + secret },
      body: JSON.stringify({ personId, ...params }),
    });
    const data: unknown = res.ok && await res.json();
    return active() && record(data) ? data : undefined;
  };
  const data = await read('query', {});
  const age = data?.controlAgeSeconds ?? data?.ageSeconds;
  if (data?.state !== 'bound' || typeof age !== 'number' || !Number.isSafeInteger(age) || age < 0) return;
  const sampledAt = Date.now() / 1000;
  if (age <= 15) return { sampledAt, status: 'ok' };
  // Unbinding deletes the device-scoped job. Never submit again during observation.
  const receipt = await read('control', { op: 'receipt', id, action: 'shutdown', appId: 0 });
  if (receipt?.status === 'shutdown_requested') return { sampledAt, status: 'unreachable' };
}
