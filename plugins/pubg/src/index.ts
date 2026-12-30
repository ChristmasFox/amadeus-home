import { snapshot, checkUpdates } from './snapshots.js';
import { labPresentation } from './lab-presentation.js';
import { aggregate, aggregateDescription, planFields, validPlan } from './aggregate.js';
import { Check } from 'typebox/value';
import { sources, mobileReport, battleGuide } from './scoreboard.js';
import { tacticalReview, deepReviewGuide, tacticsReplyGuide, tacticsTotals } from './tactics.js';
import { readFileSync } from 'node:fs';
import type { AnyAgentTool, OpenClawPluginToolContext } from 'openclaw/plugin-sdk/core';
import { textResult } from 'openclaw/plugin-sdk/tool-results';
import { defineToolPlugin } from 'openclaw/plugin-sdk/tool-plugin';
import { Static, Type, type TSchema as TypeSchema } from 'typebox';
import { openClawConversationAdapter } from './adapters/openclaw.js';
import { commentaryAddressRule } from './group-addressing.js';
import { comparisonGuide, teamRoastStyle } from './team-commentary.js';
import { LabTelemetryDownloader, LabTelemetryRepository } from './telemetry-recovery.js';
import { LabPubgApiClient, observeDiscovery } from './player-checks.js';
import { IGNORED_RECENT_MATCHES, recentMatchesIgnored, statsSelector } from './recent-matches.js';
import { registerDailyReviewService } from './daily-review-service.js';
import { dailyStatsSource } from './daily-review-stats.js';
import { createPubgWeaponMasteryTool, normalizePubgApiKey, WEAPON_MASTERY_DESCRIPTION, WeaponMasteryParameters } from './weapon-mastery.js';
import { KURISU_REPLY_EXAMPLES, jsonToolResult as sharedJsonToolResult, queryShareFor as sharedQueryShareFor, type ShareAppender } from '@rine-kit/pubg-reply';
import { IdentityStore, type IdentityResolution, type PersonSnapshot } from '@agent/identity';
import { adaptWorldlineNotification, formatMetricNumber, type PubgTeamDamagePresentation } from '@rine-kit/presentation';
import {
  assertTeamConfig,
  businessDayWindow,
  PubgApiError,
  PubgDomainService,
  SqlitePubgRepository,
  SqlitePubgRepositoryAdapter,
  TelemetryWorker,
  createTeamContext,
  loadTeamConfig,
  type CompareToolInput,
  type GetMatchInput,
  type GetReviewFactsInput,
  type GetPeriodReviewInput,
  type GroupBy,
  type Metric,
  type ResolvePlayersInput,
  type SearchMatchesInput,
  type StatsToolInput,
  type TeamDamageQueryInput,
  type PrefetchTelemetryInput,
  type TelemetrySyncReportInput,
  type ToolEnvelope,
  type ToolSelectorInput,
} from '@rine-kit/pubg-domain';
import { RawTelemetryArchive } from '@rine-kit/pubg-intelligence/archive';

const PLUGIN_ID = 'pubg';
const MAX_SUBJECT_ITEMS = 12;
const MAX_CATEGORIES = 16;
const DIRECT_ONLY_TOOL_NAMES: ReadonlySet<string> = new Set([
  'pubg_get_review_facts',
  'pubg_query_stats',
  'pubg_query_team_damage',
  'pubg_search_matches',
]);

const PluginConfigSchema = Type.Object({
  databasePath: Type.Optional(Type.String({ maxLength: 1024 })),
  telemetryArchiveDir: Type.Optional(Type.String({ maxLength: 1024 })),
  teamConfigFile: Type.Optional(Type.String({ maxLength: 1024 })),
  apiKeyFile: Type.Optional(Type.String({ maxLength: 1024 })),
  apiBaseUrl: Type.Optional(Type.String({ maxLength: 512 })),
  timezone: Type.Optional(Type.String({ maxLength: 128 })),
  businessDayStart: Type.Optional(Type.String({ pattern: '^(?:[01][0-9]|2[0-3]):[0-5][0-9]$' })),
  maxMatches: Type.Optional(Type.Integer({ minimum: 1, maximum: 1000 })),
  freshnessMs: Type.Optional(Type.Integer({ minimum: 1000, maximum: 86_400_000 })),
  identityDatabasePath: Type.Optional(Type.String({ maxLength: 1024 })),
  identityPresetsFile: Type.Optional(Type.String({ maxLength: 1024 })),
  sessionReviewMode: Type.Optional(Type.Union([Type.Literal('off'), Type.Literal('dry-run'), Type.Literal('deliver')])),
  reviewGroupTargetFile: Type.Optional(Type.String({ maxLength: 1024 })),
  reviewGroupExpectedName: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
  reviewGroupAccountId: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
  reviewPageBaseUrl: Type.Optional(Type.String({ maxLength: 512 })),
  ownerNotificationOutboxDir: Type.Optional(Type.String({ maxLength: 1024 })),
}, { additionalProperties: false });

export type PluginConfig = Static<typeof PluginConfigSchema>;

const SessionId = Type.Optional(Type.String({ maxLength: 256 }));
const PlayerIds = Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 128 }), { maxItems: MAX_SUBJECT_ITEMS }));
const PlayerNames = Type.Optional(Type.Array(Type.String({
  minLength: 1,
  maxLength: 128,
  description: 'PUBG in-game name/alias only; never channel name/phone/JID.',
}), { maxItems: MAX_SUBJECT_ITEMS }));
const PersonIds = Type.Optional(Type.Array(Type.String({
  minLength: 1,
  maxLength: 128,
  description: 'Group: personId from identity_resolve this turn.',
}), { maxItems: MAX_SUBJECT_ITEMS }));
const PersonAliases = Type.Optional(Type.Array(Type.String({
  minLength: 1,
  maxLength: 128,
  description: 'Human nicknames. In groups use personIds instead.',
}), { maxItems: MAX_SUBJECT_ITEMS }));
const ExplicitTeam = Type.Optional(Type.Boolean({
  description: 'Whole team only, no other subject or identity fallback.',
}));
const SubjectProperties = {
  sessionId: SessionId,
  playerIds: PlayerIds,
  playerNames: PlayerNames,
  personIds: PersonIds,
  personAliases: PersonAliases,
  team: ExplicitTeam,
};

function stringEnum<const T extends readonly [string, ...string[]]>(
  values: T,
  options?: { description?: string },
) {
  return Type.Unsafe<T[number]>({
    type: 'string',
    enum: [...values],
    ...(options?.description ? { description: options.description } : {}),
  });
}

const ALL_SELECTOR_TYPES = ['relative_period', 'time_range', 'last_n_matches', 'result_set'] as const;
const SEARCH_SELECTOR_TYPES = ['relative_period', 'time_range'] as const;
type SelectorKind = (typeof ALL_SELECTOR_TYPES)[number];

// Keep tool selector schemas flat (no JSON Schema anyOf/oneOf unions) so providers that flatten unions
// (such as Gemini tool-schema translators) preserve every selector kind and enum value.
const Selector = Type.Object({
  type: stringEnum(ALL_SELECTOR_TYPES, {
    description: 'Selector kind: relative_period (value), time_range (from/to), last_n_matches (count), or result_set (resultSetId).',
  }),
  value: Type.Optional(Type.String({
    minLength: 1,
    maxLength: 128,
    description: 'Required when type=relative_period (e.g. today, yesterday, day_before_yesterday); do not calculate timestamps here.',
  })),
  label: Type.Optional(Type.String({ maxLength: 128 })),
  from: Type.Optional(Type.String({ minLength: 1, maxLength: 128, description: 'Required when type=time_range.' })),
  to: Type.Optional(Type.String({ minLength: 1, maxLength: 128, description: 'Required when type=time_range.' })),
  timezone: Type.Optional(Type.String({ maxLength: 128 })),
  businessDayStart: Type.Optional(Type.String({ pattern: '^(?:[01][0-9]|2[0-3]):[0-5][0-9]$' })),
  count: Type.Optional(Type.Integer({ minimum: 1, maximum: 100, description: 'Required when type=last_n_matches.' })),
  offset: Type.Optional(Type.Integer({ minimum: 0, maximum: 1000 })),
  resultSetId: Type.Optional(Type.String({ minLength: 1, maxLength: 256, description: 'Required when type=result_set.' })),
}, { additionalProperties: false });

const AggregateParameters = Type.Object({
  team: Type.Boolean(), selector: Selector, ...planFields,
}, {additionalProperties:false});

const SearchSelector = Type.Object({
  type: stringEnum(SEARCH_SELECTOR_TYPES, {
    description: 'Selector kind: relative_period (value) or time_range (from/to).',
  }),
  value: Type.Optional(Type.String({
    minLength: 1,
    maxLength: 128,
    description: 'Required when type=relative_period (e.g. today, yesterday, day_before_yesterday); do not calculate timestamps here.',
  })),
  label: Type.Optional(Type.String({ maxLength: 128 })),
  from: Type.Optional(Type.String({ minLength: 1, maxLength: 128, description: 'Required when type=time_range.' })),
  to: Type.Optional(Type.String({ minLength: 1, maxLength: 128, description: 'Required when type=time_range.' })),
  timezone: Type.Optional(Type.String({ maxLength: 128 })),
  businessDayStart: Type.Optional(Type.String({ pattern: '^(?:[01][0-9]|2[0-3]):[0-5][0-9]$' })),
}, { additionalProperties: false });

const TeamDamageSource = stringEnum(['ALL', 'MELEE', 'GUN', 'EXPLOSIVE', 'VEHICLE'], {
  description: 'Omit or use ALL for unfiltered 队内误伤. Select a source only when explicitly requested.',
});
const TeamDamageMeleeKind = stringEnum(['ALL', 'KICK', 'PUNCH', 'OTHER'], {
  description: 'Omit or use ALL unless a specific MELEE action was requested. OTHER is a specific melee filter.',
});

const Metrics = stringEnum([
  'matches', 'kills', 'assists', 'damage',
  'avg_damage', 'kd', 'deaths', 'wins',
  'top10', 'rank', 'dbnos', 'revives',
  'headshot_kills', 'survival_time', 'longest_kill',
  'performance_score', 'chicken_index',
]);
const GroupBySchema = stringEnum(['player', 'match', 'day', 'map', 'mode', 'team']);
const OrderBy = Type.Object({
  metric: Metrics,
  direction: stringEnum(['asc', 'desc']),
}, { additionalProperties: false });

const ToolOutputStatus = Type.Union([
  Type.Literal('ok'), Type.Literal('partial'), Type.Literal('no_matches'), Type.Literal('error'),
]);
const DataSourceRangeSegment = Type.Object({
  label: Type.String({ maxLength: 128 }),
  from: Type.Union([Type.String(), Type.Null()]),
  to: Type.Union([Type.String(), Type.Null()]),
  fromLocal: Type.Union([Type.String(), Type.Null()]),
  toLocal: Type.Union([Type.String(), Type.Null()]),
  timezone: Type.Union([Type.String(), Type.Null()]),
  businessDayStart: Type.Union([Type.String(), Type.Null()]),
}, { additionalProperties: false });
const DataSourceRangeSchema = Type.Object({
  from: Type.Union([Type.String(), Type.Null()]),
  to: Type.Union([Type.String(), Type.Null()]),
  fromLocal: Type.Union([Type.String(), Type.Null()]),
  toLocal: Type.Union([Type.String(), Type.Null()]),
  timezone: Type.Union([Type.String(), Type.Null()]),
  businessDayStart: Type.Union([Type.String(), Type.Null()]),
  segments: Type.Array(DataSourceRangeSegment, { maxItems: 2 }),
}, { additionalProperties: false });
export const ToolOutputSchema = Type.Object({
  status: ToolOutputStatus,
  snapshot: Type.Optional(Type.Unknown()),
  data: Type.Unknown(),
  coverage: Type.Object({
    status: Type.String(),
    complete: Type.Boolean(),
    coverageStart: Type.Optional(Type.Union([Type.String(), Type.Null()])),
    coverageEnd: Type.Optional(Type.Union([Type.String(), Type.Null()])),
    checkedAt: Type.Optional(Type.Union([Type.String(), Type.Null()])),
    failedMatchIds: Type.Array(Type.String(), { maxItems: 1000 }),
    sourceUnavailable: Type.Boolean(),
    freshness: Type.Union([Type.Literal('fresh'), Type.Literal('stale'), Type.Literal('unknown')]),
  }, { additionalProperties: true }),
  asOf: Type.String(),
  asOfLocal: Type.String(),
  dataUpdatedAt: Type.String(),
  dataUpdatedAtLocal: Type.String(),
  displayTimezone: Type.String(),
  dataSourceRange: DataSourceRangeSchema,
  presentation: Type.Unknown(),
  displayText: Type.String({ minLength: 1 }),
  replyGuide: Type.Optional(Type.String()),
  metricVersion: Type.String(),
  queryResolved: Type.Record(Type.String(), Type.Unknown()),
  evidenceRefs: Type.Object({
    matchIds: Type.Array(Type.String(), { maxItems: 1000 }),
    playerIds: Type.Array(Type.String(), { maxItems: MAX_SUBJECT_ITEMS }),
    fields: Type.Array(Type.String(), { maxItems: 128 }),
    calculation: Type.String(),
  }, { additionalProperties: true }),
  resultSetId: Type.Optional(Type.String({ maxLength: 256 })),
  replyLink: Type.Optional(Type.Object({
    kind: Type.Literal('share'),
    url: Type.String({ maxLength: 512 }),
  }, { additionalProperties: false })),
  error: Type.Optional(Type.Object({
    code: Type.String({ maxLength: 128 }),
    retryable: Type.Boolean(),
    reason: Type.String({ maxLength: 512 }),
  }, { additionalProperties: false })),
}, { additionalProperties: false });

const QueryStatsParameters = Type.Object({
  analysis:Type.Optional(Type.Object({
    view:stringEnum(['events','positions','encounters','opponents','compute']),
    phase:Type.Optional(Type.Integer({minimum:0,maximum:9,description:'0 = all phases'})),
    weapon:Type.Optional(stringEnum(['ALL','AR','SR','DMR','rocket','other'])),
    minDistance:Type.Optional(Type.Number({minimum:0,maximum:3000})),
    maxDistance:Type.Optional(Type.Number({minimum:0,maximum:3000})),
    rankTeamRef:Type.Optional(Type.String({maxLength:128,description:'For single Steam opponents view, first omit or pass empty string to list teams. Then copy one teamRef from this match to fetch current tiers.'})),
  },{additionalProperties:false})),
  ...SubjectProperties,
  recentMatches: Type.Optional(Type.Integer({
    minimum: 1, maximum: 100,
    description: 'Last N matches (近N场), with NO date. Mutually exclusive with selector.',
  })),
  selector: Type.Optional(Selector),
  metrics: Type.Array(Metrics, { minItems: 1, maxItems: 16 }),
  operation: Type.Optional(stringEnum(['report', 'detail', 'rank', 'strongest', 'weakest', 'trend', 'list', 'review', 'analysis'])),
  groupBy: Type.Optional(GroupBySchema),
  orderBy: Type.Optional(OrderBy),
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })),
  refresh: Type.Optional(Type.Boolean({ description: 'Default true; false for cache-only.' })),
}, { additionalProperties: false });

const CompareParameters = Type.Object({
  ...SubjectProperties,
  segments: Type.Array(Type.Object({
    label: Type.String({ minLength: 1, maxLength: 128 }),
    selector: Selector,
  }, { additionalProperties: false }), { minItems: 2, maxItems: 2 }),
  metrics: Type.Array(Metrics, { minItems: 1, maxItems: 16 }),
  groupBy: Type.Optional(stringEnum(['player', 'day', 'map', 'mode', 'team'])),
  orderBy: Type.Optional(OrderBy),
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })),
  refresh: Type.Optional(Type.Boolean({ description: 'Default is true: refresh both compared segments before reading persistent cached facts; never use prior conversation text as data.' })),
}, { additionalProperties: false });

const ResolvePlayersParameters = Type.Object({
  ...SubjectProperties,
  refresh: Type.Optional(Type.Boolean()),
}, { additionalProperties: false });

const SearchMatchesParameters = Type.Object({
  ...SubjectProperties,
  selector: Type.Optional(SearchSelector),
  from: Type.Optional(Type.String({ maxLength: 128 })),
  to: Type.Optional(Type.String({ maxLength: 128 })),
  timezone: Type.Optional(Type.String({ maxLength: 128 })),
  gameMode: Type.Optional(Type.String({ maxLength: 64 })),
  mapName: Type.Optional(Type.String({ maxLength: 128 })),
  sort: Type.Optional(stringEnum(['asc', 'desc'], { description: 'asc for period reviews; desc for recentN.' })),
  page: Type.Optional(Type.Integer({ minimum: 0, maximum: 100 })),
  pageSize: Type.Optional(Type.Integer({ minimum: 1, maximum: 50, description: 'Results per page (50 for full period review).' })),
  recentN: Type.Optional(Type.Integer({ minimum: 1, maximum: 100, description: 'Latest-match lookup only; omit for period review.' })),
  refresh: Type.Optional(Type.Boolean()),
}, { additionalProperties: false });

const MatchParameters = Type.Object({
  ...SubjectProperties,
  matchId: Type.String({ minLength: 1, maxLength: 256 }),
  refresh: Type.Optional(Type.Boolean()),
}, { additionalProperties: false });

const ReviewParameters = Type.Object({
  ...SubjectProperties,
  matchId: Type.String({ minLength: 1, maxLength: 256 }),
  searchResultSetId: Type.String({
    minLength: 1,
    maxLength: 256,
    description: 'resultSetId returned by a fresh pubg_search_matches call in the current turn; stale or omitted search context is rejected.',
  }),
  categories: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 64 }), { maxItems: MAX_CATEGORIES })),
  refresh: Type.Optional(Type.Boolean()),
}, { additionalProperties: false });

const PeriodReviewParameters = Type.Object({
  ...SubjectProperties,
  searchResultSetId: Type.String({
    minLength: 1,
    maxLength: 256,
    description: 'resultSetId returned by a fresh pubg_search_matches call in the current turn; stale or unrelated search context is rejected.',
  }),
  categories: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 64 }), { maxItems: MAX_CATEGORIES })),
}, { additionalProperties: false });

const TEAM_DAMAGE_DESCRIPTION = 'Query 竞技队内误伤 directly. Ranked only, never combine with casual matches. For all directions omit actorPlayer, victimPlayer, source and meleeKind (or use ALL for each). Otherwise provide actor/victim together. Only filter meleeKind for MELEE.';
const TeamDamageParameters = Type.Object({
  sessionId: SessionId,
  selector: SearchSelector,
  actorPlayer: Type.Optional(Type.String({
    minLength: 1,
    maxLength: 128,
    description: 'Player name/alias/ID; pair with victimPlayer or omit both. ALL for all directions.',
  })),
  victimPlayer: Type.Optional(Type.String({
    minLength: 1,
    maxLength: 128,
    description: 'Player name/alias/ID; pair with actorPlayer or omit both. ALL for all directions.',
  })),
  source: Type.Optional(TeamDamageSource),
  meleeKind: Type.Optional(TeamDamageMeleeKind),
  refresh: Type.Optional(Type.Boolean({ description: 'Default true: refresh match & telemetry.' })),
}, { additionalProperties: false });

const PrefetchTelemetryParameters = Type.Object({
  team: Type.Literal(true, { description: 'Scheduled/team-wide prefetch only; this is not a sender identity fallback.' }),
  maxMatches: Type.Optional(Type.Integer({ minimum: 1, maximum: 1000 })),
  maxFetches: Type.Optional(Type.Integer({ minimum: 1, maximum: 50 })),
  concurrency: Type.Optional(Type.Integer({ minimum: 1, maximum: 4 })),
  reason: Type.Optional(Type.String()),
}, { additionalProperties: false });

const TelemetrySyncReportParameters = Type.Object({
  team: Type.Literal(true, { description: 'Scheduled/team-wide report only.' }),
  reportDate: Type.Optional(Type.String({ pattern: '^\\d{4}-\\d{2}-\\d{2}$' })),
}, { additionalProperties: false });

type QueryStatsParameters = Static<typeof QueryStatsParameters>;
type CompareParameters = Static<typeof CompareParameters>;
type ResolvePlayersParameters = Static<typeof ResolvePlayersParameters>;
type SearchMatchesParameters = Static<typeof SearchMatchesParameters>;
type MatchParameters = Static<typeof MatchParameters>;
type ReviewParameters = Static<typeof ReviewParameters>;
type PeriodReviewParameters = Static<typeof PeriodReviewParameters>;
type TeamDamageParameters = Static<typeof TeamDamageParameters>;
type PrefetchTelemetryParameters = Static<typeof PrefetchTelemetryParameters>;
type TelemetrySyncReportParameters = Static<typeof TelemetrySyncReportParameters>;

export type IdentitySubjectInput = {
  playerIds?: string[];
  playerNames?: string[];
  personIds?: string[];
  personAliases?: string[];
  team?: boolean;
};

const serviceCache = new Map<string, PubgDomainService>();
const identityStoreCache = new Map<string, IdentityStore>();

async function telemetrySyncReportWithNotification(service: PubgDomainService, input: TelemetrySyncReportInput): Promise<ToolEnvelope> {
  const envelope = await service.getTelemetrySyncReport(input);
  const data = envelope.data && typeof envelope.data === 'object' ? envelope.data as Record<string, unknown> : undefined;
  const summary = data?.summary && typeof data.summary === 'object' ? data.summary as Record<string, unknown> : undefined;
  if (!summary) return envelope;
  const unavailableCount = Number(summary.unavailableCount ?? 0);
  const pendingCount = Number(summary.pendingCount ?? 0);
  const failedMatchIds = Array.isArray(summary.failedMatchIds) ? summary.failedMatchIds : [];
  const noRuns = !Number(summary.runCount);
  const incomplete = noRuns || unavailableCount > 0 || pendingCount > 0 || failedMatchIds.length > 0 || envelope.status === 'partial';
  const asOf = envelope.asOf;
  return {
    ...envelope,
    data: {
      ...data,
      notification: adaptWorldlineNotification({
        type: 'worldline_notification_intent',
        eventType: 'pubg_telemetry_sync',
        kind: 'telemetry_sync',
        severity: incomplete ? 'warning' : 'success',
        significance: incomplete ? 'major' : 'notable',
        eventKey: `pubg-sync:${String(summary.reportDate ?? 'unknown')}`,
        source: 'pubg-sync',
        headline: 'PUBG Telemetry 批次汇总',
        facts: [
          { label: '日期', value: typeof summary.reportDate === 'string' ? summary.reportDate : null, evidenceRefs: [] },
          { label: '定时检查', value: Number.isFinite(Number(summary.runCount)) ? Number(summary.runCount) : null, evidenceRefs: [] },
          { label: '发现新对局', value: Number.isFinite(Number(summary.newMatchCount)) ? Number(summary.newMatchCount) : null, evidenceRefs: [] },
          { label: 'Telemetry 新拉取并写入缓存', value: Number.isFinite(Number(summary.fetchedCount)) ? Number(summary.fetchedCount) : null, evidenceRefs: [] },
          { label: 'Telemetry 命中缓存', value: Number.isFinite(Number(summary.cacheHitCount)) ? Number(summary.cacheHitCount) : null, evidenceRefs: [] },
          { label: '暂不可用', value: Number.isFinite(unavailableCount) ? unavailableCount : null, evidenceRefs: [] },
          { label: '等待后续重试', value: Number.isFinite(pendingCount) ? pendingCount : null, evidenceRefs: [] },
          { label: '异常对局', value: failedMatchIds.length, evidenceRefs: [] },
        ],
        summary: noRuns ? '当天没有定时同步批次记录。'
          : incomplete ? '部分批次仍有未同步的对局。' : '已汇总当天的定时同步批次。',
        dataUpdatedAt: asOf,
        occurredAt: asOf,
        worldLineClosing: true,
      }),
    },
  };
}

function configString(config: PluginConfig, key: keyof PluginConfig, envKey: string): string | undefined {
  const configured = config[key];
  return typeof configured === 'string' && configured.trim() ? configured.trim() : process.env[envKey]?.trim() || undefined;
}

function readLabTeam(path: string | undefined) {
  if (!path) throw new Error('team_config_file_required');
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    throw new Error('team_config_unreadable');
  }
  const team = assertTeamConfig(raw);
  const selected = record(raw)?.clipsPlayerId;
  const clipsPlayerId = team.players.find(player => player.id === selected)?.id ?? null;
  return { team, clipsPlayerId };
}

function makeService(config: PluginConfig): PubgDomainService {
  const databasePath = configString(config, 'databasePath', 'PUBG_DATABASE_PATH') ?? '/data/pubg.sqlite';
  const archiveDirectory = configString(config, 'telemetryArchiveDir', 'PUBG_TELEMETRY_ARCHIVE_DIR') ?? '/var/lib/amadeus/pubg-telemetry-archive';
  const teamConfigFile = configString(config, 'teamConfigFile', 'PUBG_TEAM_CONFIG_FILE');
  const { team, clipsPlayerId } = readLabTeam(teamConfigFile);
  const apiKeyFile = configString(config, 'apiKeyFile', 'PUBG_API_KEY_FILE');
  const rawApiKey = apiKeyFile ? readFileSync(apiKeyFile, 'utf8') : process.env.PUBG_API_KEY;
  const apiKey = normalizePubgApiKey(rawApiKey) || undefined;
  const apiBaseUrl = configString(config, 'apiBaseUrl', 'PUBG_API_BASE_URL');
  const apiClient = apiKey
    ? new LabPubgApiClient({ apiKey, ...(apiBaseUrl ? { baseUrl: apiBaseUrl } : {}) })
    : undefined;
  const teamContext = createTeamContext('private', team);
  const sqlite = new SqlitePubgRepository(databasePath);
  const repository = apiClient
    ? new LabTelemetryRepository(sqlite, teamContext, clipsPlayerId)
    : new SqlitePubgRepositoryAdapter(sqlite, teamContext);
  const service = new PubgDomainService({
    teamContext,
    repository,
    ...(apiClient ? {
      apiClient,
      telemetryWorker: new TelemetryWorker({
        team, store: repository,
        downloader: new LabTelemetryDownloader({
          apiKey: apiClient.apiKey, baseUrl: apiClient.baseUrl, archive: new RawTelemetryArchive(archiveDirectory),
        }),
      }),
    } : {}),
    ...(configString(config, 'timezone', 'PUBG_TIMEZONE') ? { timezone: configString(config, 'timezone', 'PUBG_TIMEZONE') } : {}),
    ...(configString(config, 'businessDayStart', 'PUBG_BUSINESS_DAY_START') ? { businessDayStart: configString(config, 'businessDayStart', 'PUBG_BUSINESS_DAY_START') } : {}),
    ...(config.maxMatches ? { maxMatches: config.maxMatches } : {}),
    ...(config.freshnessMs ? { freshnessMs: config.freshnessMs } : {}),
  });
  sources.set(service,{db:sqlite,api:apiClient,archive:new RawTelemetryArchive(archiveDirectory)});
  return service;
}

function serviceFor(config: PluginConfig): PubgDomainService {
  const databasePath = configString(config, 'databasePath', 'PUBG_DATABASE_PATH') ?? '/data/pubg.sqlite';
  const archiveDirectory = configString(config, 'telemetryArchiveDir', 'PUBG_TELEMETRY_ARCHIVE_DIR') ?? '/var/lib/amadeus/pubg-telemetry-archive';
  const teamConfigFile = configString(config, 'teamConfigFile', 'PUBG_TEAM_CONFIG_FILE') ?? '';
  const apiBaseUrl = configString(config, 'apiBaseUrl', 'PUBG_API_BASE_URL') ?? '';
  const key = JSON.stringify({ databasePath, archiveDirectory, teamConfigFile, apiBaseUrl });
  const current = serviceCache.get(key);
  if (current) return current;
  const service = makeService(config);
  serviceCache.set(key, service);
  return service;
}

function identityConfigString(config: PluginConfig, key: 'identityDatabasePath' | 'identityPresetsFile', envKey: string): string | undefined {
  const configured = config[key];
  return typeof configured === 'string' && configured.trim() ? configured.trim() : process.env[envKey]?.trim() || undefined;
}

function identityFor(config: PluginConfig): IdentityStore {
  const databasePath = identityConfigString(config, 'identityDatabasePath', 'IDENTITY_DATABASE_PATH') ?? '/data/identity.sqlite';
  const presetsFile = identityConfigString(config, 'identityPresetsFile', 'IDENTITY_PRESETS_FILE');
  const key = `${databasePath}\u0000${presetsFile ?? ''}`;
  const existing = identityStoreCache.get(key);
  if (existing) {
    if (presetsFile) existing.refreshPresets(presetsFile);
    return existing;
  }
  const store = new IdentityStore(databasePath, presetsFile ? { presetsFile } : {});
  identityStoreCache.set(key, store);
  return store;
}

function stripIdentityFields(input: IdentitySubjectInput): Omit<IdentitySubjectInput, 'personIds' | 'personAliases' | 'team'> {
  const { personIds: _personIds, personAliases: _personAliases, team: _team, ...rest } = input;
  return rest;
}

function subjectError(code: string, reason: string): ToolEnvelope {
  return {
    status: 'error',
    data: {},
    coverage: {
      status: 'SOURCE_UNAVAILABLE',
      complete: false,
      coverageStart: null,
      coverageEnd: null,
      checkedAt: new Date().toISOString(),
      failedMatchIds: [],
      sourceUnavailable: false,
      freshness: 'unknown',
    },
    asOf: new Date().toISOString(),
    metricVersion: 'pubg-metrics-v1',
    queryResolved: { tool: PLUGIN_ID, identity: 'required' },
    evidenceRefs: { matchIds: [], playerIds: [], fields: [], calculation: 'identity_resolution' },
    error: { code, retryable: false, reason },
  };
}

function accountIdsForPerson(person: PersonSnapshot, service: PubgDomainService): { playerIds: string[]; playerNames: string[] } {
  const accounts = person.externalAccounts.filter((account) => account.provider.toLowerCase() === 'pubg');
  const playerIds: string[] = [];
  const playerNames: string[] = [];
  for (const account of accounts) {
    const match = service.team.players.find((player) => [player.id, player.name, ...player.aliases].some((value) => value.toLocaleLowerCase() === account.externalId.toLocaleLowerCase()));
    if (match) playerIds.push(match.id);
    else playerNames.push(account.externalId);
  }
  return { playerIds: [...new Set(playerIds)], playerNames: [...new Set(playerNames)] };
}

async function resolvePersonAccounts(
  personIds: string[],
  service: PubgDomainService,
  config: PluginConfig,
  sessionId: string,
  signal?: AbortSignal,
): Promise<{ playerIds: string[]; playerNames: string[] } | ToolEnvelope> {
  const store = identityFor(config);
  const playerIds: string[] = [];
  const unresolvedNames: string[] = [];
  for (const personId of [...new Set(personIds.map((value) => value.trim()).filter(Boolean))]) {
    const person = store.getPerson(personId);
    if (!person) return subjectError('identity_person_not_found', personId);
    const accounts = accountIdsForPerson(person, service);
    if (!accounts.playerIds.length && !accounts.playerNames.length) return subjectError('identity_pubg_account_unbound', person.displayName);
    playerIds.push(...accounts.playerIds);
    unresolvedNames.push(...accounts.playerNames);
  }
  if (unresolvedNames.length) {
    const resolved = await service.resolvePlayers({ sessionId, playerNames: [...new Set(unresolvedNames)], ...(signal ? { signal } : {}) });
    const data = resolved.data && typeof resolved.data === 'object' ? resolved.data as Record<string, unknown> : {};
    const matches = Array.isArray(data.matches) ? data.matches : [];
    const resolvedIds = matches.flatMap((value) => {
      if (!value || typeof value !== 'object') return [];
      const accountId = (value as Record<string, unknown>).accountId;
      return typeof accountId === 'string' && accountId.trim() ? [accountId.trim()] : [];
    });
    if (resolved.status !== 'ok' || resolvedIds.length !== unresolvedNames.length) {
      return subjectError('identity_pubg_account_unresolved', unresolvedNames.join(','));
    }
    playerIds.push(...resolvedIds);
  }
  return { playerIds: [...new Set(playerIds)], playerNames: [] };
}

export async function prepareIdentitySubject(
  service: PubgDomainService,
  config: PluginConfig,
  input: IdentitySubjectInput,
  toolContext: OpenClawPluginToolContext,
  sessionId: string,
  signal?: AbortSignal,
): Promise<IdentitySubjectInput | ToolEnvelope> {
  const explicitPlayerIds = input.playerIds?.length ?? 0;
  const explicitPlayerNames = input.playerNames?.length ?? 0;
  const explicitPersons = input.personIds?.length ?? 0;
  const explicitAliases = input.personAliases?.length ?? 0;
  if (input.team === true) {
    if (explicitPlayerIds || explicitPlayerNames || explicitPersons || explicitAliases) return subjectError('identity_subject_conflict', 'team cannot be combined with another subject');
    return { ...stripIdentityFields(input), playerIds: service.team.players.map((player) => player.id) };
  }
  if (explicitPlayerIds || explicitPlayerNames) {
    if (explicitPersons || explicitAliases) return subjectError('identity_subject_conflict', 'personIds/personAliases cannot be combined with playerIds or playerNames');
    return stripIdentityFields(input);
  }
  if (explicitPersons && explicitAliases) {
    return subjectError('identity_subject_conflict', 'personIds cannot be combined with personAliases');
  }
  let personIds = input.personIds;
  if (!personIds?.length && explicitAliases) {
    const context = openClawConversationAdapter.adapt(toolContext, sessionId).identityContext;
    const store = identityFor(config);
    const resolvedIds: string[] = [];
    for (const rawAlias of input.personAliases ?? []) {
      const alias = rawAlias.trim();
      if (!alias) continue;
      const resolution = store.resolve({ type: 'alias', alias }, context);
      if (resolution.status !== 'resolved' || !resolution.person) {
        return subjectError('identity_alias_unresolved', resolution.reason ?? alias);
      }
      resolvedIds.push(resolution.person.personId);
    }
    if (!resolvedIds.length) return subjectError('identity_alias_unresolved', 'empty_person_aliases');
    personIds = [...new Set(resolvedIds)];
  }
  if (!personIds?.length) {
    const context = openClawConversationAdapter.adapt(toolContext, sessionId).identityContext;
    const resolution: IdentityResolution = identityFor(config).resolve({ type: 'self' }, context);
    if (resolution.status !== 'resolved' || !resolution.person) {
      return subjectError('identity_sender_unbound', resolution.reason ?? 'current sender is not bound to a canonical Person');
    }
    personIds = [resolution.person.personId];
  }
  const accounts = await resolvePersonAccounts(personIds, service, config, sessionId, signal);
  if (!('playerIds' in accounts)) return accounts;
  return { ...stripIdentityFields(input), playerIds: accounts.playerIds, ...(accounts.playerNames.length ? { playerNames: accounts.playerNames } : {}) };
}

function contextSessionId(input: { sessionId?: string }, toolContext: OpenClawPluginToolContext): string {
  return openClawConversationAdapter.adapt(toolContext, input.sessionId).sessionId;
}

function argumentError(toolName: string, code: string, reason: string): ToolEnvelope {
  const now = new Date().toISOString();
  return {
    status: 'error',
    data: {},
    coverage: {
      status: 'OK',
      complete: false,
      coverageStart: null,
      coverageEnd: null,
      checkedAt: now,
      failedMatchIds: [],
      sourceUnavailable: false,
      freshness: 'unknown',
    },
    asOf: now,
    metricVersion: 'pubg-metrics-v1',
    queryResolved: { tool: toolName },
    evidenceRefs: { matchIds: [], playerIds: [], fields: [], calculation: 'pubg_plugin_validation' },
    error: { code, retryable: true, reason },
  };
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
}

function validateSelector(
  toolName: string,
  raw: unknown,
  allowedTypes: readonly SelectorKind[],
): { selector: ToolSelectorInput } | { error: ToolEnvelope } {
  const candidate = record(raw);
  const type = typeof candidate?.type === 'string' ? candidate.type : undefined;
  if (!candidate || !type || !(allowedTypes as readonly string[]).includes(type)) {
    return {
      error: argumentError(
        toolName,
        'invalid_selector',
        `selector.type must be one of ${allowedTypes.join(', ')}`,
      ),
    };
  }
  if (type === 'relative_period') {
    const value = nonEmptyString(candidate.value);
    if (!value) {
      return {
        error: argumentError(
          toolName,
          'invalid_selector',
          'selector with type="relative_period" requires a non-empty value (e.g. "today" or "yesterday")',
        ),
      };
    }
    const label = nonEmptyString(candidate.label);
    return { selector: { type: 'relative_period', value, ...(label ? { label } : {}) } };
  }
  if (type === 'time_range') {
    const from = nonEmptyString(candidate.from);
    const to = nonEmptyString(candidate.to);
    if (!from || !to) {
      return {
        error: argumentError(
          toolName,
          'invalid_selector',
          'selector with type="time_range" requires non-empty from and to',
        ),
      };
    }
    const timezone = nonEmptyString(candidate.timezone);
    const businessDayStart = nonEmptyString(candidate.businessDayStart);
    return {
      selector: {
        type: 'time_range',
        from,
        to,
        ...(timezone ? { timezone } : {}),
        ...(businessDayStart ? { businessDayStart } : {}),
      },
    };
  }
  if (type === 'last_n_matches') {
    const count = candidate.count;
    if (typeof count !== 'number' || !Number.isInteger(count) || count < 1 || count > 100) {
      return {
        error: argumentError(
          toolName,
          'invalid_selector',
          'selector with type="last_n_matches" requires an integer count in 1..100',
        ),
      };
    }
    const offset = candidate.offset;
    if (offset !== undefined && (typeof offset !== 'number' || !Number.isInteger(offset) || offset < 0 || offset > 1000)) {
      return {
        error: argumentError(
          toolName,
          'invalid_selector',
          'selector with type="last_n_matches" requires an integer offset in 0..1000',
        ),
      };
    }
    return { selector: { type: 'last_n_matches', count, ...(offset !== undefined ? { offset } : {}) } };
  }
  const resultSetId = nonEmptyString(candidate.resultSetId);
  if (!resultSetId) {
    return {
      error: argumentError(
        toolName,
        'invalid_selector',
        'selector with type="result_set" requires a non-empty resultSetId',
      ),
    };
  }
  return { selector: { type: 'result_set', resultSetId } };
}

function runtimeError(error: unknown): ToolEnvelope {
  const apiError = error instanceof PubgApiError;
  const errorDetails = apiError
    ? { code: error.code, retryable: error.retryable, reason: error.message }
    : { code: 'plugin_runtime_error', retryable: false, reason: 'PUBG plugin configuration or execution failed' };
  return {
    status: 'error',
    data: {},
    coverage: {
      status: 'SOURCE_UNAVAILABLE',
      complete: false,
      coverageStart: null,
      coverageEnd: null,
      checkedAt: new Date().toISOString(),
      failedMatchIds: [],
      sourceUnavailable: true,
      freshness: 'unknown',
    },
    asOf: new Date().toISOString(),
    metricVersion: 'pubg-metrics-v1',
    queryResolved: { tool: PLUGIN_ID },
    evidenceRefs: { matchIds: [], playerIds: [], fields: [], calculation: 'pubg_plugin_runtime' },
    error: errorDetails,
  };
}

function teamDamageGuide(groupReport: boolean, completeWithHits: boolean): string {
  const card = '仅统计竞技，次数和伤害为选定时段累计值，不推断动机。把 displayText 原样发出，不要压缩掉分层或改动其中数字';
  const link = '若有 🔗 分享链接，原样保留在最后一行。';
  const unknown = '数据不完整时说明总量未知，未知不是 0。';
  if (!groupReport) {
    return card + '；可在卡片上方或下方附 1～2 句简短的 Kurisu 风格吐槽或点评（严禁编造未出现的次数、伤害或原因）。'
      + comparisonGuide + commentaryAddressRule + unknown + link;
  }
  return card + '。' + (completeWithHits ? teamRoastStyle + '把这段放在卡片前。' : '只发卡片。' + unknown) + link;
}

type UnknownRecord = Record<string, unknown>;
type DamageDirectionLine = {
  actor: string;
  victim: string;
  count?: number;
  damage?: number;
  knownCount?: number;
  knownDamage?: number;
  complete: boolean;
};

function record(value: unknown): UnknownRecord | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as UnknownRecord : undefined;
}

// Derived rates in the shared presentation can count player appearances
// against distinct matches. A lookup needs only the requested metrics and base.
function focusedStats(details: UnknownRecord, metrics: readonly string[]) {
  const view = record(details.presentation);
  if (view?.type !== 'pubg_stats' || !Array.isArray(view.rows)) return details.displayText;
  const fields = new Set(['matches', ...metrics]);
  const rows = view.rows.map(item => {
    const row = record(item);
    const values = Object.entries(record(row?.values) ?? {}).filter(([key]) => fields.has(key));
    return { label: row?.label, values: Object.fromEntries(values) };
  });
  return { groupBy: view.groupBy, rows, range: details.dataSourceRange, asOf: details.asOf };
}

function finite(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function participantName(value: unknown): string | undefined {
  if (typeof value === 'string' && value) return value;
  const row = record(value);
  return typeof row?.name === 'string' ? row.name : typeof row?.playerId === 'string' ? row.playerId : undefined;
}

const TEAM_DAMAGE_RANK_BADGE = ['🥇', '🥈', '🥉'] as const;

type ActionBucket = { label: string; count: number };

function teamDamageActionText(source: unknown, meleeKind: unknown): { key: string; verb: string; unit: string } {
  if (source === 'MELEE') {
    if (meleeKind === 'KICK') return { key: 'MELEE:KICK', verb: '踢', unit: '脚' };
    if (meleeKind === 'PUNCH') return { key: 'MELEE:PUNCH', verb: '打', unit: '拳' };
    return { key: 'MELEE:OTHER', verb: '近战', unit: '次' };
  }
  if (source === 'GUN') return { key: 'GUN', verb: '枪击', unit: '次' };
  if (source === 'EXPLOSIVE') return { key: 'EXPLOSIVE', verb: '炸', unit: '次' };
  if (source === 'VEHICLE') return { key: 'VEHICLE', verb: '撞', unit: '次' };
  return { key: 'OTHER', verb: '误伤', unit: '次' };
}

function directionActionsByPair(rawData: UnknownRecord, rawDirections: UnknownRecord[]): Map<string, ActionBucket[]> {
  const idToName = new Map<string, string>();
  for (const row of rawDirections) {
    const actor = record(row.actor);
    const victim = record(row.victim);
    if (typeof actor?.playerId === 'string' && typeof actor.name === 'string') idToName.set(actor.playerId, actor.name);
    if (typeof victim?.playerId === 'string' && typeof victim.name === 'string') idToName.set(victim.playerId, victim.name);
  }
  const byPair = new Map<string, Map<string, { verb: string; unit: string; count: number }>>();
  const matches = Array.isArray(rawData.matches) ? rawData.matches : [];
  for (const match of matches) {
    const matchRow = record(match);
    const facts = Array.isArray(matchRow?.teamDamage) ? matchRow.teamDamage : [];
    for (const rawFact of facts) {
      const fact = record(rawFact);
      if (!fact) continue;
      const actorId = typeof fact.actorPlayerId === 'string' ? fact.actorPlayerId : undefined;
      const victimId = typeof fact.victimPlayerId === 'string' ? fact.victimPlayerId : undefined;
      const actorName = (actorId ? idToName.get(actorId) : undefined) ?? participantName(fact.actor) ?? actorId;
      const victimName = (victimId ? idToName.get(victimId) : undefined) ?? participantName(fact.victim) ?? victimId;
      const hits = finite(fact.hitCount);
      if (!actorName || !victimName || !hits || hits <= 0) continue;
      const pairKey = `${actorName}\u0000${victimName}`;
      const pairMap = byPair.get(pairKey) ?? new Map();
      const action = teamDamageActionText(fact.source, fact.meleeKind);
      const bucket = pairMap.get(action.key) ?? { verb: action.verb, unit: action.unit, count: 0 };
      bucket.count += Math.round(hits);
      pairMap.set(action.key, bucket);
      byPair.set(pairKey, pairMap);
    }
  }
  const result = new Map<string, ActionBucket[]>();
  for (const [pairKey, pairMap] of byPair) {
    const sorted = [...pairMap.values()]
      .sort((left, right) => right.count - left.count || left.verb.localeCompare(right.verb))
      .map((item) => ({ label: `${item.verb}${item.count}${item.unit}`, count: item.count }));
    result.set(pairKey, sorted);
  }
  return result;
}

function compactTeamDamageReply(reply: UnknownRecord, envelope: ToolEnvelope, groupReport: boolean) {
  const candidate = record(reply.presentation);
  if (candidate?.type !== 'pubg_team_damage' || (envelope.status !== 'ok' && envelope.status !== 'partial')) return undefined;
  const presentation = candidate as unknown as PubgTeamDamagePresentation;
  const originalText = typeof reply.displayText === 'string' ? reply.displayText : '';
  const title = originalText.split(/\r?\n/u)[0]?.trim() || `🥊 ${presentation.headline}`;
  const shareLine = originalText.split(/\r?\n/u).map((line) => line.trim()).reverse().find((line) => /^🔗\s+https?:\/\/\S+$/u.test(line));
  const rawData = record(envelope.data) ?? {};
  const rawDirections = Array.isArray(rawData.directions) ? rawData.directions.map((item) => record(item) ?? {}) : [];
  const totalCount = finite(rawData.totalHitCount);
  const totalDamage = finite(rawData.totalDamage);
  const complete = envelope.status === 'ok' && presentation.status === 'ok' && rawData.complete === true &&
    envelope.coverage?.complete === true && totalCount !== undefined && totalDamage !== undefined;

  const directions: DamageDirectionLine[] = presentation.directions.map((direction, index) => {
    const raw = rawDirections.find((item) => participantName(item.actor) === direction.actor && participantName(item.victim) === direction.victim) ?? rawDirections[index] ?? {};
    const rawActor = record(raw.actor);
    const rawVictim = record(raw.victim);
    const belongs = (!rawActor || participantName(raw.actor) === direction.actor) && (!rawVictim || participantName(raw.victim) === direction.victim);
    const source = belongs ? raw : {};
    const directionComplete = complete && direction.complete === true && source.complete !== false;
    return {
      actor: direction.actor,
      victim: direction.victim,
      ...(directionComplete ? { count: finite(direction.hitCount) ?? finite(source.hitCount) } : {}),
      ...(directionComplete ? { damage: finite(direction.damage) ?? finite(source.damage) } : {}),
      ...(finite(source.knownHitCount) !== undefined || finite(direction.knownHitCount) !== undefined || finite(source.hitCount) !== undefined || finite(direction.hitCount) !== undefined
        ? { knownCount: finite(source.knownHitCount) ?? finite(direction.knownHitCount) ?? finite(source.hitCount) ?? finite(direction.hitCount) } : {}),
      ...(finite(source.knownDamage) !== undefined || finite(direction.knownDamage) !== undefined || finite(source.damage) !== undefined || finite(direction.damage) !== undefined
        ? { knownDamage: finite(source.knownDamage) ?? finite(direction.knownDamage) ?? finite(source.damage) ?? finite(direction.damage) } : {}),
      complete: directionComplete,
    };
  });

  const actors = new Map<string, { actor: string; directions: DamageDirectionLine[]; complete: boolean; knownCount?: number; knownDamage?: number; count?: number; damage?: number }>();
  for (const direction of directions) {
    const actor = actors.get(direction.actor) ?? { actor: direction.actor, directions: [], complete: complete };
    actor.directions.push(direction);
    actor.complete &&= direction.complete;
    actors.set(direction.actor, actor);
  }
  const explicitTotals = presentation.actorTotals ?? [];
  for (const total of explicitTotals) {
    const actor = actors.get(total.actor) ?? { actor: total.actor, directions: [], complete: complete };
    actor.complete = complete && total.complete;
    actor.knownCount = finite(total.knownHitCount);
    actor.knownDamage = finite(total.knownDamage);
    if (actor.complete) {
      actor.count = finite(total.hitCount);
      actor.damage = finite(total.damage);
    }
    actors.set(total.actor, actor);
  }
  for (const actor of actors.values()) {
    if (actor.knownCount === undefined) {
      const counts = actor.directions.map((direction) => direction.knownCount);
      if (counts.some((count) => count !== undefined)) actor.knownCount = counts.reduce<number>((sum, count) => sum + (count ?? 0), 0);
    }
    if (actor.knownDamage === undefined) {
      const values = actor.directions.map((direction) => direction.knownDamage);
      if (values.some((value) => value !== undefined)) actor.knownDamage = values.reduce<number>((sum, value) => sum + (value ?? 0), 0);
    }
    if (actor.complete) {
      actor.count ??= actor.directions.every((direction) => direction.count !== undefined)
        ? actor.directions.reduce((sum, direction) => sum + (direction.count ?? 0), 0) : undefined;
      actor.damage ??= actor.directions.every((direction) => direction.damage !== undefined)
        ? actor.directions.reduce((sum, direction) => sum + (direction.damage ?? 0), 0) : undefined;
    }
  }

  const countText = (value: number | undefined, known: number | undefined, isComplete: boolean): string =>
    isComplete && value !== undefined ? `${Math.round(value)}次` : known !== undefined ? `已确认${Math.round(known)}次` : '次数未知';
  const damageText = (value: number | undefined, known: number | undefined, isComplete: boolean): string =>
    isComplete && value !== undefined ? `${formatMetricNumber('damage', value)}伤害` : known !== undefined ? `已知${formatMetricNumber('damage', known)}伤害` : '伤害未知';
  const dataRange = record(reply.dataSourceRange);
  const rangeText = typeof dataRange?.fromLocal === 'string' && typeof dataRange.toLocal === 'string'
    ? `${dataRange.fromLocal} ~ ${dataRange.toLocal}` : undefined;
  const updatedText = typeof reply.dataUpdatedAtLocal === 'string' ? reply.dataUpdatedAtLocal : undefined;
  const rawKnownCount = finite(rawData.knownHitCount);
  const rawKnownDamage = finite(rawData.knownDamage);
  const knownTotalCount = rawKnownCount ?? (directions.length && directions.every((direction) => direction.knownCount !== undefined)
    ? directions.reduce((sum, direction) => sum + (direction.knownCount ?? 0), 0) : undefined);
  const knownTotalDamage = rawKnownDamage ?? (directions.length && directions.every((direction) => direction.knownDamage !== undefined)
    ? directions.reduce((sum, direction) => sum + (direction.knownDamage ?? 0), 0) : undefined);
  const headlineText = title.replace(/^🥊\s*/u, '');
  const lines = [`🥊 **${headlineText}**`, '', complete
    ? `📊 **总计：** **${Math.round(totalCount)}次** · **${formatMetricNumber('damage', totalDamage)}伤害**`
    : `📊 **已确认：** **${knownTotalCount === undefined ? '次数未知' : `${Math.round(knownTotalCount)}次`}** · **${knownTotalDamage === undefined ? '伤害未知' : `已知${formatMetricNumber('damage', knownTotalDamage)}伤害`}**（完整总量未知，未知不按 0 处理）`];
  const telemetry = record(rawData.telemetry);
  const available = finite(telemetry?.availableMatchCount);
  const requested = finite(telemetry?.requestedMatchCount);
  const progress = !complete && available !== undefined && requested !== undefined &&
    Number.isSafeInteger(available) && Number.isSafeInteger(requested) && available >= 0 && requested > available
    ? `已核对 ${available}/${requested} 场` : undefined;
  const metaParts = [progress, rangeText ? `范围 ${rangeText}` : undefined, updatedText ? `更新 ${updatedText}` : undefined].filter(Boolean);
  if (metaParts.length) lines.push(`🕒 ${metaParts.join(' · ')}`);

  const orderedActors = [...actors.values()].sort((left, right) =>
    (right.knownCount ?? Number.NEGATIVE_INFINITY) - (left.knownCount ?? Number.NEGATIVE_INFINITY) ||
    (right.knownDamage ?? Number.NEGATIVE_INFINITY) - (left.knownDamage ?? Number.NEGATIVE_INFINITY) || left.actor.localeCompare(right.actor));
  const actionMap = directionActionsByPair(rawData, rawDirections);
  if (orderedActors.length) {
    lines.push('', '🎯 **误伤明细**');
    orderedActors.forEach((actor, actorIndex) => {
      if (actorIndex > 0) lines.push('');
      const actorComplete = complete && actor.complete;
      const badge = TEAM_DAMAGE_RANK_BADGE[actorIndex] ?? '🏅';
      lines.push(`${badge} **${actor.actor}** · ${countText(actor.count, actor.knownCount, actorComplete)} / ${damageText(actor.damage, actor.knownDamage, actorComplete)}`);
      actor.directions.sort((left, right) =>
        (right.knownCount ?? Number.NEGATIVE_INFINITY) - (left.knownCount ?? Number.NEGATIVE_INFINITY) ||
        (right.knownDamage ?? Number.NEGATIVE_INFINITY) - (left.knownDamage ?? Number.NEGATIVE_INFINITY) || left.victim.localeCompare(right.victim));
      for (const direction of actor.directions) {
        const directionComplete = complete && direction.complete;
        const actions = actionMap.get(`${direction.actor}\u0000${direction.victim}`);
        const hitSummary = actions?.length
          ? `${directionComplete ? '' : '已确认'}${actions.map((item) => item.label).join('、')}`
          : countText(direction.count, direction.knownCount, directionComplete);
        lines.push(`  └ ${direction.victim}：${hitSummary} · ${damageText(direction.damage, direction.knownDamage, directionComplete)}`);
      }
    });
  } else {
    lines.push('', complete && totalCount === 0 && totalDamage === 0
      ? '✨ 这段时间没有记录到队友误伤。' : '⚠️ 暂无可核对的误伤方向。');
  }

  const extras: string[] = [];
  if (complete && presentation.ledger?.highlights.length) {
    for (const highlight of presentation.ledger.highlights) extras.push(`🔥 **名场面：** ${highlight.label} · ${highlight.hitCount}次 / ${formatMetricNumber('damage', highlight.damage)}伤害`);
  }
  if (complete && presentation.ledger?.quiet.length) extras.push(`😇 **清白：** ${presentation.ledger.quiet.join('、')}（0次主动队内输出）`);
  if (extras.length) lines.push('', ...extras);
  if (shareLine) lines.push('', shareLine);
  else {
    const replyLink = record(reply.replyLink);
    if (replyLink?.kind === 'share' && typeof replyLink.url === 'string') lines.push('', `🔗 ${replyLink.url}`);
  }
  const completeWithHits = complete && !envelope.error && envelope.coverage?.status === 'OK' && totalCount > 0 &&
    directions.length > 0 && directions.every(row => row.complete && row.count !== undefined && row.damage !== undefined) &&
    orderedActors.every(actor => actor.complete);
  return { displayText: lines.join('\n'), replyGuide: teamDamageGuide(groupReport, completeWithHits) };
}

/*
 * Presentation and share construction stay in @rine-kit/pubg-reply. Lab applies a compact chat-only rendering for
 * team damage after that shared result is built; the original envelope and presentation remain intact.
 */
const SLIM_PUBG_DISPLAY_TOOLS = new Set(['pubg_query_stats', 'pubg_compare_stats', 'pubg_query_team_damage']);
const STATS_EXAMPLE_SUFFIX = KURISU_REPLY_EXAMPLES.stats && `\n\n${KURISU_REPLY_EXAMPLES.stats}`;

export function jsonToolResult(
  name: string, envelope: ToolEnvelope, fallbackTimezone = 'Asia/Shanghai', share?: ShareAppender, groupReport = false, mobile?: string, wireLimit = 18000,
): ReturnType<typeof textResult> {
  const shared = sharedJsonToolResult(name, envelope, fallbackTimezone, share && ((source, text, zone, view) =>
    view.type === 'pubg_status' && view.errorCode === 'presentation_invalid'
      ? { text } : share(source, text, zone, view))) as Record<string, unknown>;
  if (record(shared.presentation)?.errorCode === 'presentation_invalid') {
    const error = { code: 'presentation_invalid', retryable: false, reason: '复盘展示校验失败，不能引用本次结果。' };
    return textResult(JSON.stringify({ status: 'error', error, displayText: error.reason }),
      { ...shared, status: 'error', error, displayText: error.reason });
  }
  if (mobile && name === 'pubg_query_stats' && shared.status === 'ok' && record(shared.coverage)?.complete === true) {
    shared.displayText=mobile;
    shared.replyGuide = '团队战绩和玩家排名都先原样输出完整 displayText，保留首行标题、单行汇总、各玩家列表和冠军队对比，再另起一段点评。排名按卡片的指标和方向，点明榜首或并列，不按 KD 重排，不引用无关的硬件数据。链接由系统附加。单项追问按问题直接作答。' + teamRoastStyle;
  }
  if (envelope.error?.code === 'invalid_selector') {
    shared.replyGuide = `工具参数缺少或无效（${envelope.error.reason}）：请修正参数后立即重新调用工具（例如今日/昨日传 selector: { type: "relative_period", value: "today" }），不要把参数错误说成官方数据源故障。`;
  }
  if (name === 'pubg_query_team_damage' && envelope.status === 'error') {
    if (envelope.error?.code === 'team_damage_source_conflict') {
      shared.replyGuide = '筛选参数冲突。仅 MELEE 可指定具体的 meleeKind。查全部误伤时，省略 actorPlayer、victimPlayer、source、meleeKind，或都填 ALL。按原问题修正后最多再查一次，禁止用相同参数重试。';
      shared.displayText = '误伤筛选条件冲突，未取得本次记录。';
    } else if (envelope.error?.code === 'team_damage_direction_incomplete') {
      shared.displayText = '误伤查询缺少一方队员，未取得本次记录。';
      shared.replyGuide = '指定方向须同时给出两位不同的队员。查全部方向时同时省略 actorPlayer 和 victimPlayer。不要重复错误参数。';
    }
  }
  // The host truncates large text blocks mid-JSON. Keep the evidence receipt
  // parseable and retain the full domain result in details for local consumers.
  const period = name === 'pubg_get_period_review';
  const search = name === 'pubg_search_matches';
  if (period || search || name === 'pubg_get_review_facts') {
    const data = record(shared.data);
    const reviews = data?.reviews;
    const verified = period && Array.isArray(reviews)
      ? reviews.filter(row => row?.status === 'ok' && row.data?.facts && !row.error).length : 0;
    const partial = record(shared.presentation)?.type === 'pubg_period_review' && verified > 0 && shared.status === 'partial' &&
      record(shared.error)?.code === 'period_review_partial';
    const tactics = record(data?.tactics);
    if (partial || tactics || JSON.stringify(shared).length > wireLimit) {
      const { status, asOf, metricVersion, resultSetId, replyLink, error, displayText, replyGuide, dataSourceRange } = shared;
      const coverage = record(shared.coverage);
      const payload = {
        status, asOf, metricVersion, resultSetId, replyLink, dataSourceRange,
        coverage: { status: coverage?.status, complete: coverage?.complete, freshness: coverage?.freshness },
        ...(partial ? { warning: error, verifiedMatches: verified } : { error }),
        replyGuide: partial ? '必须注明遥测不完整，只报告已有证据的结果，缺失不算零。全期总数请另查 pubg_query_stats。' : replyGuide,
        ...(search ? { total: data?.total, page: data?.page, hasMore: data?.hasMore,
          matchIds: Array.isArray(data?.matches) ? data.matches.map(row => row.matchId) : [] } : {}),
        displayText,
      };
      const detail = partial ? { ...shared, data: { ...data, warning: error } } : shared;
      if (partial) delete detail.error;
      if (tactics && Array.isArray(tactics.rows) && (partial || (status === 'ok' && !error))) {
        const rows = [...tactics.rows];
        while (rows.length) {
          const complete = rows.length === tactics.total && rows.every(row => row?.champion);
          const effective = complete ? status : rows.some(Boolean) ? 'partial' : 'error';
          const wire = JSON.stringify({ ...payload, status: effective,
            displayText: undefined, verifiedMatches: rows.filter(Boolean).length, tactics: { ...tactics, rows, totals: tacticsTotals(rows) },
            replyGuide: tacticsReplyGuide });
          if (wire.length <= wireLimit) return textResult(wire, { ...detail, status: effective });
          rows.pop();
        }
        return textResult(JSON.stringify({ status: 'error', replyGuide: '战术明细过长，请缩小范围。' }), { ...detail, status: 'error' });
      }
      let wire = JSON.stringify(payload);
      if (wire.length > wireLimit && period && verified > 0 && Array.isArray(reviews) &&
          (partial || (status === 'ok' && !error && verified === reviews.length))) {
        const weapons = record(data?.weaponSummary);
        const totals = Array.isArray(weapons?.totals) ? weapons.totals : [];
        const summary = {
          ...payload, displayText: undefined, omitted: 'per_match_details',
          reviewedMatches: reviews.length, verifiedMatches: verified,
          weaponCoverageComplete: weapons?.complete === true,
          replyGuide: '仅报告已核验场次和已有汇总。必须注明覆盖缺口，未核验不代表没有遥测，缺失不算零。逐场明细需缩小范围重查。',
        };
        wire = JSON.stringify({ ...summary, weaponTotals: totals });
        if (wire.length > wireLimit) wire = JSON.stringify({ ...summary, omitted: 'per_match_details_and_totals' });
      }
      if (wire.length > wireLimit) {
        wire = JSON.stringify({ ...payload, displayText: undefined, omitted: true, status: 'error',
          replyGuide: '明细过长，请缩小范围重查，不得推断未提供的数值。' });
      }
      return textResult(wire, detail);
    }
  }
  const damageReply = compactTeamDamageReply(shared, envelope, groupReport);
  if (!damageReply) {
    if (SLIM_PUBG_DISPLAY_TOOLS.has(name) && typeof shared.displayText === 'string' && shared.displayText.trim()) {
      const presentation = record(shared.presentation);
      let replyGuide = typeof shared.replyGuide === 'string' ? shared.replyGuide : undefined;
      if (
        name === 'pubg_query_stats' && presentation?.type === 'pubg_stats' &&
        (shared.status === 'ok' || shared.status === 'partial') &&
        STATS_EXAMPLE_SUFFIX && replyGuide?.endsWith(STATS_EXAMPLE_SUFFIX) &&
        Array.isArray(presentation.rows) && presentation.rows.length > 0 &&
        shared.displayText.match(/^• \*\*出战 .+\n• 个人数据：.+/gmu)?.length === presentation.rows.length
      ) {
        replyGuide = replyGuide.slice(0, -STATS_EXAMPLE_SUFFIX.length);
      }
      const modelPayload = {
        ...(mobile && shared.displayText===mobile ? {cardVersion:2} : {}),
        displayText: shared.displayText,
        replyGuide,
        status: shared.status,
        asOf: shared.asOf,
        metricVersion: shared.metricVersion,
        replyLink: shared.replyLink,
        ...(shared.coverage !== undefined ? { coverage: shared.coverage } : {}),
        ...(shared.presentation !== undefined ? { presentation: shared.presentation } : {}),
        ...(shared.error !== undefined ? { error: shared.error } : {}),
      };
      return textResult(JSON.stringify(modelPayload), shared);
    }
    return textResult(JSON.stringify(shared), shared);
  }
  const { displayText: _display, replyGuide: _guide, ...rest } = shared as Record<string, unknown>;
  const fullDetails = { ...damageReply, ...rest };
  const rawData = record(rest.data);
  const slimData = rawData
    ? {
        totalHitCount: rawData.totalHitCount,
        totalDamage: rawData.totalDamage,
        knownHitCount: rawData.knownHitCount,
        knownDamage: rawData.knownDamage,
        complete: rawData.complete,
      }
    : rest.data;
  const modelPayload = {
    ...damageReply,
    status: rest.status,
    asOf: rest.asOf,
    metricVersion: rest.metricVersion,
    replyLink: rest.replyLink,
    presentation: rest.presentation,
    ...(rest.error !== undefined ? { error: rest.error } : {}),
    ...(slimData !== undefined ? { data: slimData } : {}),
  };
  return textResult(JSON.stringify(modelPayload), fullDetails);
}

const shareStores = new Map<string, SqlitePubgRepository>();
const shareSquads = new Map<string, string>();

/** Appends the share link to query answers when the plugin knows the Intelligence Lab origin (reviewPageBaseUrl). */
function queryShareFor(name: string, config: PluginConfig): ShareAppender | undefined {
  const shareBaseUrl = configString(config, 'reviewPageBaseUrl', 'PUBG_REVIEW_PAGE_BASE_URL');
  if (!shareBaseUrl) return undefined;
  const databasePath = configString(config, 'databasePath', 'PUBG_DATABASE_PATH') ?? '/data/pubg.sqlite';
  const teamConfigFile = configString(config, 'teamConfigFile', 'PUBG_TEAM_CONFIG_FILE');
  const squadKey = teamConfigFile ?? '';
  if (!shareSquads.has(squadKey)) shareSquads.set(squadKey, loadTeamConfig({ path: teamConfigFile, required: true }).id);
  return sharedQueryShareFor(name, {
    shareBaseUrl,
    squadId: shareSquads.get(squadKey)!,
    store: () => {
      let store = shareStores.get(databasePath);
      if (!store) { store = new SqlitePubgRepository(databasePath); shareStores.set(databasePath, store); }
      return store;
    },
  });
}

const UpdateParameters = Type.Object({
  snapshotId: Type.String({minLength: 1, maxLength: 64}),
  scope: stringEnum(['latest','original']),
}, {additionalProperties:false});
const updateDescription = 'latest 刷新原范围的比赛索引，unchanged 仅代表比赛记录未变，不核验遥测和段位。original 取固定场次 selector。';

function snapshotOwner(ctx: OpenClawPluginToolContext) {
  if (!ctx.sessionKey && !ctx.sessionId) return '';
  return JSON.stringify([ctx.sessionKey, ctx.sessionId, ctx.agentAccountId, ctx.requesterSenderId]);
}

function withSnapshot(reply: ReturnType<typeof textResult>, info: Awaited<ReturnType<typeof snapshot>>) {
  const block = reply.content[0];
  if (!info || block?.type !== 'text') return reply;
  const data = JSON.parse(block.text);
  if (data.status === 'error') return reply;
  return textResult(JSON.stringify({...data, snapshot:info}), {...reply.details as object, snapshot:info});
}

function makeTool<Schema extends TypeSchema>(
  name: string,
  description: string,
  parameters: Schema,
  config: PluginConfig,
  toolContext: OpenClawPluginToolContext,
  requiresIdentitySubject: boolean,
  execute: (service: PubgDomainService, input: Static<Schema>, sessionId: string, signal?: AbortSignal) => Promise<ToolEnvelope>,
): AnyAgentTool {
  return {
    name,
    label: name,
    description,
    ...(DIRECT_ONLY_TOOL_NAMES.has(name) ? { catalogMode: 'direct-only' as const } : {}),
    parameters,
    outputSchema: ToolOutputSchema,
    async execute(_toolCallId, rawParams, signal) {
      try {
        const groupReport = name === 'pubg_query_team_damage' &&
          /(?:^|:)whatsapp:(?:[^:]+:)?group:/u.test(toolContext.sessionKey ?? '');
        const input = rawParams as Static<Schema>;
        const displayTimezone = configString(config, 'timezone', 'PUBG_TIMEZONE') ?? 'Asia/Shanghai';
        const service = serviceFor(config);
        const sessionId = contextSessionId(input as { sessionId?: string }, toolContext);
        const prepared = requiresIdentitySubject
          ? await prepareIdentitySubject(service, config, input as Static<Schema> & IdentitySubjectInput, toolContext, sessionId, signal)
          : stripIdentityFields(input as Static<Schema> & IdentitySubjectInput);
        if ('status' in prepared && prepared.status === 'error') return jsonToolResult(name, prepared, displayTimezone);
        const stats = name === 'pubg_query_stats' ? input as QueryStatsParameters : undefined;
        const operation = stats?.operation ?? 'report';
        const tactical = operation === 'review' || operation === 'analysis';
        if (tactical && stats?.team !== true) {
          return jsonToolResult(name, argumentError(name, 'invalid_selector', 'review and analysis require team=true'), displayTimezone);
        }
        // Strict tool adapters can populate all optional fields. Only the
        // explicit operation selects a tactical view or activates filters.
        const domainInput = tactical ? { ...prepared, operation: 'report', groupBy: 'player' } : prepared;
        const result = await observeDiscovery(() => execute(service, domainInput as Static<Schema>, sessionId, signal));
        const params = record(domainInput) ?? {};
        const selection = params.selector ?? params.segments ??
          (params.recentMatches || params.recentN ? {last: params.recentMatches ?? params.recentN} :
            params.from || params.to ? {from:params.from,to:params.to} : undefined);
        const playerIds = result.evidenceRefs.playerIds;
        const repeat = ['pubg_search_matches','pubg_query_stats','pubg_compare_stats'].includes(name)
          ? (next?: AbortSignal) => execute(service, {...domainInput,refresh:true} as Static<Schema>, sessionId, next)
          : name === 'pubg_query_team_damage'
            ? (next?: AbortSignal) => service.queryStats({sessionId, selector:params.selector as ToolSelectorInput,
                metrics:['matches'],playerIds,refresh:true,signal:next})
            : undefined;
        const info = name === 'pubg_resolve_players' ? undefined :
          await snapshot(service,sessionId,snapshotOwner(toolContext),result,
            {tool:name, selection:selection ?? {fixed:true}, mode:params.gameMode,
              subject:record(input)?.team === true ? 'team' : undefined}, repeat);
        if (name === 'pubg_get_period_review' || name === 'pubg_get_review_facts') {
          const archive = new RawTelemetryArchive(configString(config, 'telemetryArchiveDir', 'PUBG_TELEMETRY_ARCHIVE_DIR') ?? '/var/lib/amadeus/pubg-telemetry-archive');
          const data = record(result.data);
          const source = name === 'pubg_get_period_review' ? result : { ...result,
            data: { reviews: [{ matchId: result.evidenceRefs?.matchIds?.[0], status: result.status, error: result.error, data }] } };
          const tactics = await tacticalReview(source, archive, signal);
          if (data && tactics) data.tactics = tactics;
        }
        let mobile;
        const ranked = operation === 'strongest' || operation === 'weakest' || operation === 'rank';
        if (stats?.team === true && (operation === 'report' || ranked || tactical)) {
          const selector=record(record(input)?.selector);
          const title=selector?.value==='today'?'今日战绩':selector?.value==='yesterday'?'昨日战绩':
            selector?.value==='last_week'?'上周战绩':selector?.type==='time_range'?String(selector.from).slice(0,10)+' 起战绩':'所选战绩';
          const group=toolContext.sessionKey?.match(/whatsapp:(?:[^:]+:)?group:([^:]+)/u)?.[1];
          const options = stats.analysis;
          const analysis = !tactical ? undefined : operation === 'review' ? { view: 'compute' as const } : {
            view: options?.view ?? 'compute',
            phase: options?.phase || undefined,
            weapon: options?.weapon === 'ALL' ? undefined : options?.weapon,
            minDistance: options?.minDistance || undefined,
            maxDistance: options?.maxDistance === 3000 ? undefined : options?.maxDistance || undefined,
            rankTeamRef: options?.view === 'opponents' ? options.rankTeamRef || undefined : undefined,
          };
          if (analysis?.minDistance!==undefined && analysis.maxDistance!==undefined && analysis.minDistance>=analysis.maxDistance)
            return jsonToolResult(name,argumentError(name,'invalid_selector','minDistance must be below maxDistance'),displayTimezone);
          mobile=await mobileReport(service,result,title,group,signal,analysis,operation === 'review',ranked);
          if (analysis && result.status==='ok') {
            const facts=mobile && 'analysis' in mobile?mobile.analysis:undefined;
            const incompleteRanks = analysis.rankTeamRef && !facts?.segments.some(s => s.ranks && !s.ranks.missing && s.ranks.ranks.length);
            const status=!facts?.verified?'error':facts.verified===facts.total && !incompleteRanks?'ok':'partial';
            const payload={status,analysis:facts,replyGuide:status==='error'?'没有可验证的竞技遥测，超过100局请缩小范围。':(operation === 'review' ? deepReviewGuide : tacticsReplyGuide + '普通单项追问直接回答，按用户要求展开。') +
              battleGuide + comparisonGuide + '筛选只看匹配事件，不能推断全局首次或所有交火。按模式分开。仅 verified 局，含路人整队对同局冠军，players 仅群友。交战按同一敌队有效枪伤间隔超30秒分段，first/fights先手，mutualIntact/mutual双向交火至末枪后30秒无死亡，hits/shots步枪有效命中，survived/outside三至五圈圈外活到下圈，inside圈内人次。AR/SR/DMR/rocket为击杀数。武器距离筛选仅影响击杀、击倒和交战，筛选后的交战只指匹配枪伤，不能当作完整交战。opening 是队内率先击倒对手的局数，down 是队内率先被击倒的局数，不要简称首倒。converted/knocks 是本人击倒后最终记本人击杀的比例，kill 是结算归属，均不能推断谁亲手补枪。revived被救，otherCredit他人收分，未结算不能当未转杀。close/far是50米内/100米外击倒。isolated/sampled为倒地前12秒内有队友位置样本时最近采样队友超100米，不代表能否架枪。teams按结算名次列出，own为我方。enemies按首次有效枪伤顺序列出，列表序号与名次不同。按上下文用同局teamRef填入rankTeamRef重查指定队段位，指代不明先澄清。enemies仅单局枪伤对手，kills全局。段位仅本季查询时，缺失不可猜。不能回答就直说缺哪类证据，给可核实的相邻结论。'};
            if (status!=='ok') {
              console.warn('pubg analysis coverage',analysis.view,status,analysis.rankTeamRef?'rank':'telemetry');
            }
            const base=jsonToolResult(name,result,displayTimezone);
            return withSnapshot(textResult(JSON.stringify(payload),{...base.details as object,status,data:{analysis:facts},replyGuide:payload.replyGuide}), info);
          }
        }
        if (stats && (operation === 'detail' || tactical) && !result.error) {
          const base = jsonToolResult(name, result, displayTimezone);
          const details = base.details as UnknownRecord;
          if (details.status === 'error') return base;
          const evidence = {
            status: details.status, facts: focusedStats(details, stats.metrics), coverage: details.coverage,
            replyGuide: '仅依据所查竞技数据回答原问题，先核实前提，缺证据就说明。每行只代表对应分组，survival_time 是组内玩家存活秒数之和，不能当作团灭时刻。涉及出场人数、顺序或个人经过时查对局明细，不能用模式人数上限代替实际出场人数。以 coverage.complete 和 queryCovered 判断覆盖情况，不能单凭 coverageStart 或首局时间推断漏场。无需附榜或链接。' + comparisonGuide,
          };
          return withSnapshot(textResult(JSON.stringify(evidence), { ...details, replyGuide: evidence.replyGuide }), info);
        }
        const wireLimit = info ? 18000 - JSON.stringify({snapshot:info}).length : 18000;
        const reply = jsonToolResult(name, result, displayTimezone, queryShareFor(name, config), groupReport, mobile?.text, wireLimit);
        return withSnapshot(reply, info);
      } catch (error) {
        return jsonToolResult(name, runtimeError(error), configString(config, 'timezone', 'PUBG_TIMEZONE') ?? 'Asia/Shanghai');
      }
    },
  };
}

function omitRecentMatches<T extends { recentMatches?: unknown }>(input: T): Omit<T, 'recentMatches'> {
  const { recentMatches: _recent, ...rest } = input;
  return rest;
}

function selectorInput(value: unknown): ToolSelectorInput {
  return value as ToolSelectorInput;
}

function validDateOnly(value: unknown): value is string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/u.test(value)) return false;
  const date = new Date(`${value}T00:00:00.000Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

/** Interpret date-only stats ranges as PUBG business days, not UTC-midnight instants. */
function normalizeDateOnlyStatsSelector(
  value: unknown,
  defaultTimezone: string,
  defaultBusinessDayStart: string,
): unknown {
  const selector = record(value);
  if (selector?.type !== 'time_range' || !validDateOnly(selector.from) || !validDateOnly(selector.to)) return value;
  const timezone = typeof selector.timezone === 'string' ? selector.timezone : defaultTimezone;
  const businessDayStart = typeof selector.businessDayStart === 'string'
    ? selector.businessDayStart
    : defaultBusinessDayStart;
  const fromWindow = businessDayWindow(selector.from, timezone, businessDayStart);
  const endMs = selector.from === selector.to
    ? fromWindow.endMs
    : businessDayWindow(selector.to, timezone, businessDayStart).startMs;
  return {
    ...selector,
    from: new Date(fromWindow.startMs).toISOString(),
    to: new Date(endMs).toISOString(),
    timezone,
    businessDayStart,
  };
}

const QUERY_STATS_DESCRIPTION = [
  'PUBG stats with validated presentation/displayText.',
  'Team scorecards use team=true and groupBy=player: report for records, strongest for MVP, weakest for worst, rank for a specific metric with orderBy. For focused questions or checking a premise use operation=detail and answer directly. Team tactical coaching and weekly review: team=true, operation=review, metrics=["matches"] (unfiltered, up to 100 ranked games by mode). Custom queries only: operation=analysis, team=true. Use phase=0 weapon=ALL minDistance=0 maxDistance=3000 for unrestricted filters. Views events (knock outcomes), positions (spacing/circle), encounters (initiative/losses), opponents (single game teams and encounters, repeat with rankTeamRef for current ranks), compute (combined). Omit analysis for scoreboard.',
  'In groups for 我/本人, alias, mention or reply sender, call identity_resolve first this turn then pass resolved personIds.',
  'Bare 战绩/战报: skip identity, use team=true as the only subject.',
  '今日/昨天: relative_period (today/yesterday), never same-day time_range. Date-only ranges use PUBG business days, to exclusive.',
  'Last N: recentMatches=N and no selector. Date/period: selector and no recentMatches.',
].join(' ');

const entry = defineToolPlugin({
  id: PLUGIN_ID,
  name: 'PUBG Stats',
  description: 'Deterministic PUBG match statistics and telemetry review tools.',
  configSchema: PluginConfigSchema,
  tools: (tool) => [
    tool({
      name: 'pubg_resolve_players',
      description: 'Resolve configured PUBG players and aliases, or look up one exact official player name.',
      parameters: ResolvePlayersParameters,
      factory: ({ config, toolContext }) => makeTool(
        'pubg_resolve_players',
        'Resolve configured PUBG players and aliases, or look up one exact official player name.',
        ResolvePlayersParameters,
        config,
        toolContext,
        true,
        (service, input, sessionId) => service.resolvePlayers({ ...(input as ResolvePlayersParameters), sessionId } as ResolvePlayersInput),
      ),
    }),
    tool({
      name: 'pubg_search_matches',
      description: 'Search bounded PUBG matches and return a fresh resultSetId for follow-up facts or review. Not for 今日/昨日/本周战绩 record requests (use pubg_query_stats).',
      parameters: SearchMatchesParameters,
      factory: ({ config, toolContext }) => makeTool(
        'pubg_search_matches',
        'Search bounded PUBG matches and return a fresh resultSetId for follow-up facts or review. Not for 今日/昨日/本周战绩 record requests (use pubg_query_stats).',
        SearchMatchesParameters,
        config,
        toolContext,
        true,
        async (service, input, sessionId) => {
          const params = input as SearchMatchesParameters;
          if (params.selector !== undefined) {
            const validated = validateSelector('pubg_search_matches', params.selector, SEARCH_SELECTOR_TYPES);
            if ('error' in validated) return validated.error;
            return service.searchMatches({ ...params, selector: validated.selector, sessionId } as SearchMatchesInput);
          }
          return service.searchMatches({ ...params, sessionId } as SearchMatchesInput);
        },
      ),
    }),
    tool({
      name: 'pubg_query_stats',
      description: QUERY_STATS_DESCRIPTION,
      parameters: QueryStatsParameters,
      factory: ({ config, toolContext }) => makeTool(
        'pubg_query_stats',
        QUERY_STATS_DESCRIPTION,
        QueryStatsParameters,
        config,
        toolContext,
        true,
        async (service, input, sessionId, signal) => {
          const { selector, recentMatches } = input as QueryStatsParameters;
          let rawSelector: unknown;
          try {
            rawSelector = statsSelector(selector, recentMatches);
          } catch {
            return argumentError(
              'pubg_query_stats',
              'invalid_selector',
              'pubg_query_stats requires either selector (e.g. { type: "relative_period", value: "today" }) or recentMatches (1..100)',
            );
          }
          const validated = validateSelector('pubg_query_stats', rawSelector, ALL_SELECTOR_TYPES);
          if ('error' in validated) return validated.error;
          const timezone = configString(config, 'timezone', 'PUBG_TIMEZONE') ?? 'Asia/Shanghai';
          const businessDayStart = configString(config, 'businessDayStart', 'PUBG_BUSINESS_DAY_START') ?? '06:00';
          const envelope = await service.queryStats({
            ...omitRecentMatches(input as QueryStatsParameters),
            sessionId,
            selector: selectorInput(normalizeDateOnlyStatsSelector(
              validated.selector,
              timezone,
              businessDayStart,
            )),
            metrics: (input as QueryStatsParameters).metrics as Metric[],
            ...(signal ? { signal } : {}),
          } as StatsToolInput);
          // Say so in the result instead of silently choosing one of the two.
          return recentMatchesIgnored(selector, recentMatches)
            ? { ...envelope, queryResolved: { ...envelope.queryResolved, ignoredArguments: [IGNORED_RECENT_MATCHES] } }
            : envelope;
        },
      ),
    }),
    tool({
      name: 'pubg_compare_stats',
      description: 'Compare two bounded PUBG segments and return independent source ranges with validated presentation/displayText.',
      parameters: CompareParameters,
      factory: ({ config, toolContext }) => makeTool(
        'pubg_compare_stats',
        'Compare two bounded PUBG segments and return independent source ranges with validated presentation/displayText.',
        CompareParameters,
        config,
        toolContext,
        true,
        async (service, input, sessionId, signal) => {
          const params = input as CompareParameters;
          const segments: Array<{ label: string; selector: ToolSelectorInput }> = [];
          for (const segment of params.segments) {
            const validated = validateSelector('pubg_compare_stats', segment.selector, ALL_SELECTOR_TYPES);
            if ('error' in validated) return validated.error;
            segments.push({ label: segment.label, selector: validated.selector });
          }
          return service.compareStats({
            ...params,
            sessionId,
            segments,
            metrics: params.metrics as Metric[],
            ...(signal ? { signal } : {}),
          } as CompareToolInput);
        },
      ),
    }),
    tool({
      name: 'pubg_get_match',
      description: 'Get one selected PUBG Match API record and return validated presentation/displayText.',
      parameters: MatchParameters,
      factory: ({ config, toolContext }) => makeTool(
        'pubg_get_match',
        'Get one selected PUBG Match API record and return validated presentation/displayText.',
        MatchParameters,
        config,
        toolContext,
        false,
        (service, input, sessionId, signal) => service.getMatch({ ...(input as MatchParameters), sessionId, ...(signal ? { signal } : {}) } as GetMatchInput),
      ),
    }),
    tool({
      name: 'pubg_get_review_facts',
      description: 'Get deterministic Telemetry facts for one selected match from a fresh search resultSetId; return validated presentation/displayText.',
      parameters: ReviewParameters,
      factory: ({ config, toolContext }) => makeTool(
        'pubg_get_review_facts',
        'Get deterministic Telemetry facts for one selected match from a fresh search resultSetId. Use categories ["tactics"] for downs, deaths and the winning team.',
        ReviewParameters,
        config,
        toolContext,
        true,
        (service, input, sessionId, signal) => service.getReviewFacts({ ...(input as ReviewParameters), sessionId, ...(signal ? { signal } : {}) } as GetReviewFactsInput),
      ),
    }),
    tool({
      name: 'pubg_get_period_review',
      description: 'Build a bounded multi-match review from a fresh search resultSetId; Domain owns order, freshness, and partial coverage. Use categories ["tactics"] for deaths, knock context, rotations and champion comparisons in one call (up to 32 matches).',
      parameters: PeriodReviewParameters,
      factory: ({ config, toolContext }) => makeTool(
        'pubg_get_period_review',
        'Build a bounded multi-match review from a fresh search resultSetId. Use categories ["tactics"] for deaths, knock context, rotations and champion comparisons in one call (up to 32 matches).',
        PeriodReviewParameters,
        config,
        toolContext,
        true,
        (service, input, sessionId, signal) => service.getPeriodReview({ ...(input as PeriodReviewParameters), sessionId, ...(signal ? { signal } : {}) } as GetPeriodReviewInput),
      ),
    }),
    tool({
      name: 'pubg_aggregate_telemetry',
      description: aggregateDescription,
      parameters: AggregateParameters,
      factory: ({ config, toolContext }) => ({
        name: 'pubg_aggregate_telemetry', label: 'PUBG telemetry aggregation',
        description: aggregateDescription, parameters: AggregateParameters, catalogMode: 'direct-only' as const,
        async execute(_call: string, raw: unknown, signal?: AbortSignal) {
          const reply = (result: object) => textResult(labPresentation.pubg_aggregate_telemetry.render(result), result);
          const fail = (reason:string) => reply({status:'error',reason});
          if (!Check(AggregateParameters,raw)) return fail('invalid_schema');
          const {team,selector,...plan}=raw as Static<typeof AggregateParameters>;
          if (!team || !validPlan(plan)) return fail('invalid_plan_or_team');
          const query=validateSelector('pubg_aggregate_telemetry',selector,ALL_SELECTOR_TYPES);
          if ('error' in query) return fail('invalid_selector');
          try {
            const service=serviceFor(config);
            const sessionId=contextSessionId({},toolContext);
            const subject=await prepareIdentitySubject(service,config,{team},toolContext,sessionId,signal);
            if ('status' in subject) return fail('invalid_subject');
            const timezone=configString(config,'timezone','PUBG_TIMEZONE')??'Asia/Shanghai';
            const start=configString(config,'businessDayStart','PUBG_BUSINESS_DAY_START')??'06:00';
            const result=await observeDiscovery(() => service.queryStats({...subject,sessionId,signal,metrics:['matches'],operation:'report',
              selector:selectorInput(normalizeDateOnlyStatsSelector(query.selector,timezone,start))} as StatsToolInput));
            const source=sources.get(service), ids=result.evidenceRefs?.matchIds;
            if(result.status!=='ok'||!source||!ids?.length||ids.length>100||ids.length!==new Set(ids).size)
              return fail(result.error?.code??'no_complete_selection_or_over_100');
            const matches=ids.flatMap(id=>source.db.getMatch(id)??[]);
            if(matches.length!==ids.length || matches.some(m=>!m.players.some(p=>service.team.players.some(t=>t.id===p.accountId))))
              return fail('unverified_matches');
            const info = await snapshot(service,sessionId,snapshotOwner(toolContext),result,
              {tool:'pubg_aggregate_telemetry',selection:selector,subject:'team'}, next => service.queryStats({
                ...subject,sessionId,signal:next,metrics:['matches'],refresh:true,
                selector:selectorInput(normalizeDateOnlyStatsSelector(query.selector,timezone,start))} as StatsToolInput));
            return reply({...await aggregate(matches,source.archive,plan,signal),snapshot:info});
          } catch {
            signal?.throwIfAborted();
            return fail('telemetry_query_unavailable');
          }
        },
      }),
    }),
    tool({
      name: 'pubg_check_updates',
      description: updateDescription,
      parameters: UpdateParameters,
      factory: ({config, toolContext}) => ({
        name:'pubg_check_updates', label:'PUBG match updates', catalogMode:'direct-only' as const,
        description:updateDescription, parameters:UpdateParameters,
        async execute(_call: string, raw:unknown, signal?:AbortSignal) {
          const result = Check(UpdateParameters,raw)
            ? await checkUpdates(serviceFor(config),snapshotOwner(toolContext),raw.snapshotId,raw.scope==='original',signal)
            : {status:'unknown',changed:null,reason:'invalid_parameters'};
          return textResult(labPresentation.pubg_check_updates.render(result), result);
        },
      }),
    }),
    tool({
      name: 'pubg_query_team_damage',
      description: TEAM_DAMAGE_DESCRIPTION,
      parameters: TeamDamageParameters,
      factory: ({ config, toolContext }) => makeTool(
        'pubg_query_team_damage',
        TEAM_DAMAGE_DESCRIPTION,
        TeamDamageParameters,
        config,
        toolContext,
        false,
        async (service, input, sessionId, signal) => {
          const params = input as TeamDamageParameters;
          const validated = validateSelector('pubg_query_team_damage', params.selector, SEARCH_SELECTOR_TYPES);
          if ('error' in validated) return validated.error;
          return service.queryTeamDamage({
            ...params,
            actorPlayer: params.actorPlayer?.trim().toUpperCase() === 'ALL' ? undefined : params.actorPlayer,
            victimPlayer: params.victimPlayer?.trim().toUpperCase() === 'ALL' ? undefined : params.victimPlayer,
            source: params.source === 'ALL' ? undefined : params.source,
            meleeKind: params.meleeKind === 'ALL' ? undefined : params.meleeKind,
            selector: validated.selector,
            sessionId,
            ...(signal ? { signal } : {}),
          } as TeamDamageQueryInput);
        },
      ),
    }),
    tool({
      name: 'pubg_prefetch_telemetry',
      description: 'Run scheduled/team-wide Telemetry prefetch with bounded concurrency; use team=true.',
      parameters: PrefetchTelemetryParameters,
      factory: ({ config, toolContext }) => makeTool(
        'pubg_prefetch_telemetry',
        'Run scheduled/team-wide Telemetry prefetch with bounded concurrency; use team=true.',
        PrefetchTelemetryParameters,
        config,
        toolContext,
        false,
        (service, input) => {
          const { reason: _reason, ...prefetchParams } = input as PrefetchTelemetryParameters;
          return service.prefetchTelemetry({
            ...prefetchParams,
            trigger: 'hourly',
          } as PrefetchTelemetryInput);
        },
      ),
    }),
    tool({
      name: 'pubg_telemetry_sync_report',
      description: 'Build the scheduled previous-day Telemetry sync report and structured owner-notification payload; use team=true.',
      parameters: TelemetrySyncReportParameters,
      factory: ({ config, toolContext }) => makeTool(
        'pubg_telemetry_sync_report',
        'Build the scheduled previous-day Telemetry sync report and structured owner-notification payload; use team=true.',
        TelemetrySyncReportParameters,
        config,
        toolContext,
        false,
        (service, input) => telemetrySyncReportWithNotification(service, input as TelemetrySyncReportInput),
      ),
    }),
    tool({
      name: 'amadeus_pubg_weapon_mastery',
      description: WEAPON_MASTERY_DESCRIPTION,
      parameters: WeaponMasteryParameters,
      factory: ({ config, toolContext }) => createPubgWeaponMasteryTool(
        (config ?? {}) as Record<string, unknown>,
        (cfg) => serviceFor(cfg as PluginConfig),
        contextSessionId({}, toolContext),
      ),
    }),
  ],
});

const registerTools = entry.register;
entry.register = (api) => {
  registerTools(api);
  registerDailyReviewService(api, (config, group) => dailyStatsSource(
    () => serviceFor(config as PluginConfig),
    configString(config as PluginConfig, 'timezone', 'PUBG_TIMEZONE') ?? 'Asia/Shanghai',
    configString(config as PluginConfig, 'businessDayStart', 'PUBG_BUSINESS_DAY_START') ?? '06:00', group,
  ));
};

export default entry;
