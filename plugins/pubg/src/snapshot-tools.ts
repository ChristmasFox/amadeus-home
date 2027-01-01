import { snapshot, checkUpdates } from './snapshots.js';
import { labPresentation } from './lab-presentation.js';
import { aggregate, aggregateDescription, validPlan } from './aggregate.js';
import { Check } from 'typebox/value';
import { sources } from './scoreboard.js';
import { textResult } from 'openclaw/plugin-sdk/tool-results';
import { Static } from 'typebox';
import { conversationSessionId } from './conversation.js';
import { observeDiscovery } from './player-checks.js';
import type { StatsToolInput } from '@rine-kit/pubg-domain';
import type { ToolPluginFactoryContext } from 'openclaw/plugin-sdk/tool-plugin';
import { type PluginConfig, configString, serviceFor } from './runtime.js';
import { prepareIdentitySubject } from './identity-subject.js';
import { ALL_SELECTOR_TYPES, validateSelector, selectorInput, normalizeDateOnlyStatsSelector } from './selectors.js';
import { AggregateParameters, UpdateParameters } from './tool-schemas.js';
import { snapshotOwner } from './tool-execution.js';

export const updateDescription = 'latest 刷新原范围的比赛索引，unchanged 仅代表比赛记录未变，不核验遥测和段位。original 取固定场次 selector。';

export function createAggregateTelemetryTool({ config, toolContext }: ToolPluginFactoryContext<PluginConfig>) {
  return ({
    name: 'pubg_aggregate_telemetry', label: 'PUBG telemetry aggregation',
    description: aggregateDescription, parameters: AggregateParameters, catalogMode: 'direct-only' as const,
    async execute(_call: string, raw: unknown, signal?: AbortSignal) {
      const reply = (result: object) => textResult(labPresentation.pubg_aggregate_telemetry.render(result), result);
      const fail = (reason:string) => reply({status:'error',reason});
      if (!Check(AggregateParameters,raw)) return fail('invalid_schema');
      const {team,selector,...plan}=raw as Static<typeof AggregateParameters>;
      if (!team || !validPlan(plan)) return fail('invalid_plan_or_team');
      const query=validateSelector('pubg_aggregate_telemetry',selector,ALL_SELECTOR_TYPES);
      if ('error' in query) return fail('invalid_selector');
      try {
        const service=serviceFor(config);
        const sessionId=conversationSessionId(toolContext);
        const subject=await prepareIdentitySubject(service,config,{team},toolContext,sessionId,signal);
        if ('status' in subject) return fail('invalid_subject');
        const timezone=configString(config,'timezone','PUBG_TIMEZONE')??'Asia/Shanghai';
        const start=configString(config,'businessDayStart','PUBG_BUSINESS_DAY_START')??'06:00';
        const result=await observeDiscovery(() => service.queryStats({...subject,sessionId,signal,metrics:['matches'],operation:'report',
          selector:selectorInput(normalizeDateOnlyStatsSelector(query.selector,timezone,start))} as StatsToolInput));
        const source=sources.get(service), ids=result.evidenceRefs?.matchIds;
        if(result.status!=='ok'||!source||!ids?.length||ids.length>100||ids.length!==new Set(ids).size)
          return fail(result.error?.code??'no_complete_selection_or_over_100');
        const matches=ids.flatMap(id=>source.db.getMatch(id)??[]);
        if(matches.length!==ids.length || matches.some(m=>!m.players.some(p=>service.team.players.some(t=>t.id===p.accountId))))
          return fail('unverified_matches');
        const info = await snapshot(service,sessionId,snapshotOwner(toolContext),result,
          {tool:'pubg_aggregate_telemetry',selection:selector,subject:'team'}, next => service.queryStats({
            ...subject,sessionId,signal:next,metrics:['matches'],refresh:true,
            selector:selectorInput(normalizeDateOnlyStatsSelector(query.selector,timezone,start))} as StatsToolInput));
        return reply({...await aggregate(matches,source.archive,plan,signal),snapshot:info});
      } catch {
        signal?.throwIfAborted();
        return fail('telemetry_query_unavailable');
      }
    },
  });
}

export function createCheckUpdatesTool({ config, toolContext }: ToolPluginFactoryContext<PluginConfig>) {
  return ({
    name:'pubg_check_updates', label:'PUBG match updates', catalogMode:'direct-only' as const,
    description:updateDescription, parameters:UpdateParameters,
    async execute(_call: string, raw:unknown, signal?:AbortSignal) {
      const result = Check(UpdateParameters,raw)
        ? await checkUpdates(serviceFor(config),snapshotOwner(toolContext),raw.snapshotId,raw.scope==='original',signal)
        : {status:'unknown',changed:null,reason:'invalid_parameters'};
      return textResult(labPresentation.pubg_check_updates.render(result), result);
    },
  });
}
