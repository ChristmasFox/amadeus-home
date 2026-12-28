export interface RecentMatchesSelector { type: 'last_n_matches'; count: number }

/** An explicit selector takes precedence. Use recentMatches only when the selector is absent. */
export function statsSelector(selector: unknown, recentMatches: unknown): unknown {
  if (selector !== undefined && selector !== null) return selector;
  if (typeof recentMatches === 'number' && Number.isInteger(recentMatches) && recentMatches >= 1 && recentMatches <= 100) {
    return { type: 'last_n_matches', count: recentMatches } satisfies RecentMatchesSelector;
  }
  throw new Error('pubg_query_stats needs either selector or recentMatches');
}

export const IGNORED_RECENT_MATCHES = 'recentMatches ignored: a selector was given, and recentMatches is only for a request with no date or period. Send either one, never both.';

/** True when both a selector and recentMatches arrived: they are mutually exclusive and the selector is what is used. */
export function recentMatchesIgnored(selector: unknown, recentMatches: unknown): boolean {
  return selector !== undefined && selector !== null && recentMatches !== undefined && recentMatches !== null;
}
