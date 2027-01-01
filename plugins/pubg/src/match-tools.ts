import type {
  GetMatchInput,
  GetReviewFactsInput,
  GetPeriodReviewInput,
  ResolvePlayersInput,
  SearchMatchesInput,
} from '@rine-kit/pubg-domain';
import type { ToolPluginFactoryContext } from 'openclaw/plugin-sdk/tool-plugin';
import type { PluginConfig } from './runtime.js';
import { SEARCH_SELECTOR_TYPES, validateSelector } from './selectors.js';
import {
  ResolvePlayersParameters,
  SearchMatchesParameters,
  MatchParameters,
  ReviewParameters,
  PeriodReviewParameters,
} from './tool-schemas.js';
import { makeTool } from './tool-execution.js';

export function createResolvePlayersTool({ config, toolContext }: ToolPluginFactoryContext<PluginConfig>) {
  return makeTool(
    'pubg_resolve_players',
    'Resolve configured PUBG players and aliases, or look up one exact official player name.',
    ResolvePlayersParameters,
    config,
    toolContext,
    true,
    (service, input, sessionId) => service.resolvePlayers({ ...(input as ResolvePlayersParameters), sessionId } as ResolvePlayersInput),
  );
}

export function createSearchMatchesTool({ config, toolContext }: ToolPluginFactoryContext<PluginConfig>) {
  return makeTool(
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
  );
}

export function createGetMatchTool({ config, toolContext }: ToolPluginFactoryContext<PluginConfig>) {
  return makeTool(
    'pubg_get_match',
    'Get one selected PUBG Match API record and return validated presentation/displayText.',
    MatchParameters,
    config,
    toolContext,
    false,
    (service, input, sessionId, signal) => service.getMatch({ ...(input as MatchParameters), sessionId, ...(signal ? { signal } : {}) } as GetMatchInput),
  );
}

export function createGetReviewFactsTool({ config, toolContext }: ToolPluginFactoryContext<PluginConfig>) {
  return makeTool(
    'pubg_get_review_facts',
    'Get deterministic Telemetry facts for one selected match from a fresh search resultSetId. Use categories ["tactics"] for downs, deaths and the winning team.',
    ReviewParameters,
    config,
    toolContext,
    true,
    (service, input, sessionId, signal) => service.getReviewFacts({ ...(input as ReviewParameters), sessionId, ...(signal ? { signal } : {}) } as GetReviewFactsInput),
  );
}

export function createGetPeriodReviewTool({ config, toolContext }: ToolPluginFactoryContext<PluginConfig>) {
  return makeTool(
    'pubg_get_period_review',
    'Build a bounded multi-match review from a fresh search resultSetId. Use categories ["tactics"] for deaths, knock context, rotations and champion comparisons in one call (up to 32 matches).',
    PeriodReviewParameters,
    config,
    toolContext,
    true,
    (service, input, sessionId, signal) => service.getPeriodReview({ ...(input as PeriodReviewParameters), sessionId, ...(signal ? { signal } : {}) } as GetPeriodReviewInput),
  );
}
