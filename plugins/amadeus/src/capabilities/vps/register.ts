import type { OpenClawPluginApi } from 'openclaw/plugin-sdk/core';
import { configFor } from '../../config.js';
import { getVpsLiveStatus, getVpsServices, getVpsServiceInfo, getVpsSubscriptionDetail, getVpsSubscriptionOverview, getVpsSystemStatus, getVpsTrafficFuseStatus, getVpsUsage } from '../../vps.js';
import { registerTool } from '../../shared/register-tool.js';
import { formatBytes, formatDecimalBytes, withByteText } from '../../shared/units.js';
import { vpsReport } from '../../vps-report.js';
import { Type } from 'typebox';

const VpsParameters = Type.Object({}, { additionalProperties: false });
const VpsReportParameters = Type.Object({
  notifyOwner: Type.Optional(Type.Boolean()),
  reportPeriod: Type.Optional(Type.Union([Type.Literal('morning'), Type.Literal('evening')])),
}, { additionalProperties: false });
const VpsSubscriptionAccountId = Type.String({ pattern: '^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$' });
const VpsSubscriptionDetailParameters = Type.Object({ accountId: VpsSubscriptionAccountId }, { additionalProperties: false });

function formatServiceBytes(bytes: number, key: string): string {
  return key === 'monthlyTrafficBytes' || key === 'trafficCounterBytes' ? formatDecimalBytes(bytes) : formatBytes(bytes);
}

export function registerVps(api: OpenClawPluginApi): void {
  registerTool(api, 'amadeus_vps_service_info', 'Read VPS basic service and plan facts through the fixed read-only KiwiVM service-info API. No control endpoint or credential is exposed.', VpsParameters, async (_params, _context, _notifier, signal) => withByteText(await getVpsServiceInfo(configFor(api), signal), formatServiceBytes));
  registerTool(api, 'amadeus_vps_live_status', 'Read the VPS Running/Stopped state, KiwiVM live resource facts, and CPU throttling through the fixed read-only live-status API.', VpsParameters, async (_params, _context, _notifier, signal) => withByteText(await getVpsLiveStatus(configFor(api), signal)));
  registerTool(api, 'amadeus_vps_usage', 'Read KiwiVM traffic counters, quota, remaining bytes, reset time, bounded traffic history, and the persisted delta since the previous successful sample.', VpsParameters, async (_params, _context, _notifier, signal) => withByteText(await getVpsUsage(configFor(api), signal), formatDecimalBytes));
  registerTool(api, 'amadeus_vps_system_status', 'Read VPS uptime, load average, memory, and root filesystem usage through one fixed read-only SSH probe. It never accepts a shell command.', VpsParameters, async (_params, _context, _notifier, signal) => withByteText(await getVpsSystemStatus(configFor(api), signal)));
  registerTool(api, 'amadeus_vps_services', 'Read the fixed critical VPS systemd services Caddy, Xray, and frps through a bounded read-only SSH probe.', VpsParameters, async (_params, _context, _notifier, signal) => getVpsServices(configFor(api), signal));
  registerTool(api, 'amadeus_vps_traffic_fuse', 'Read the owner-only deterministic daily VPS traffic-fuse state, source coverage, thresholds, verified rate, next Shanghai-midnight recovery, and bounded pending events. This is read-only and never mutates tc.', VpsParameters, async (_params, context, _notifier, signal) => withByteText(await getVpsTrafficFuseStatus(configFor(api), context, signal), formatDecimalBytes));
  registerTool(api, 'amadeus_vps_subscription_overview', 'Owner-only, direct-owner or scheduled-report read-only overview of every active account in the authenticated VPS accounting snapshot, Shanghai today/yesterday payloads and estimated bidirectional usage, retired-account history, sanitized traffic-source status, and reconciliation state. Group sessions and non-owner DMs are denied. No subscription or proxy credential is returned.', VpsParameters, async (_params, context, _notifier, signal) => withByteText(await getVpsSubscriptionOverview(configFor(api), context, signal), formatDecimalBytes));
  registerTool(api, 'amadeus_vps_subscription_detail', 'Owner-only, direct-owner read-only facts for one account ID from the authenticated VPS accounting snapshot. Group sessions and non-owner DMs are denied; credentials are never returned.', VpsSubscriptionDetailParameters, async (params, context, _notifier, signal) => withByteText(await getVpsSubscriptionDetail(configFor(api), (params as { accountId: string }).accountId, context, signal), formatDecimalBytes));
  registerTool(api, 'amadeus_vps_report', 'Owner-only: build the fixed VPS status card (Shanghai calendar-day traffic and account estimates, quota, host, fuse, security and freshness) from the read-only VPS tools in one call. notifyOwner=true also sends it to the WhatsApp owner DM; morning shows yesterday midnight to midnight, evening and on-demand show today so far. Group sessions and non-owner DMs are denied.', VpsReportParameters, async (params, context, notifier, signal) => vpsReport(configFor(api), context, notifier, params.notifyOwner === true, params.reportPeriod, signal));
}
