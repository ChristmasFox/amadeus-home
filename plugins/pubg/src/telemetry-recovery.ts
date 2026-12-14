import { setTimeout as delay } from 'node:timers/promises';
import {
  PubgApiTelemetryDownloader,
  SqlitePubgRepositoryAdapter,
  type NormalizedMatch,
  type SqlitePubgRepository,
  type SyncState,
  type TeamContext,
  type TelemetryFeatureKey,
  type TelemetryPrefetchAttempt,
} from '@rine-kit/pubg-domain';
import { withPlayerChecks } from './player-checks.js';

const BACKFILL_WINDOW_MS = 14 * 24 * 60 * 60 * 1000;

export class LabTelemetryRepository extends SqlitePubgRepositoryAdapter {
  constructor(sqlite: SqlitePubgRepository, scope: TeamContext, private readonly clipsPlayerId: string | null) {
    super(sqlite, scope);
  }

  override async setSyncState(state: SyncState) {
    return super.setSyncState(this.clipsPlayerId ? withPlayerChecks(state, this.clipsPlayerId) : state);
  }

  override async get(key: TelemetryFeatureKey) {
    const cached = await super.get(key);
    // An empty array is a verified zero. A missing field still needs extraction.
    return Array.isArray(cached?.facts.teamDamage) ? cached : null;
  }

  override async listDueTelemetryPrefetchAttempts(parserVersion: string, featureVersion: string, now: Date, limit = 100) {
    const due = await super.listDueTelemetryPrefetchAttempts(parserVersion, featureVersion, now, limit);
    const remaining = Math.min(1000, Math.max(1, Math.trunc(limit))) - due.length;
    if (remaining <= 0) return due;

    // A stats sync can discover a match before the hourly sync. Feed those gaps
    // into the same queue so the domain still owns deduplication, limits and backoff.
    const gaps = this.sqlite.db.prepare(`
      SELECT m.match_id FROM matches m
      WHERE m.timestamp_ms BETWEEN ? AND ?
        AND EXISTS (SELECT 1 FROM match_players p WHERE p.match_id = m.match_id
          AND p.account_id IN (SELECT value FROM json_each(?))
          AND (m.is_competitive = 1 OR p.account_id = ?))
        AND NOT EXISTS (SELECT 1 FROM telemetry_features f WHERE f.match_id = m.match_id
          AND f.parser_version = ? AND f.feature_version = ?)
        AND NOT EXISTS (SELECT 1 FROM telemetry_prefetch_attempts a WHERE a.match_id = m.match_id
          AND a.parser_version = ? AND a.feature_version = ? AND a.status IN ('PENDING', 'UNAVAILABLE'))
      ORDER BY m.timestamp_ms DESC, m.match_id
      LIMIT ?
    `).all(now.getTime() - BACKFILL_WINDOW_MS, now.getTime(), JSON.stringify(this.scope.team.players.map(p => p.id)),
      this.clipsPlayerId, parserVersion, featureVersion, parserVersion, featureVersion, remaining);
    const timestamp = now.toISOString();
    return due.concat(gaps.map((row): TelemetryPrefetchAttempt => ({
      matchId: String(row.match_id), parserVersion, featureVersion, status: 'PENDING',
      attemptCount: 0, lastAttemptedAt: null, nextRetryAt: timestamp, updatedAt: timestamp,
    })));
  }
}

export class LabTelemetryDownloader extends PubgApiTelemetryDownloader {
  override async download(match: NormalizedMatch, signal?: AbortSignal) {
    signal?.throwIfAborted();
    try {
      return await super.download(match, signal);
    } catch (error) {
      signal?.throwIfAborted();
      if (!(error instanceof Error)) throw error;
      if (match.telemetryUrl && /^pubg_telemetry_http_(?:403|404|410)$/u.test(error.message)) {
        // Resolve a fresh asset URL through the match endpoint, keeping the archive and worker intact.
        return super.download({ ...match, telemetryUrl: null }, signal);
      }
      if (!/^pubg_telemetry_http_(?:408|500|502|503|504)$/u.test(error.message) &&
          !(error instanceof TypeError && error.message === 'fetch failed')) throw error;
      await delay(150, undefined, { signal });
      return super.download(match, signal);
    }
  }
}
