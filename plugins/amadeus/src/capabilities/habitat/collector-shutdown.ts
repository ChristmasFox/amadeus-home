import { createHmac } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { record } from '../../intent/structured.js';
import { readPrivateToken } from './protocol.js';

// No target or shell arguments are accepted. The receiver pins one active binding.
export async function collectorShutdown(id: string, key: string, signal: AbortSignal,
  current: () => boolean, transport = fetch,
  readToken = () => readPrivateToken('/run/secrets/amadeus_collector_token'),
  pause = () => delay(1000, undefined, { signal })) {
  const token = await readToken();
  if (!token || !current() || signal.aborted) return 'no_shutdown';
  const sign = (s: string) => createHmac('sha256', key).update(s).digest('hex');
  for (let attempt = 0; attempt < 21; attempt++) {
    if (attempt) await pause();
    if (signal.aborted) return 'unknown';
    const op = attempt ? 'receipt' : 'submit';
    const at = Date.now();
    const input = ['collector-pc-v1', op, id, at].join(':');
    const reply = await transport('http://collector:19284/internal/shutdown', {
      method: 'POST', redirect: 'error', signal,
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
      body: JSON.stringify({ op, id, at, mac: sign(input) }),
    });
    const data: unknown = reply.ok && await reply.json();
    if (!record(data) || typeof data.status !== 'string' || data.mac !== sign(input + ':' + data.status)) return 'unknown';
    if (['queued', 'delivered'].includes(data.status)) continue;
    return ['shutdown_requested', 'no_shutdown', 'busy', 'declined', 'expired'].includes(data.status) ? data.status : 'unknown';
  }
  return 'unknown';
}
