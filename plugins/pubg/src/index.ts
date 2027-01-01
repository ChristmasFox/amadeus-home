import { aggregateDescription } from './aggregate.js';
import { defineToolPlugin } from 'openclaw/plugin-sdk/tool-plugin';
import { conversationSessionId } from './conversation.js';
import { registerDailyReviewService } from './daily-review-service.js';
import { dailyStatsSource } from './daily-review-stats.js';
import { createPubgWeaponMasteryTool, WEAPON_MASTERY_DESCRIPTION, WeaponMasteryParameters } from './weapon-mastery.js';
import { PLUGIN_ID, PluginConfigSchema, type PluginConfig, configString, serviceFor } from './runtime.js';
import {
  AggregateParameters,
  QueryStatsParameters,
  CompareParameters,
  ResolvePlayersParameters,
  SearchMatchesParameters,
  MatchParameters,
  ReviewParameters,
  PeriodReviewParameters,
  TEAM_DAMAGE_DESCRIPTION,
  TeamDamageParameters,
  PrefetchTelemetryParameters,
  TelemetrySyncReportParameters,
  UpdateParameters,
} from './tool-schemas.js';
import {
  QUERY_STATS_DESCRIPTION,
  createQueryStatsTool,
  createCompareStatsTool,
  createQueryTeamDamageTool,
} from './stats-tools.js';
import {
  createResolvePlayersTool,
  createSearchMatchesTool,
  createGetMatchTool,
  createGetReviewFactsTool,
  createGetPeriodReviewTool,
} from './match-tools.js';
import { createPrefetchTelemetryTool, createTelemetrySyncReportTool } from './telemetry-tools.js';
import { updateDescription, createAggregateTelemetryTool, createCheckUpdatesTool } from './snapshot-tools.js';

export { jsonToolResult } from './tool-result.js';
export type { PluginConfig } from './runtime.js';
export { prepareIdentitySubject, type IdentitySubjectInput } from './identity-subject.js';
export { ToolOutputSchema } from './tool-schemas.js';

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
      factory: createResolvePlayersTool,
    }),
    tool({
      name: 'pubg_search_matches',
      description: 'Search bounded PUBG matches and return a fresh resultSetId for follow-up facts or review. Not for 今日/昨日/本周战绩 record requests (use pubg_query_stats).',
      parameters: SearchMatchesParameters,
      factory: createSearchMatchesTool,
    }),
    tool({
      name: 'pubg_query_stats',
      description: QUERY_STATS_DESCRIPTION,
      parameters: QueryStatsParameters,
      factory: createQueryStatsTool,
    }),
    tool({
      name: 'pubg_compare_stats',
      description: 'Compare two bounded PUBG segments and return independent source ranges with validated presentation/displayText.',
      parameters: CompareParameters,
      factory: createCompareStatsTool,
    }),
    tool({
      name: 'pubg_get_match',
      description: 'Get one selected PUBG Match API record and return validated presentation/displayText.',
      parameters: MatchParameters,
      factory: createGetMatchTool,
    }),
    tool({
      name: 'pubg_get_review_facts',
      description: 'Get deterministic Telemetry facts for one selected match from a fresh search resultSetId; return validated presentation/displayText.',
      parameters: ReviewParameters,
      factory: createGetReviewFactsTool,
    }),
    tool({
      name: 'pubg_get_period_review',
      description: 'Build a bounded multi-match review from a fresh search resultSetId; Domain owns order, freshness, and partial coverage. Use categories ["tactics"] for deaths, knock context, rotations and champion comparisons in one call (up to 32 matches).',
      parameters: PeriodReviewParameters,
      factory: createGetPeriodReviewTool,
    }),
    tool({
      name: 'pubg_aggregate_telemetry',
      description: aggregateDescription,
      parameters: AggregateParameters,
      factory: createAggregateTelemetryTool,
    }),
    tool({
      name: 'pubg_check_updates',
      description: updateDescription,
      parameters: UpdateParameters,
      factory: createCheckUpdatesTool,
    }),
    tool({
      name: 'pubg_query_team_damage',
      description: TEAM_DAMAGE_DESCRIPTION,
      parameters: TeamDamageParameters,
      factory: createQueryTeamDamageTool,
    }),
    tool({
      name: 'pubg_prefetch_telemetry',
      description: 'Run scheduled/team-wide Telemetry prefetch with bounded concurrency; use team=true.',
      parameters: PrefetchTelemetryParameters,
      factory: createPrefetchTelemetryTool,
    }),
    tool({
      name: 'pubg_telemetry_sync_report',
      description: 'Build the scheduled previous-day Telemetry sync report and structured owner-notification payload; use team=true.',
      parameters: TelemetrySyncReportParameters,
      factory: createTelemetrySyncReportTool,
    }),
    tool({
      name: 'amadeus_pubg_weapon_mastery',
      description: WEAPON_MASTERY_DESCRIPTION,
      parameters: WeaponMasteryParameters,
      factory: ({ config, toolContext }) => createPubgWeaponMasteryTool(
        (config ?? {}) as Record<string, unknown>,
        (cfg) => serviceFor(cfg as PluginConfig),
        conversationSessionId(toolContext),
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
