import { createHmac, randomBytes } from 'node:crypto';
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
  const timeout = AbortSignal.timeout(15_000);
  const response = await fetch('http://host.docker.internal:18816' + path, {
    method: 'POST', redirect: 'error', signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    headers: { 'Content-Length': '0', 'X-Timestamp': timestamp, 'X-Request-Id': id, 'X-Signature': signature },
  });
  if (response.status === 200) return response.json();
}

export async function installedGames(key: string, signal?: AbortSignal) {
  const data = await post('/v1/games', randomBytes(32).toString('hex'), key, signal);
  if (!Value.Check(inventory, data) || new Set(data.games.map(game => game.appId)).size !== data.games.length) return;
  return data;
}

const statuses = {
  wake: ['wake_sent', 'already_online'],
  shutdown: ['shutdown_requested'],
  launch: ['launch_requested', 'locked', 'no_desktop', 'not_installed', 'running', 'update_required', 'updating'],
};

export async function submit(request: { action: 'wake' | 'shutdown' } | { action: 'launch'; appId: number },
  id: string, key: string, signal?: AbortSignal) {
  const path = request.action === 'launch' ? '/v1/launch/' + request.appId : '/v1/' + request.action;
  const data = await post(path, id, key, signal);
  return record(data) && typeof data.status === 'string' && [...statuses[request.action], 'duplicate', 'busy'].includes(data.status)
    ? data.status : 'unavailable';
}
