import { investigateDay } from './daily-investigation.js';
import { coachBoundary, sources, mobileReport } from './scoreboard.js';
import { buildPubgToolPresentation, type PubgStatsPresentation } from '@rine-kit/presentation';
import type { PubgDomainService, StatsToolInput } from '@rine-kit/pubg-domain';
import type { DailyStatsSource } from './daily-review.js';

/**
 * The business day's 战绩 exactly as the pubg_query_stats tool answers a 昨日战绩 question (team report over the
 * day's time range, localized metrics and titles), so the daily message carries the same card the group knows.
 */
export function dailyStatsSource(
  service: () => PubgDomainService,
  timezone: string,
  businessDayStart = '06:00',
  group?: string,
): DailyStatsSource {
  return async (window, selected) => {
    const from = new Date(window.startMs).toISOString();
    const to = new Date(window.endMs).toISOString();
    const domain = service();
    const envelope = await domain.queryStats({
      sessionId: `pubg-daily-review:${window.businessDay}`,
      selector: { type: 'time_range', from, to, timezone, businessDayStart },
      metrics: ['matches'],
      operation: 'report',
      refresh: false,
    } as StatsToolInput);
    if (envelope.status === 'error') throw new Error(`daily stats failed: ${envelope.error?.code ?? 'error'}`);
    const built = buildPubgToolPresentation(
      'pubg_query_stats',
      {
        status: envelope.status,
        data: envelope.data,
        dataUpdatedAt: envelope.asOf,
        sourceRange: { from, to },
        queryResolved: envelope.queryResolved,
        evidenceRefs: envelope.evidenceRefs,
      },
      { timezone, now: envelope.asOf, localizedMetrics: true },
    );
    if (built.presentation.type !== 'pubg_stats')
      throw new Error(`daily stats came back as ${built.presentation.type}`);
    const mobile =
      selected?.length && selected.every((id) => envelope.evidenceRefs?.matchIds?.includes(id))
        ? await mobileReport(
            domain,
            { ...envelope, evidenceRefs: { ...envelope.evidenceRefs, matchIds: selected } },
            window.businessDay + ' 复盘',
            group,
          )
        : undefined;
    const card = mobile && 'guide' in mobile ? mobile : undefined;
    const investigate = async (facts: object) => {
      const planner = coachBoundary()?.planDaily;
      const source = sources.get(domain);
      if (
        !card ||
        !planner ||
        !source ||
        !selected?.length ||
        card.segments.reduce((n, s) => n + s.verified, 0) !== selected.length
      )
        return [];
      const matches = selected.flatMap((id) => source.db.getMatch(id) ?? []);
      if (matches.length !== selected.length) return [];
      return investigateDay(matches, source.archive, facts, planner);
    };
    return {
      mobile: card,
      investigate,
      presentation: built.presentation as PubgStatsPresentation,
      displayText: built.displayText,
      dataUpdatedAt: envelope.asOf ?? null,
    };
  };
}
