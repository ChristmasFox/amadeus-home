import { adaptWorldlineNotification } from '@rine-kit/presentation';
import {
  PubgDomainService,
  type PrefetchTelemetryInput,
  type TelemetrySyncReportInput,
  type ToolEnvelope,
} from '@rine-kit/pubg-domain';
import type { ToolPluginFactoryContext } from 'openclaw/plugin-sdk/tool-plugin';
import type { PluginConfig } from './runtime.js';
import { PrefetchTelemetryParameters, TelemetrySyncReportParameters } from './tool-schemas.js';
import { makeTool } from './tool-execution.js';

async function telemetrySyncReportWithNotification(service: PubgDomainService, input: TelemetrySyncReportInput): Promise<ToolEnvelope> {
  const envelope = await service.getTelemetrySyncReport(input);
  const data = envelope.data && typeof envelope.data === 'object' ? envelope.data as Record<string, unknown> : undefined;
  const summary = data?.summary && typeof data.summary === 'object' ? data.summary as Record<string, unknown> : undefined;
  if (!summary) return envelope;
  const unavailableCount = Number(summary.unavailableCount ?? 0);
  const pendingCount = Number(summary.pendingCount ?? 0);
  const failedMatchIds = Array.isArray(summary.failedMatchIds) ? summary.failedMatchIds : [];
  const noRuns = !Number(summary.runCount);
  const incomplete = noRuns || unavailableCount > 0 || pendingCount > 0 || failedMatchIds.length > 0 || envelope.status === 'partial';
  const asOf = envelope.asOf;
  return {
    ...envelope,
    data: {
      ...data,
      notification: adaptWorldlineNotification({
        type: 'worldline_notification_intent',
        eventType: 'pubg_telemetry_sync',
        kind: 'telemetry_sync',
        severity: incomplete ? 'warning' : 'success',
        significance: incomplete ? 'major' : 'notable',
        eventKey: `pubg-sync:${String(summary.reportDate ?? 'unknown')}`,
        source: 'pubg-sync',
        headline: 'PUBG Telemetry 批次汇总',
        facts: [
          { label: '日期', value: typeof summary.reportDate === 'string' ? summary.reportDate : null, evidenceRefs: [] },
          { label: '定时检查', value: Number.isFinite(Number(summary.runCount)) ? Number(summary.runCount) : null, evidenceRefs: [] },
          { label: '发现新对局', value: Number.isFinite(Number(summary.newMatchCount)) ? Number(summary.newMatchCount) : null, evidenceRefs: [] },
          { label: 'Telemetry 新拉取并写入缓存', value: Number.isFinite(Number(summary.fetchedCount)) ? Number(summary.fetchedCount) : null, evidenceRefs: [] },
          { label: 'Telemetry 命中缓存', value: Number.isFinite(Number(summary.cacheHitCount)) ? Number(summary.cacheHitCount) : null, evidenceRefs: [] },
          { label: '暂不可用', value: Number.isFinite(unavailableCount) ? unavailableCount : null, evidenceRefs: [] },
          { label: '等待后续重试', value: Number.isFinite(pendingCount) ? pendingCount : null, evidenceRefs: [] },
          { label: '异常对局', value: failedMatchIds.length, evidenceRefs: [] },
        ],
        summary: noRuns ? '当天没有定时同步批次记录。'
          : incomplete ? '部分批次仍有未同步的对局。' : '已汇总当天的定时同步批次。',
        dataUpdatedAt: asOf,
        occurredAt: asOf,
        worldLineClosing: true,
      }),
    },
  };
}

export function createPrefetchTelemetryTool({ config, toolContext }: ToolPluginFactoryContext<PluginConfig>) {
  return makeTool(
    'pubg_prefetch_telemetry',
    'Run scheduled/team-wide Telemetry prefetch with bounded concurrency; use team=true.',
    PrefetchTelemetryParameters,
    config,
    toolContext,
    false,
    (service, input) => {
      const { reason: _reason, ...prefetchParams } = input as PrefetchTelemetryParameters;
      return service.prefetchTelemetry({
        ...prefetchParams,
        trigger: 'hourly',
      } as PrefetchTelemetryInput);
    },
  );
}

export function createTelemetrySyncReportTool({ config, toolContext }: ToolPluginFactoryContext<PluginConfig>) {
  return makeTool(
    'pubg_telemetry_sync_report',
    'Build the scheduled previous-day Telemetry sync report and structured owner-notification payload; use team=true.',
    TelemetrySyncReportParameters,
    config,
    toolContext,
    false,
    (service, input) => telemetrySyncReportWithNotification(service, input as TelemetrySyncReportInput),
  );
}
