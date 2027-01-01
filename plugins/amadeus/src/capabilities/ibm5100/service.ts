import { createHmac, randomBytes } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { Type } from 'typebox';
import { Value } from 'typebox/value';
import { record } from '../../intent/structured.js';

export const launchParameters = Type.Object({
  appId: Type.Integer({ minimum: 1, maximum: 4294967295, description: '从 amadeus_ibm5100_games 返回的安装列表中选择唯一匹配的 Steam appId。' }),
}, { additionalProperties: false });
const count = Type.Optional(Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }));
const inventory = Type.Object({
  status: Type.Literal('ok'),
  games: Type.Array(Type.Object({
    appId: launchParameters.properties.appId,
    name: Type.String({ minLength: 1, maxLength: 256 }),
    state: Type.Union(['installed', 'running', 'update_required', 'updating', 'unknown'].map(s => Type.Literal(s))),
    buildId: count, downloaded: count, total: count,
  }, { additionalProperties: false }), { maxItems: 2048 }),
}, { additionalProperties: false });

async function post(path: string, id: string, key: string, signal?: AbortSignal): Promise<unknown> {
  const timestamp = String(Math.floor(Date.now() / 1000));
  const signature = createHmac('sha256', key).update([timestamp, id, path].join('\n')).digest('hex');
  const timeout = AbortSignal.timeout(path.startsWith('/v1/boost/') || path.startsWith('/v1/boost_') ? 90_000 : 15_000);
  const response = await fetch('http://host.docker.internal:18816' + path, {
    method: 'POST', redirect: 'error', signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    headers: { 'Content-Length': '0', 'X-Timestamp': timestamp, 'X-Request-Id': id, 'X-Signature': signature },
  });
  if (response.status === 200) return response.json();
}

export async function installedGames(key: string, signal?: AbortSignal) {
  const data = await post('/v1/games', randomBytes(32).toString('hex'), key, signal);
  if (record(data) && data.status === 'unavailable' && Object.keys(data).length === 1) return;
  if (!Value.Check(inventory, data) || new Set(data.games.map(game => game.appId)).size !== data.games.length) {
    throw new Error('invalid game inventory');
  }
  return data;
}

export function waitForSteam(key: string, current: () => boolean, signal?: AbortSignal, pause?: (ms: number) => Promise<void>) {
  return pollSteam(limit => post('/v1/steam', randomBytes(32).toString('hex'), key, limit), current, signal, pause);
}

export async function pollSteam(probe: (limit: AbortSignal) => Promise<unknown>, current: () => boolean, signal?: AbortSignal,
  pause: (ms: number) => Promise<void> = ms => delay(ms, undefined, { signal })) {
  const deadline = Date.now() + 150_000;
  let last = 'unavailable';
  while (Date.now() < deadline) {
    if (!current() || signal?.aborted) return 'forbidden';
    const timeout = AbortSignal.timeout(Math.max(1, deadline - Date.now()));
    const data = await probe(signal ? AbortSignal.any([signal, timeout]) : timeout).catch(() => undefined);
    if (!current() || signal?.aborted) return 'forbidden';
    if (Date.now() >= deadline) break;
    last = record(data) && typeof data.status === 'string' ? data.status : 'unavailable';
    if (['ready', 'locked', 'no_desktop', 'upgrade_required', 'forbidden', 'declined', 'rejected', 'unbound'].includes(last)) return last;
    if (!['steam_login', 'steam_starting', 'steam_unavailable', 'unavailable', 'busy', 'timeout', 'unknown',
      'expired', 'delivery_unconfirmed', 'result_unconfirmed'].includes(last)) return 'unavailable';
    await pause(Math.min(5000, deadline - Date.now()));
  }
  return last;
}

const acceleration = ['reset_unconfirmed', 'no_session_evidence', 'client_starting', 'declined', 'no_matching_title', 'ambiguous_game', 'obstructed', 'unconfirmed', 'game_running', 'accelerated', 'not_accelerated', 'boost_requested', 'other_game', 'needs_attention', 'unsupported'];
const desktop = ['locked', 'no_desktop', 'not_installed'];
const statuses = {
  wake: ['wake_sent', 'already_online'],
  shutdown: ['shutdown_requested'],
  update: ['update_requested', 'updating', 'manual_update', 'no_update_pending', 'game_running', 'steam_starting', 'steam_login', ...desktop],
  launch: ['launch_requested', 'steam_starting', 'steam_login', ...desktop, 'running', 'update_required', 'updating'],
  close: [...desktop, 'close_requested', 'not_running', 'ambiguous', 'no_window'],
  boost: [...desktop, ...acceleration],
  boost_open: [...desktop, ...acceleration, 'ready', 'client_running'],
  boost_pause: [...desktop, ...acceleration, 'paused', 'already_paused', 'target_not_confirmed', 'pause_required', 'client_not_running'],
  boost_exit: [...desktop, ...acceleration, 'booster_exited', 'paused_exit_unconfirmed', 'pause_required', 'client_not_running'],
  boost_status: [...desktop, ...acceleration],
};

export type GameAction = 'launch' | 'close' | 'boost' | 'boost_status' | 'boost_open' | 'boost_pause' | 'boost_exit';
export type Command = { action: 'wake' | 'shutdown' } | { action: GameAction | 'update'; appId: number };

export async function submit(request: Command,
  id: string, key: string, signal?: AbortSignal) {
  const path = '/v1/' + request.action + ('appId' in request ? '/' + request.appId : '');
  const data = await post(path, id, key, signal);
  return record(data) && typeof data.status === 'string' && [...statuses[request.action], 'duplicate', 'busy'].includes(data.status)
    ? data.status : 'unavailable';
}
