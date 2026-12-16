import { appendFile, mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { OpenClawPluginApi } from 'openclaw/plugin-sdk/core';

export type RealtimeEvidenceFreshness = 'fresh' | 'stale' | 'unknown';
export interface RealtimeEvidence { source: string | null; observedAt: string | null; validUntil: string | null; freshness: RealtimeEvidenceFreshness; }
export interface SearchAuditRecord {
  schema: 'amadeus-realtime-tool-audit/v1'; session: string; runId: string | null;
  tool: 'web_search' | 'web_fetch'; startedAt: string; endedAt: string; success: boolean;
  timedOut: boolean; httpStatus: number | null; resultSummary: string; errorCode: string | null;
}

function isSearchTool(tool: string): tool is SearchAuditRecord['tool'] {
  return tool === 'web_search' || tool === 'web_fetch';
}

// Soft guidance only: the model decides whether a turn needs the web. No keyword
// classifier, tool block or finalize revision (those misfired on changelogs and
// the revise hook fails with a transcript-projection error → ❌ and no reply).
const SEARCH_HINT = '自身环境、版本、更新和能力仅依据本轮运行时信息与可用的本地工具，不联网查询。当问题依赖外部公开事实（最新版本、新闻、价格、服务状态等）且你无法确定时，可调用 web_search，必要时再调用 web_fetch，并在回答里给出来源和查询或页面时间。检索 X（Twitter）动态时，可调用 web_search 并传入 domain_filter: ["x.com"]（或 query 中加 site:x.com）与 freshness（如 "day"/"week"）；若 web_fetch 抓取 x.com 因登录或 JS 限制失败，直接使用搜索摘要与链接，不要重复抓取。优先使用少量有区分度的查询；如果多次搜索没有找到相关证据，不要反复微调关键词，应及时说明无法确认及已有线索。复杂问题需要交叉验证时可继续查证。搜索失败、超时或无结果时，明确说明当前事实无法确认，不要用旧知识或猜测冒充当前事实。不依赖当前事实的问题不必搜索。';

// Same soft-guidance rule: the model picks between finding an existing picture and creating a new one.
const IMAGE_HINT = '用户要网上已有的真实图片（"找一张…的图/照片发我""搜图"）时调用 amadeus_web_image，不要用 image_generate 生成；只有用户明确要"画""生成""做一张"新图时才用 image_generate。';

export function classifyRealtimeEvidence(evidence: Pick<RealtimeEvidence, 'source' | 'observedAt' | 'validUntil'>, now = new Date()): RealtimeEvidence {
  const source = typeof evidence.source === 'string' && evidence.source.trim() ? evidence.source.trim() : null;
  const observedAt = typeof evidence.observedAt === 'string' && Number.isFinite(Date.parse(evidence.observedAt)) ? new Date(evidence.observedAt).toISOString() : null;
  const validUntil = typeof evidence.validUntil === 'string' && Number.isFinite(Date.parse(evidence.validUntil)) ? new Date(evidence.validUntil).toISOString() : null;
  const freshness: RealtimeEvidenceFreshness = !source || !observedAt ? 'unknown' : validUntil && Date.parse(validUntil) <= now.getTime() ? 'stale' : 'fresh';
  return { source, observedAt, validUntil, freshness };
}

function httpStatus(result: unknown): number | null {
  if (!result || typeof result !== 'object') return null;
  for (const source of [result, (result as Record<string, unknown>).details]) {
    if (!source || typeof source !== 'object') continue;
    for (const key of ['httpStatus', 'statusCode', 'status']) {
      const status = (source as Record<string, unknown>)[key];
      if (typeof status === 'number' && Number.isInteger(status) && status >= 100 && status <= 599) return status;
    }
  }
  return null;
}
function resultSummary(result: unknown): string {
  if (result === null || result === undefined) return 'empty';
  if (Array.isArray(result)) return `array:${result.length}`;
  if (typeof result === 'string') return `text:${result.length}`;
  if (typeof result === 'object') return `object:${Object.keys(result as Record<string, unknown>).slice(0, 12).join(',')}`.slice(0, 160);
  return typeof result;
}
function webErrorCode(result: unknown, error?: string): 'tool_error' | 'timeout' | null {
  const value = result && typeof result === 'object' ? result as Record<string, unknown> : {};
  const details = value.details && typeof value.details === 'object' ? value.details as Record<string, unknown> : {};
  const message = error || value.error || details.error;
  if (typeof message === 'string' && message) return /timeout|timed out/iu.test(message) ? 'timeout' : 'tool_error';
  if (value.isError === true || details.status === 'error' || value.status === 'error' || (httpStatus(result) ?? 0) >= 400) return 'tool_error';
  return null;
}

interface WebCall {
  session: string;
  tool: string;
  runId?: string | undefined;
  toolCallId?: string | undefined;
}

function auditKey(call: WebCall): string | undefined {
  if (!call.toolCallId) return undefined;
  return JSON.stringify([call.session, call.runId, call.tool, call.toolCallId]);
}

export class RealtimeToolAudit {
  private readonly pending = new Map<string, number>();
  constructor(private readonly path = process.env.NEWS_TOOL_AUDIT_PATH?.trim() || '/var/lib/openclaw/telemetry/news-tool-audit.jsonl') {}

  start(input: WebCall): void {
    if (!isSearchTool(input.tool)) return;
    const key = auditKey(input);
    if (!key) return;
    this.pending.set(key, Date.now());
    if (this.pending.size > 500) this.pending.delete(this.pending.keys().next().value!);
  }

  async finish(input: WebCall & { result?: unknown; error?: string; durationMs?: number }): Promise<SearchAuditRecord | null> {
    if (!isSearchTool(input.tool)) return null;
    const key = auditKey(input);
    const end = Date.now();
    const start = key ? this.pending.get(key) : undefined;
    if (key) this.pending.delete(key);
    const code = webErrorCode(input.result, input.error);
    const record: SearchAuditRecord = {
      schema: 'amadeus-realtime-tool-audit/v1',
      session: input.session,
      runId: input.runId ?? null,
      tool: input.tool,
      startedAt: new Date(start ?? end - Math.max(0, input.durationMs ?? 0)).toISOString(),
      endedAt: new Date(end).toISOString(),
      success: code === null,
      timedOut: code === 'timeout',
      httpStatus: httpStatus(input.result),
      resultSummary: code ?? resultSummary(input.result),
      errorCode: code,
    };
    try { await mkdir(dirname(this.path), { recursive: true, mode: 0o700 }); await appendFile(this.path, `${JSON.stringify(record)}\n`, { encoding: 'utf8', mode: 0o600 }); } catch { /* audit failure never hides native tool result */ }
    return record;
  }
}

/** Two web failures in a row end the web attempts of that turn: the model then tells or asks the user instead of trying yet another entry point. */
export const WEB_FAILURE_LIMIT = 2;
export const WEB_FAILURE_BLOCK_REASON = '联网查询已经连续失败 2 次，这一轮不要再调用 web_search / web_fetch，也不要换入口重试。直接告诉用户现在查不到，并问他要不要换个说法、给个链接或稍后再试。';

/** Consecutive failures of the web tools per turn (keyed by run, else session); a success resets the count. */
export class WebFailureGuard {
  private readonly failures = new Map<string, number>();
  blocked(key: string): boolean { return (this.failures.get(key) ?? 0) >= WEB_FAILURE_LIMIT; }
  record(key: string, failed: boolean): void {
    if (!failed) { this.failures.delete(key); return; }
    this.failures.set(key, (this.failures.get(key) ?? 0) + 1);
    // Bounded: old turns are forgotten first.
    if (this.failures.size > 500) this.failures.delete(this.failures.keys().next().value!);
  }
}

function webTurnKey(runId?: string, sessionKey?: string): string | undefined {
  if (runId) return `run:${runId}`;
  if (sessionKey) return `session:${sessionKey}`;
  return undefined;
}

const FRESHNESS_DAYS: Record<string, number> = {
  day: 1, pd: 1,
  week: 7, pw: 7,
  month: 30, pm: 30,
  year: 365, py: 365,
};

const SEARXNG_LANGUAGE_ALIASES: Record<string, string> = {
  'zh-chs': 'zh',
  'zh-hans': 'zh',
  'zh-cn': 'zh',
  'zh-sg': 'zh',
  'zh-cht': 'zh-TW',
  'zh-hant': 'zh-TW',
  'zh-tw': 'zh-TW',
  'zh-hk': 'zh-TW',
  'en-us': 'en',
  'en-gb': 'en',
};

function normalizeSearxngLanguage(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  return SEARXNG_LANGUAGE_ALIASES[trimmed.toLowerCase().replaceAll('_', '-')] ?? trimmed;
}

function normalizeDomainEntry(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const cleaned = raw.trim().replace(/^https?:\/\//iu, '').replace(/^[@*.]+/u, '').split('/')[0]?.trim() ?? '';
  return cleaned && !/\s/u.test(cleaned) ? cleaned : undefined;
}

/** Translate OpenClaw web_search filters (domain_filter, freshness, date_after/before, language) into SearXNG-compatible params. */
export function rewriteSearxngWebSearchParams(params: Record<string, unknown>, now = new Date()): Record<string, unknown> | undefined {
  if (typeof params.query !== 'string') return undefined;
  let query = params.query.trim();
  if (!query) return undefined;
  let changed = false;

  if (Array.isArray(params.domain_filter) && !/\bsite:/iu.test(query)) {
    const domains = [...new Set(params.domain_filter.map(normalizeDomainEntry).filter((d): d is string => Boolean(d)))];
    if (domains.length === 1) {
      query = `site:${domains[0]} ${query}`;
      changed = true;
    } else if (domains.length > 1) {
      query = `(${domains.map((d) => `site:${d}`).join(' OR ')}) ${query}`;
      changed = true;
    }
  }

  const dateAfter = typeof params.date_after === 'string' && /^\d{4}-\d{2}-\d{2}$/u.test(params.date_after.trim())
    ? params.date_after.trim() : undefined;
  const dateBefore = typeof params.date_before === 'string' && /^\d{4}-\d{2}-\d{2}$/u.test(params.date_before.trim())
    ? params.date_before.trim() : undefined;
  const freshnessKey = typeof params.freshness === 'string' ? params.freshness.trim().toLowerCase() : '';
  const freshnessDays = FRESHNESS_DAYS[freshnessKey];

  if (dateAfter && !/\bafter:/iu.test(query)) {
    query = `${query} after:${dateAfter}`;
    changed = true;
  } else if (!dateAfter && freshnessDays !== undefined && !/\bafter:/iu.test(query)) {
    const cutoff = new Date(now.getTime() - freshnessDays * 86_400_000).toISOString().slice(0, 10);
    query = `${query} after:${cutoff}`;
    changed = true;
  }
  if (dateBefore && !/\bbefore:/iu.test(query)) {
    query = `${query} before:${dateBefore}`;
    changed = true;
  }

  const normalizedLang = normalizeSearxngLanguage(params.language) ?? normalizeSearxngLanguage(params.search_lang);
  const langChanged = normalizedLang !== undefined && normalizedLang !== params.language;
  if (!changed && !langChanged) return undefined;
  return {
    ...params,
    query,
    ...(normalizedLang !== undefined ? { language: normalizedLang } : {}),
  };
}

export function registerRealtimeFacts(api: OpenClawPluginApi): void {
  const audit = new RealtimeToolAudit();
  const webGuard = new WebFailureGuard();
  api.on('before_prompt_build', (_event, context) => {
    const session = webTurnKey(undefined, context.sessionKey);
    if (session) webGuard.record(session, false);
    return { appendSystemContext: `${SEARCH_HINT}\n\n${IMAGE_HINT}` };
  });
  api.on('before_tool_call', (event, context) => {
    if (!isSearchTool(event.toolName)) return;
    const runId = event.runId ?? context.runId;
    const key = webTurnKey(runId, context.sessionKey);
    if (key && webGuard.blocked(key)) {
      api.logger.warn('web tools failed twice in this turn; blocking further web calls');
      return { block: true, blockReason: WEB_FAILURE_BLOCK_REASON };
    }
    audit.start({ session: context.sessionKey ?? 'unknown', runId, tool: event.toolName, toolCallId: event.toolCallId ?? context.toolCallId });
    if (event.toolName === 'web_search' && event.params) {
      const rewritten = rewriteSearxngWebSearchParams(event.params);
      if (rewritten) return { params: rewritten };
    }
    return undefined;
  });
  api.on('after_tool_call', async (event, context) => {
    if (!isSearchTool(event.toolName)) return;
    const runId = event.runId ?? context.runId;
    const key = webTurnKey(runId, context.sessionKey);
    if (key) webGuard.record(key, webErrorCode(event.result, event.error) !== null);
    const record = await audit.finish({
      session: context.sessionKey ?? 'unknown',
      runId,
      tool: event.toolName,
      toolCallId: event.toolCallId ?? context.toolCallId,
      result: event.result,
      ...(event.error ? { error: event.error } : {}),
      ...(event.durationMs !== undefined ? { durationMs: event.durationMs } : {}),
    });
    api.logger.info(JSON.stringify({ event: 'realtime_tool_audit', ...record }));
  });
}
