import { setTimeout as delay } from 'node:timers/promises';
import type { Atom, Game } from './game-plan.js';

export const bootMs = 180_000;

export function planTimeout(steps: readonly Atom[], fallback: number) {
  if (!steps.includes('wake') && !steps.includes('launch')) return fallback;
  return (steps.includes('wake') ? 480_000 : 360_000) + (steps.includes('update') ? 120_000 : 0);
}

// Only poll the library after an authorized power check. Each read shares the
// boot deadline, so a slow response cannot consume the separate Steam wait.
export async function waitForBoot<T>(signal: AbortSignal, active: () => boolean,
  read: (limit: AbortSignal, index: number) => Promise<T | undefined>, wait?: (ms: number) => Promise<void>) {
  const deadline = Date.now() + bootMs;
  const limit = AbortSignal.any([signal, AbortSignal.timeout(bootMs)]);
  const live = () => !limit.aborted && active() && Date.now() < deadline;
  for (let i = 0; live(); i++) {
    try {
      const data = await read(limit, i);
      if (data !== undefined) return live() ? data : undefined;
    } catch (error) {
      if (!live()) break;
      if (!(error instanceof TypeError) && !(error instanceof Error && error.name === 'TimeoutError')) throw error;
    }
    if (!live()) break;
    const ms = Math.min(5000, deadline - Date.now());
    if (wait) await wait(ms);
    else await delay(ms, undefined, { signal: limit }).catch(() => {});
  }
}

// Compare the model-selected catalog key only. Never parse chat text here.
export function installedTarget<T extends Pick<Game, 'name' | 'appId'>>(key: string, library: readonly T[]) {
  const matches = library.filter(game => String(game.appId) === key || game.name === key);
  if (!matches.length) return 'not_installed';
  return matches.length === 1 ? matches[0]! : 'ambiguous';
}
