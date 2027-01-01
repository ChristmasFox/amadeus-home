import { planFields } from './aggregate.js';
import { Static, Type } from 'typebox';
import { ALL_SELECTOR_TYPES, SEARCH_SELECTOR_TYPES } from './selectors.js';

const MAX_SUBJECT_ITEMS = 12;
const MAX_CATEGORIES = 16;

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

export const AggregateParameters = Type.Object({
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

export const QueryStatsParameters = Type.Object({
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

export const CompareParameters = Type.Object({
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

export const ResolvePlayersParameters = Type.Object({
  ...SubjectProperties,
  refresh: Type.Optional(Type.Boolean()),
}, { additionalProperties: false });

export const SearchMatchesParameters = Type.Object({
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

export const MatchParameters = Type.Object({
  ...SubjectProperties,
  matchId: Type.String({ minLength: 1, maxLength: 256 }),
  refresh: Type.Optional(Type.Boolean()),
}, { additionalProperties: false });

export const ReviewParameters = Type.Object({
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

export const PeriodReviewParameters = Type.Object({
  ...SubjectProperties,
  searchResultSetId: Type.String({
    minLength: 1,
    maxLength: 256,
    description: 'resultSetId returned by a fresh pubg_search_matches call in the current turn; stale or unrelated search context is rejected.',
  }),
  categories: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 64 }), { maxItems: MAX_CATEGORIES })),
}, { additionalProperties: false });

export const TEAM_DAMAGE_DESCRIPTION = 'Query 竞技队内误伤 directly. Ranked only, never combine with casual matches. For all directions omit actorPlayer, victimPlayer, source and meleeKind (or use ALL for each). Otherwise provide actor/victim together. Only filter meleeKind for MELEE.';
export const TeamDamageParameters = Type.Object({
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

export const PrefetchTelemetryParameters = Type.Object({
  team: Type.Literal(true, { description: 'Scheduled/team-wide prefetch only; this is not a sender identity fallback.' }),
  maxMatches: Type.Optional(Type.Integer({ minimum: 1, maximum: 1000 })),
  maxFetches: Type.Optional(Type.Integer({ minimum: 1, maximum: 50 })),
  concurrency: Type.Optional(Type.Integer({ minimum: 1, maximum: 4 })),
  reason: Type.Optional(Type.String()),
}, { additionalProperties: false });

export const TelemetrySyncReportParameters = Type.Object({
  team: Type.Literal(true, { description: 'Scheduled/team-wide report only.' }),
  reportDate: Type.Optional(Type.String({ pattern: '^\\d{4}-\\d{2}-\\d{2}$' })),
}, { additionalProperties: false });

export type QueryStatsParameters = Static<typeof QueryStatsParameters>;
export type CompareParameters = Static<typeof CompareParameters>;
export type ResolvePlayersParameters = Static<typeof ResolvePlayersParameters>;
export type SearchMatchesParameters = Static<typeof SearchMatchesParameters>;
export type MatchParameters = Static<typeof MatchParameters>;
export type ReviewParameters = Static<typeof ReviewParameters>;
export type PeriodReviewParameters = Static<typeof PeriodReviewParameters>;
export type TeamDamageParameters = Static<typeof TeamDamageParameters>;
export type PrefetchTelemetryParameters = Static<typeof PrefetchTelemetryParameters>;

export const UpdateParameters = Type.Object({
  snapshotId: Type.String({minLength: 1, maxLength: 64}),
  scope: stringEnum(['latest','original']),
}, {additionalProperties:false});
