import { isDeepStrictEqual } from 'node:util';
import { Type } from 'typebox';
import type { NormalizedMatch } from '@rine-kit/pubg-domain';
import type { RawTelemetryArchive } from '@rine-kit/pubg-intelligence/archive';
import { aggregate, batchReader, aggregateDescription, planFields, validPlan } from './aggregate.js';

type Planner = (input: object) => Promise<unknown>;
const planSchema = Type.Object(planFields, { additionalProperties: false });
const limit = 4;

// The model chooses measurements, never the roster, time range or data source.
export async function investigateDay(
  matches: NormalizedMatch[],
  archive: Pick<RawTelemetryArchive, 'read'>,
  facts: object,
  plan: Planner,
  parent?: AbortSignal,
) {
  if (
    parent?.aborted ||
    !matches.length ||
    matches.length > 100 ||
    matches.some((m) => !m.isCompetitive || (m.gameMode !== 'squad' && m.gameMode !== 'squad-fpp'))
  )
    return [];
  const response = await plan({ facts, description: aggregateDescription, schema: planSchema }).catch(
    () => undefined,
  );
  if (!Array.isArray(response)) return [];
  const plans = [];
  const seen = new Set<string>();
  const timeout = AbortSignal.timeout(45_000);
  const signal = parent ? AbortSignal.any([parent, timeout]) : timeout;
  for (const candidate of response.slice(0, limit)) {
    if (signal.aborted) break;
    if (!validPlan(candidate) || !candidate.unit) continue;
    const key = JSON.stringify(Object.keys(planFields).map((k) => candidate[k as keyof typeof candidate]));
    if (seen.has(key)) continue;
    seen.add(key);
    plans.push(candidate);
  }
  const read = batchReader(archive);
  // With identical anchor selection, the nth anchor in a group is the same
  // event in every plan. Keep only matched ordinals, never send IDs to the model.
  const results = await Promise.all(
    plans.map(async (p) => {
      const hits = new Map<string, Set<number>>();
      const result = await aggregate(matches, archive, p, signal, read, (key, n) => {
        const row = hits.get(key) ?? new Set<number>();
        row.add(n);
        hits.set(key, row);
      }).catch(() => undefined);
      if (result?.status !== 'ok' || !result.rows?.length || result.rows.length > 12 || result.excluded) return;
      const { side, unit, event, where, groupBy } = p;
      return { result, hits, anchor: { side, unit, event, where, groupBy } };
    }),
  );
  const complete = results.filter((r) => r !== undefined);
  return complete.map(({ result, hits, anchor }, i) => {
    const paired = complete.flatMap((other, j) => {
      if (
        j <= i ||
        result.plan?.related === 'none' ||
        other.result.plan?.related === 'none' ||
        !isDeepStrictEqual(anchor, other.anchor)
      )
        return [];
      const rows = result.rows!.flatMap((row) => {
        const key = JSON.stringify(row.group);
        const a = hits.get(key),
          b = other.hits.get(key);
        if (!a || a.size === row.count || !b) return [];
        let both = 0;
        for (const n of a) if (b.has(n)) both++;
        return [
          {
            group: row.group,
            withA: { matched: both, count: a.size },
            withoutA: { matched: b.size - both, count: row.count - a.size },
          },
        ];
      });
      return rows.length ? [{ queryB: j + 1, rows }] : [];
    });
    return { ...result, query: i + 1, ...(paired.length ? { paired } : {}) };
  });
}
