import { IGNORED_RECENT_MATCHES, recentMatchesIgnored, statsSelector } from './recent-matches.js';
import type { CompareToolInput, Metric, StatsToolInput, TeamDamageQueryInput, ToolSelectorInput } from '@rine-kit/pubg-domain';
import type { ToolPluginFactoryContext } from 'openclaw/plugin-sdk/tool-plugin';
import { type PluginConfig, configString } from './runtime.js';
import {
  ALL_SELECTOR_TYPES,
  SEARCH_SELECTOR_TYPES,
  argumentError,
  validateSelector,
  selectorInput,
  normalizeDateOnlyStatsSelector,
} from './selectors.js';
import {
  QueryStatsParameters,
  CompareParameters,
  TEAM_DAMAGE_DESCRIPTION,
  TeamDamageParameters,
} from './tool-schemas.js';
import { makeTool } from './tool-execution.js';

function omitRecentMatches<T extends { recentMatches?: unknown }>(input: T): Omit<T, 'recentMatches'> {
  const { recentMatches: _recent, ...rest } = input;
  return rest;
}

export const QUERY_STATS_DESCRIPTION = [
  'PUBG stats with validated presentation/displayText.',
  'Team scorecards use team=true and groupBy=player: report for records, strongest for MVP, weakest for worst, rank for a specific metric with orderBy. For focused questions or checking a premise use operation=detail and answer directly. Team tactical coaching and weekly review: team=true, operation=review, metrics=["matches"] (unfiltered, up to 100 ranked games by mode). Custom queries only: operation=analysis, team=true. Use phase=0 weapon=ALL minDistance=0 maxDistance=3000 for unrestricted filters. Views events (knock outcomes), positions (spacing/circle), encounters (initiative/losses), opponents (single game teams and encounters, repeat with rankTeamRef for current ranks), compute (combined). Omit analysis for scoreboard.',
  'In groups for 我/本人, alias, mention or reply sender, call identity_resolve first this turn then pass resolved personIds.',
  'Bare 战绩/战报: skip identity, use team=true as the only subject.',
  '今日/昨天: relative_period (today/yesterday), never same-day time_range. Date-only ranges use PUBG business days, to exclusive.',
  'Last N: recentMatches=N and no selector. Date/period: selector and no recentMatches.',
].join(' ');

export function createQueryStatsTool({ config, toolContext }: ToolPluginFactoryContext<PluginConfig>) {
  return makeTool(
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
  );
}

export function createCompareStatsTool({ config, toolContext }: ToolPluginFactoryContext<PluginConfig>) {
  return makeTool(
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
  );
}

export function createQueryTeamDamageTool({ config, toolContext }: ToolPluginFactoryContext<PluginConfig>) {
  return makeTool(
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
  );
}
