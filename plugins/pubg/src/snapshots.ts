import { createHash, randomUUID } from 'node:crypto';
import type { PubgDomainService, ToolEnvelope } from '@rine-kit/pubg-domain';
import { discoveryComplete, observeDiscovery } from './player-checks.js';
import { sources } from './scoreboard.js';

type Lookup = (signal?: AbortSignal) => Promise<ToolEnvelope>;
type Selection = NonNullable<Awaited<ReturnType<PubgDomainService['repository']['getResultSet']>>>;
type Entry = {
  owner: string;
  sessionId: string;
  scope: object;
  hashes: Map<string, string>;
  lookup?: Lookup;
  selection?: Selection;
  complete: boolean;
  version: string;
};

// Handles are opaque and scoped to a live service and conversation. Eviction
// means "query again", never "nothing changed". No chat or telemetry is stored.
const windows = new WeakMap<PubgDomainService, Map<string, Entry>>();
const digest = (v: unknown) => createHash('sha256').update(JSON.stringify(v)).digest('hex').slice(0, 24);
const unknown = (reason: string) => ({ status: 'unknown', changed: null, reason }) as const;

function measure(service: PubgDomainService, result: ToolEnvelope) {
  const source = sources.get(service);
  if (!source || result.status === 'error') return;
  const hashes = new Map<string, string>();
  let latest = -Infinity;
  const modes = new Set<string>();
  for (const id of new Set(result.evidenceRefs.matchIds)) {
    const match = source.db.getMatch(id);
    if (!match) return;
    latest = Math.max(latest, match.timestamp);
    modes.add(match.gameMode);
    // Signed download URLs can rotate without a change to the match.
    const { telemetryUrl: _, ...facts } = match;
    hashes.set(id, digest(facts));
  }
  const c = result.coverage;
  const complete =
    c.complete &&
    c.queryCovered !== false &&
    !c.sourceUnavailable &&
    !c.failedMatchIds.length &&
    (c.status === 'OK' || c.status === 'NO_MATCHES') &&
    (result.status === 'ok' || result.status === 'no_matches');
  const synced = discoveryComplete(result) && complete && c.freshness === 'fresh' && !!c.checkedAt;
  // In a rolling comparison the same matches may move between segments.
  const segments = result.queryResolved.resolvedSegments;
  return {
    hashes,
    info: {
      version: digest([result.metricVersion, segments, [...hashes].sort(([a], [b]) => a.localeCompare(b))]),
      matches: hashes.size,
      modes: [...modes].sort(),
      latestMatchAt: Number.isFinite(latest) ? new Date(latest).toISOString() : null,
      checkedAt: c.checkedAt ?? null,
      complete,
      coverage: c.status,
      ...(synced ? {} : { note: '未确认最新。先说明仅有缓存或历史记录，不据此断言当前排名。' }),
      sync: synced ? 'fresh' : 'unknown',
    },
  };
}

export async function snapshot(
  service: PubgDomainService,
  sessionId: string,
  owner: string,
  result: ToolEnvelope,
  scope: object,
  lookup?: Lookup,
) {
  if (!owner) return;
  const measured = measure(service, result);
  if (!measured) return;
  const entries = windows.get(service) ?? new Map<string, Entry>();
  windows.set(service, entries);
  const snapshotId = randomUUID();
  const selection = result.resultSetId ? await service.repository.getResultSet(sessionId, result.resultSetId) : null;
  // Retain the selection only, never old answers or computed rankings.
  if (selection) {
    selection.rows = [];
    selection.rankings = [];
    selection.aggregates = {};
  }
  entries.set(snapshotId, {
    owner,
    sessionId,
    scope,
    lookup,
    selection: selection ?? undefined,
    hashes: measured.hashes,
    version: measured.info.version,
    complete: measured.info.complete,
  });
  while (entries.size > 256) entries.delete(entries.keys().next().value!);
  return { snapshotId, scope, ...measured.info };
}

export async function checkUpdates(
  service: PubgDomainService,
  owner: string,
  snapshotId: string,
  original: boolean,
  signal?: AbortSignal,
) {
  const prior = windows.get(service)?.get(snapshotId);
  if (!owner || !prior || prior.owner !== owner) return unknown('snapshot_unavailable');
  const { sessionId, scope, hashes, selection, lookup } = prior;
  try {
    signal?.throwIfAborted();
    if (original && selection) {
      // Mint a selection handle only, never a fresh telemetry search or a
      // claim that the earlier data is current. Keep the native handle lifetime.
      const id = 'rs_' + randomUUID();
      const lifetime = Date.parse(selection.expiresAt) - Date.parse(selection.createdAt);
      await service.repository.setResultSet({
        ...selection,
        id,
        expiresAt: new Date(Date.now() + lifetime).toISOString(),
      });
      return { status: 'original', scope, matches: hashes.size, selector: { type: 'result_set', resultSetId: id } };
    }
    if (original || !lookup) return unknown('fixed_selection');
    const result = await observeDiscovery(() => lookup(signal));
    const now = measure(service, result);
    if (!now || now.info.sync !== 'fresh' || !prior.complete) return unknown('incomplete_sync_or_baseline');
    let added = 0,
      corrected = 0,
      removed = 0;
    for (const [id, hash] of now.hashes) {
      if (!hashes.has(id)) added++;
      else if (hashes.get(id) !== hash) corrected++;
    }
    for (const id of hashes.keys()) if (!now.hashes.has(id)) removed++;
    const changed = prior.version !== now.info.version;
    return {
      status: changed ? 'changed' : 'unchanged',
      changed,
      scope,
      previousMatches: hashes.size,
      currentMatches: now.hashes.size,
      addedMatches: added,
      removedMatches: removed,
      correctedMatches: corrected,
      ...now.info,
      ...(result.resultSetId ? { resultSetId: result.resultSetId } : {}),
    };
  } catch {
    signal?.throwIfAborted();
    return unknown('refresh_failed');
  }
}
