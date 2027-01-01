import { record } from './tool-result.js';
import { businessDayWindow, type ToolEnvelope, type ToolSelectorInput } from '@rine-kit/pubg-domain';

export const ALL_SELECTOR_TYPES = ['relative_period', 'time_range', 'last_n_matches', 'result_set'] as const;
export const SEARCH_SELECTOR_TYPES = ['relative_period', 'time_range'] as const;
type SelectorKind = (typeof ALL_SELECTOR_TYPES)[number];

export function argumentError(toolName: string, code: string, reason: string): ToolEnvelope {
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

export function validateSelector(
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

export function selectorInput(value: unknown): ToolSelectorInput {
  return value as ToolSelectorInput;
}

function validDateOnly(value: unknown): value is string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/u.test(value)) return false;
  const date = new Date(`${value}T00:00:00.000Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

/** Interpret date-only stats ranges as PUBG business days, not UTC-midnight instants. */
export function normalizeDateOnlyStatsSelector(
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
