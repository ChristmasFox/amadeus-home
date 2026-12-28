import { AsyncLocalStorage } from 'node:async_hooks';
import { PubgApiClient, type PlayerMatchSnapshot, type SyncState } from '@rine-kit/pubg-domain';
import { Type } from 'typebox';
import { Check } from 'typebox/value';

const PLAYER_HISTORY_MS = 14 * 24 * 60 * 60 * 1000;
const MatchList = Type.Object({
  id: Type.String({ minLength: 1 }),
  type: Type.Optional(Type.Literal('player')),
  relationships: Type.Object({
    matches: Type.Object({
      links: Type.Optional(Type.Object({ next: Type.Optional(Type.Null()) })),
      data: Type.Array(Type.Object({
        type: Type.Optional(Type.Literal('match')),
        id: Type.String({ pattern: '^\\S+$' }),
      })),
    }),
  }),
});

// Tie discovery to this exact query, including overlapping refreshes. A
// cached coverage row does not prove the API answered this request.
const attempts = new AsyncLocalStorage<{complete?: boolean}>();
const verified = new WeakSet<object>();
export async function observeDiscovery<T extends object>(run: () => Promise<T>): Promise<T> {
  const attempt: {complete?: boolean} = {};
  const result = await attempts.run(attempt, run);
  if (attempt.complete) verified.add(result);
  return result;
}

export function discoveryComplete(result: object) {
  return verified.has(result);
}

const validLists = new AsyncLocalStorage<Set<string>>();
const pending = new WeakMap<string[], { valid: Set<string>; snapshots: PlayerMatchSnapshot[] }>();

export class LabPubgApiClient extends PubgApiClient {
  override async discoverPlayers(
    ...args: Parameters<PubgApiClient['discoverPlayers']>
  ): ReturnType<PubgApiClient['discoverPlayers']> {
    const entries = await super.discoverPlayers(...args);
    const valid = validLists.getStore();
    if (!valid) return entries;
    const seen = new Set<string>();
    for (const row of entries) {
      const id = String(row.id ?? '');
      if (!seen.has(id) && Check(MatchList, row)) valid.add(id);
      else valid.delete(id);
      seen.add(id);
    }
    return entries;
  }

  override async syncTeam(...args: Parameters<PubgApiClient['syncTeam']>) {
    const valid = new Set<string>();
    const result = await validLists.run(valid, () => super.syncTeam(...args));
    const attempt = attempts.getStore();
    if (attempt) {
      const selected = new Set(result.discoveredMatchIds);
      attempt.complete = result.coverage.complete && !result.coverage.sourceUnavailable &&
        args[0].players.every(player => valid.has(player.id)) &&
        result.snapshots.every(player => player.found && player.matchIds.every(id => selected.has(id)));
    }
    if (!result.coverage.sourceUnavailable) {
      pending.set(result.discoveredMatchIds, { valid, snapshots: result.snapshots });
    }
    return result;
  }
}

export function withPlayerChecks(state: SyncState, playerId: string) {
  const observation = pending.get(state.discoveredMatchIds);
  if (!observation) return state;
  pending.delete(state.discoveredMatchIds);
  const selected = new Set(state.discoveredMatchIds);
  const coverageStart = new Date(Date.now() - PLAYER_HISTORY_MS).toISOString();
  const personal = observation.snapshots.filter(snapshot => snapshot.configured.id === playerId);
  const playerChecks = personal.map(({ configured, found, matchIds }) => ({
    accountId: configured.id,
    found,
    truncated: !observation.valid.has(configured.id) || matchIds.some(id => !selected.has(id)),
    coverageStart,
    coverageEnd: state.checkedAt,
    matchIds,
  }));
  return { ...state, playerChecks };
}
