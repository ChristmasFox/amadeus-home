export interface RecentMatchesSelector { type: 'last_n_matches'; count: number }

/**
 * The selector for a statistics call. recentMatches is only the stand-in for a missing selector: an explicit
 * selector (a date or period, e.g. 昨日) is what the model asked for, and silently replacing it with the last N matches
 * returned a result that did not match the request, which made the model retry the same call over and over.
 * "近N场" requests are still protected by the before_tool_call rewrite (enforceRecentMatches), which uses a structured count.
 */
export function statsSelector(selector: unknown, recentMatches: unknown): unknown {
  if (selector !== undefined && selector !== null) return selector;
  if (typeof recentMatches === 'number' && Number.isInteger(recentMatches) && recentMatches >= 1 && recentMatches <= 100) {
    return { type: 'last_n_matches', count: recentMatches } satisfies RecentMatchesSelector;
  }
  throw new Error('pubg_query_stats needs either selector or recentMatches');
}

/** before_tool_call rewrite: this turn asked for the last N matches, so the call must not carry a date range instead. */
export function enforceRecentMatches(params: unknown, count: number): Record<string, unknown> | null {
  if (!params || typeof params !== 'object' || Array.isArray(params)) return null;
  const input = params as Record<string, unknown>;
  const selector = input.selector as { type?: unknown; count?: unknown; offset?: unknown } | undefined;
  if (input.selector === undefined && input.recentMatches === count) return null;
  if (input.recentMatches === undefined && selector?.type === 'last_n_matches' && selector.count === count) return null;
  const { selector: _dropped, ...rest } = input;
  return { ...rest, recentMatches: count };
}

export const IGNORED_RECENT_MATCHES = 'recentMatches ignored: a selector was given, and recentMatches is only for a request with no date or period. Send either one, never both.';

/** True when both a selector and recentMatches arrived: they are mutually exclusive and the selector is what is used. */
export function recentMatchesIgnored(selector: unknown, recentMatches: unknown): boolean {
  return selector !== undefined && selector !== null && recentMatches !== undefined && recentMatches !== null;
}

/** before_tool_call rewrite: drops a recentMatches that came together with a selector (the model copying its earlier call). */
export function dropConflictingRecentMatches(params: unknown): Record<string, unknown> | null {
  if (!params || typeof params !== 'object' || Array.isArray(params)) return null;
  const input = params as Record<string, unknown>;
  if (!recentMatchesIgnored(input.selector, input.recentMatches)) return null;
  const { recentMatches: _dropped, ...rest } = input;
  return rest;
}
