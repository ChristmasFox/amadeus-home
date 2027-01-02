import { Type, type Static } from 'typebox';
import { Value } from 'typebox/value';

// Some function transports inject a required reason for an empty object.
// It has no effect on the destination, authorization or forwarded arguments.
export const noTarget = Type.Object({ reason: Type.Optional(Type.String({ maxLength: 240 })) }, { additionalProperties: false });
export const history = Type.Object({
  metrics: Type.Array(Type.String({ pattern: '^[a-z0-9_]{1,64}$' }), {
    minItems: 1, maxItems: 8, uniqueItems: true, description: '从 catalog 选原始指标名，不带标签。',
  }),
  minutes: Type.Optional(Type.Integer({ minimum: 1, maximum: 1440, description: '向前查询的分钟数，默认 60。' })),
  end: Type.Optional(Type.String({
    pattern: '^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}(:\\d{2})?(Z|[+-]\\d{2}:\\d{2})$',
    description: '区间终点，不含该时刻。带时区 ISO 8601，默认当前时间。仅保留最近 90 天。',
  })),
  buckets: Type.Optional(Type.Integer({ minimum: 1, maximum: 24, description: '等长时间段数，默认 1。' })),
}, { additionalProperties: false });

export function historyQuery({ metrics, minutes = 60, end, buckets = 1 }: Static<typeof history>) {
  const now = Math.floor(Date.now() / 1000);
  const until = end ? Date.parse(end) / 1000 : now;
  const start = until - minutes * 60;
  if (!Number.isSafeInteger(until) || until > now || start < now - 90 * 86400) return undefined;
  if (end) {
    const date = end.slice(0, 10);
    if (new Date(date).toISOString().slice(0, 10) !== date || end.slice(11, 13) === '24') return undefined;
  }
  return new URLSearchParams({
    metrics: metrics.join(','), start: String(start), end: String(until), buckets: String(buckets),
  });
}

type Reading = {
  status: 'ok' | 'unreachable' | 'no_data' | 'unavailable' | 'invalid_parameters' | 'invalid_time';
  [key: string]: unknown;
};

// The host checks access at execution time. Only metric inputs cross this boundary.
export async function readMetrics(path: 'catalog' | 'history', raw: unknown, signal?: AbortSignal): Promise<Reading> {
  let query: URLSearchParams | undefined;
  if (path === 'history') {
    if (!Value.Check(history, raw)) return { status: 'invalid_parameters' };
    query = historyQuery(raw);
    if (!query) return { status: 'invalid_time' };
  } else if (path !== 'catalog' || !Value.Check(noTarget, raw)) {
    return { status: 'invalid_parameters' };
  }
  try {
    const timeout = AbortSignal.timeout(10_000);
    const active = signal ? AbortSignal.any([signal, timeout]) : timeout;
    active.throwIfAborted();
    const response = await fetch(`http://ibm5100-reader:8080/${path}${query ? '?' + query : ''}`, {
      redirect: 'error', signal: active,
    });
    if (response.ok) {
      const data = await response.json();
      if (!active.aborted && ['ok', 'unreachable', 'no_data'].includes(data?.status)) return data;
    }
  } catch {}
  return { status: 'unavailable' };
}
