import { snapshot } from './snapshots.js';
import { mobileReport, battleGuide } from './scoreboard.js';
import { tacticalReview, deepReviewGuide, tacticsReplyGuide } from './tactics.js';
import type { AnyAgentTool, OpenClawPluginToolContext } from 'openclaw/plugin-sdk/core';
import { textResult } from 'openclaw/plugin-sdk/tool-results';
import { Static, type TSchema as TypeSchema } from 'typebox';
import { conversationSessionId } from './conversation.js';
import { comparisonGuide, focusedStats, jsonToolResult, record, type UnknownRecord } from './tool-result.js';
import { observeDiscovery } from './player-checks.js';
import { PubgApiError, PubgDomainService, type ToolEnvelope, type ToolSelectorInput } from '@rine-kit/pubg-domain';
import { RawTelemetryArchive } from '@rine-kit/pubg-intelligence/archive';
import { PLUGIN_ID, type PluginConfig, configString, serviceFor, queryShareFor } from './runtime.js';
import { type IdentitySubjectInput, stripIdentityFields, prepareIdentitySubject } from './identity-subject.js';
import { argumentError } from './selectors.js';
import { ToolOutputSchema, QueryStatsParameters } from './tool-schemas.js';

const DIRECT_ONLY_TOOL_NAMES: ReadonlySet<string> = new Set([
  'pubg_get_review_facts',
  'pubg_query_stats',
  'pubg_query_team_damage',
  'pubg_search_matches',
]);

function runtimeError(error: unknown): ToolEnvelope {
  const apiError = error instanceof PubgApiError;
  const errorDetails = apiError
    ? { code: error.code, retryable: error.retryable, reason: error.message }
    : { code: 'plugin_runtime_error', retryable: false, reason: 'PUBG plugin configuration or execution failed' };
  return {
    status: 'error',
    data: {},
    coverage: {
      status: 'SOURCE_UNAVAILABLE',
      complete: false,
      coverageStart: null,
      coverageEnd: null,
      checkedAt: new Date().toISOString(),
      failedMatchIds: [],
      sourceUnavailable: true,
      freshness: 'unknown',
    },
    asOf: new Date().toISOString(),
    metricVersion: 'pubg-metrics-v1',
    queryResolved: { tool: PLUGIN_ID },
    evidenceRefs: { matchIds: [], playerIds: [], fields: [], calculation: 'pubg_plugin_runtime' },
    error: errorDetails,
  };
}

export function snapshotOwner(ctx: OpenClawPluginToolContext) {
  if (!ctx.sessionKey && !ctx.sessionId) return '';
  return JSON.stringify([ctx.sessionKey, ctx.sessionId, ctx.agentAccountId, ctx.requesterSenderId]);
}

function withSnapshot(reply: ReturnType<typeof textResult>, info: Awaited<ReturnType<typeof snapshot>>) {
  const block = reply.content[0];
  if (!info || block?.type !== 'text') return reply;
  const data = JSON.parse(block.text);
  if (data.status === 'error') return reply;
  return textResult(JSON.stringify({...data, snapshot:info}), {...reply.details as object, snapshot:info});
}

export function makeTool<Schema extends TypeSchema>(
  name: string,
  description: string,
  parameters: Schema,
  config: PluginConfig,
  toolContext: OpenClawPluginToolContext,
  requiresIdentitySubject: boolean,
  execute: (service: PubgDomainService, input: Static<Schema>, sessionId: string, signal?: AbortSignal) => Promise<ToolEnvelope>,
): AnyAgentTool {
  return {
    name,
    label: name,
    description,
    ...(DIRECT_ONLY_TOOL_NAMES.has(name) ? { catalogMode: 'direct-only' as const } : {}),
    parameters,
    outputSchema: ToolOutputSchema,
    async execute(_toolCallId, rawParams, signal) {
      try {
        const groupReport = name === 'pubg_query_team_damage' &&
          /(?:^|:)whatsapp:(?:[^:]+:)?group:/u.test(toolContext.sessionKey ?? '');
        const input = rawParams as Static<Schema>;
        const displayTimezone = configString(config, 'timezone', 'PUBG_TIMEZONE') ?? 'Asia/Shanghai';
        const service = serviceFor(config);
        const sessionId = conversationSessionId(toolContext, (input as { sessionId?: string }).sessionId);
        const prepared = requiresIdentitySubject
          ? await prepareIdentitySubject(service, config, input as Static<Schema> & IdentitySubjectInput, toolContext, sessionId, signal)
          : stripIdentityFields(input as Static<Schema> & IdentitySubjectInput);
        if ('status' in prepared && prepared.status === 'error') return jsonToolResult(name, prepared, displayTimezone);
        const stats = name === 'pubg_query_stats' ? input as QueryStatsParameters : undefined;
        const operation = stats?.operation ?? 'report';
        const tactical = operation === 'review' || operation === 'analysis';
        if (tactical && stats?.team !== true) {
          return jsonToolResult(name, argumentError(name, 'invalid_selector', 'review and analysis require team=true'), displayTimezone);
        }
        // Strict tool adapters can populate all optional fields. Only the
        // explicit operation selects a tactical view or activates filters.
        const domainInput = tactical ? { ...prepared, operation: 'report', groupBy: 'player' } : prepared;
        const result = await observeDiscovery(() => execute(service, domainInput as Static<Schema>, sessionId, signal));
        const params = record(domainInput) ?? {};
        const selection = params.selector ?? params.segments ??
          (params.recentMatches || params.recentN ? {last: params.recentMatches ?? params.recentN} :
            params.from || params.to ? {from:params.from,to:params.to} : undefined);
        const playerIds = result.evidenceRefs.playerIds;
        const repeat = ['pubg_search_matches','pubg_query_stats','pubg_compare_stats'].includes(name)
          ? (next?: AbortSignal) => execute(service, {...domainInput,refresh:true} as Static<Schema>, sessionId, next)
          : name === 'pubg_query_team_damage'
            ? (next?: AbortSignal) => service.queryStats({sessionId, selector:params.selector as ToolSelectorInput,
                metrics:['matches'],playerIds,refresh:true,signal:next})
            : undefined;
        const info = name === 'pubg_resolve_players' ? undefined :
          await snapshot(service,sessionId,snapshotOwner(toolContext),result,
            {tool:name, selection:selection ?? {fixed:true}, mode:params.gameMode,
              subject:record(input)?.team === true ? 'team' : undefined}, repeat);
        if (name === 'pubg_get_period_review' || name === 'pubg_get_review_facts') {
          const archive = new RawTelemetryArchive(configString(config, 'telemetryArchiveDir', 'PUBG_TELEMETRY_ARCHIVE_DIR') ?? '/var/lib/amadeus/pubg-telemetry-archive');
          const data = record(result.data);
          const source = name === 'pubg_get_period_review' ? result : { ...result,
            data: { reviews: [{ matchId: result.evidenceRefs?.matchIds?.[0], status: result.status, error: result.error, data }] } };
          const tactics = await tacticalReview(source, archive, signal);
          if (data && tactics) data.tactics = tactics;
        }
        let mobile;
        const ranked = operation === 'strongest' || operation === 'weakest' || operation === 'rank';
        if (stats?.team === true && (operation === 'report' || ranked || tactical)) {
          const selector=record(record(input)?.selector);
          const title=selector?.value==='today'?'今日战绩':selector?.value==='yesterday'?'昨日战绩':
            selector?.value==='last_week'?'上周战绩':selector?.type==='time_range'?String(selector.from).slice(0,10)+' 起战绩':'所选战绩';
          const group=toolContext.sessionKey?.match(/whatsapp:(?:[^:]+:)?group:([^:]+)/u)?.[1];
          const options = stats.analysis;
          const analysis = !tactical ? undefined : operation === 'review' ? { view: 'compute' as const } : {
            view: options?.view ?? 'compute',
            phase: options?.phase || undefined,
            weapon: options?.weapon === 'ALL' ? undefined : options?.weapon,
            minDistance: options?.minDistance || undefined,
            maxDistance: options?.maxDistance === 3000 ? undefined : options?.maxDistance || undefined,
            rankTeamRef: options?.view === 'opponents' ? options.rankTeamRef || undefined : undefined,
          };
          if (analysis?.minDistance!==undefined && analysis.maxDistance!==undefined && analysis.minDistance>=analysis.maxDistance)
            return jsonToolResult(name,argumentError(name,'invalid_selector','minDistance must be below maxDistance'),displayTimezone);
          mobile=await mobileReport(service,result,title,group,signal,analysis,operation === 'review',ranked);
          if (analysis && result.status==='ok') {
            const facts=mobile && 'analysis' in mobile?mobile.analysis:undefined;
            const incompleteRanks = analysis.rankTeamRef && !facts?.segments.some(s => s.ranks && !s.ranks.missing && s.ranks.ranks.length);
            const status=!facts?.verified?'error':facts.verified===facts.total && !incompleteRanks?'ok':'partial';
            const payload={status,analysis:facts,replyGuide:status==='error'?'没有可验证的竞技遥测，超过100局请缩小范围。':(operation === 'review' ? deepReviewGuide : tacticsReplyGuide + '普通单项追问直接回答，按用户要求展开。') +
              battleGuide + comparisonGuide + '筛选只看匹配事件，不能推断全局首次或所有交火。按模式分开。仅 verified 局，含路人整队对同局冠军，players 仅群友。交战按同一敌队有效枪伤间隔超30秒分段，first/fights先手，mutualIntact/mutual双向交火至末枪后30秒无死亡，hits/shots步枪有效命中，survived/outside三至五圈圈外活到下圈，inside圈内人次。AR/SR/DMR/rocket为击杀数。武器距离筛选仅影响击杀、击倒和交战，筛选后的交战只指匹配枪伤，不能当作完整交战。opening 是队内率先击倒对手的局数，down 是队内率先被击倒的局数，不要简称首倒。converted/knocks 是本人击倒后最终记本人击杀的比例，kill 是结算归属，均不能推断谁亲手补枪。revived被救，otherCredit他人收分，未结算不能当未转杀。close/far是50米内/100米外击倒。isolated/sampled为倒地前12秒内有队友位置样本时最近采样队友超100米，不代表能否架枪。teams按结算名次列出，own为我方。enemies按首次有效枪伤顺序列出，列表序号与名次不同。按上下文用同局teamRef填入rankTeamRef重查指定队段位，指代不明先澄清。enemies仅单局枪伤对手，kills全局。段位仅本季查询时，缺失不可猜。不能回答就直说缺哪类证据，给可核实的相邻结论。'};
            if (status!=='ok') {
              console.warn('pubg analysis coverage',analysis.view,status,analysis.rankTeamRef?'rank':'telemetry');
            }
            const base=jsonToolResult(name,result,displayTimezone);
            return withSnapshot(textResult(JSON.stringify(payload),{...base.details as object,status,data:{analysis:facts},replyGuide:payload.replyGuide}), info);
          }
        }
        if (stats && (operation === 'detail' || tactical) && !result.error) {
          const base = jsonToolResult(name, result, displayTimezone);
          const details = base.details as UnknownRecord;
          if (details.status === 'error') return base;
          const evidence = {
            status: details.status, facts: focusedStats(details, stats.metrics), coverage: details.coverage,
            replyGuide: '仅依据所查竞技数据回答原问题，先核实前提，缺证据就说明。每行只代表对应分组，survival_time 是组内玩家存活秒数之和，不能当作团灭时刻。涉及出场人数、顺序或个人经过时查对局明细，不能用模式人数上限代替实际出场人数。以 coverage.complete 和 queryCovered 判断覆盖情况，不能单凭 coverageStart 或首局时间推断漏场。无需附榜或链接。' + comparisonGuide,
          };
          return withSnapshot(textResult(JSON.stringify(evidence), { ...details, replyGuide: evidence.replyGuide }), info);
        }
        const wireLimit = info ? 18000 - JSON.stringify({snapshot:info}).length : 18000;
        const reply = jsonToolResult(name, result, displayTimezone, queryShareFor(name, config), groupReport, mobile?.text, wireLimit);
        return withSnapshot(reply, info);
      } catch (error) {
        return jsonToolResult(name, runtimeError(error), configString(config, 'timezone', 'PUBG_TIMEZONE') ?? 'Asia/Shanghai');
      }
    },
  };
}
