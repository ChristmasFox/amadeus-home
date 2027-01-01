import { adaptWorldlineNotification } from '@rine-kit/presentation';
import type { OpenClawPluginToolContext } from 'openclaw/plugin-sdk/core';
import type { AmadeusConfig } from './config.js';
import { isGroupContext } from './capabilities/macos-host/register.js';
import { isTrustedOwnerContext, ownerEventForContext, type OwnerNotifier } from './owner.js';
import { formatBytes, formatDecimalBytes } from './shared/units.js';
import { getVpsLiveStatus, getVpsSubscriptionOverview, getVpsSystemAndServices, getVpsTrafficFuseStatus, getVpsUsage } from './vps.js';

type Row = Record<string, unknown>;

const REPORT_TIMEZONE = 'Asia/Shanghai';
const BAR_CELLS = 10;

export interface VpsReportInput {
  live: unknown;
  usage: unknown;
  system: unknown;
  services: unknown;
  overview: unknown;
  fuse: unknown;
}

export interface VpsReportCard {
  text: string;
  conclusion: string;
  attention: string[];
  failed: boolean;
}

function row(value: unknown): Row {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Row : {};
}

function finite(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function bytes(value: unknown): string {
  const number = finite(value);
  return number === null || number < 0 ? '未知' : formatBytes(number);
}

function traffic(value: unknown): string {
  const number = finite(value);
  return number === null ? '未知' : formatDecimalBytes(number);
}

function threshold(value: unknown): string {
  return traffic(value).replace('.00 ', ' ');
}

function shanghaiDay(now: Date): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: REPORT_TIMEZONE, dateStyle: 'short' }).format(now);
}

function recent(iso: unknown, now: Date): boolean {
  const age = typeof iso === 'string' ? now.getTime() - Date.parse(iso) : NaN;
  return age >= -10_000 && age <= 180_000;
}

function stamp(iso: unknown, withDate = true): string | null {
  if (typeof iso !== 'string' || !Number.isFinite(Date.parse(iso))) return null;
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-GB', {
    timeZone: REPORT_TIMEZONE, month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(new Date(iso)).map((part) => [part.type, part.value]));
  return withDate ? `${parts.month}-${parts.day} ${parts.hour}:${parts.minute}` : `${parts.hour}:${parts.minute}`;
}

/** ▓ for the used share, ░ for the rest; a non-zero share always fills at least one cell. */
export function progressBar(percent: number | null): string {
  if (percent === null) return '░'.repeat(BAR_CELLS);
  const clamped = Math.min(100, Math.max(0, percent));
  const filled = clamped > 0 ? Math.max(1, Math.round(clamped / 100 * BAR_CELLS)) : 0;
  return '▓'.repeat(filled) + '░'.repeat(BAR_CELLS - filled);
}

function duration(seconds: unknown): string {
  const total = finite(seconds);
  if (total === null || total < 0) return '未知';
  const days = Math.floor(total / 86_400);
  const hours = Math.floor((total % 86_400) / 3_600);
  const minutes = Math.floor((total % 3_600) / 60);
  if (days > 0) return `${days} 天 ${hours} 小时`;
  return hours > 0 ? `${hours} 小时 ${minutes} 分` : `${minutes} 分`;
}

function fixed(value: unknown, digits: number): string {
  const number = finite(value);
  return number === null ? '未知' : number.toFixed(digits);
}

function sharePercent(part: unknown, whole: unknown): string {
  const a = finite(part);
  const b = finite(whole);
  return a === null || b === null || b <= 0 ? '未知' : `${Math.round(a / b * 100)}%`;
}

const FUSE_STATE: Record<string, string> = {
  INIT: '初始化中', NORMAL: '正常', WARNED: '已预警', PROTECTING: '保护中', CAPPED: '已限速', DEGRADED: '数据降级',
  APPLY_FAILED: '保护操作失败', RELEASING: '解除中', RELEASE_FAILED: '解除失败',
};
const FUSE_BAD = new Set(['WARNED', 'PROTECTING', 'CAPPED', 'DEGRADED', 'APPLY_FAILED', 'RELEASING', 'RELEASE_FAILED']);
const FUSE_SOURCE: Record<string, string> = { provider_confirmed: 'VPS 服务商计量', local_wan_estimate: '本机流量估算', unknown: '来源未知' };
const FUSE_COVERAGE: Record<string, string> = { complete: '当天统计完整', partial_coverage: '整机用量为近似值', unknown: '完整性未知' };

function unavailable(result: Row): boolean {
  return result.status === 'error' || result.status === 'stale' || result.status === undefined;
}

export function renderVpsReport(
  input: VpsReportInput, reportPeriod?: 'morning' | 'evening', now = new Date(),
): VpsReportCard {
  const live = row(input.live);
  const usageResult = row(input.usage);
  const systemResult = row(input.system);
  const servicesResult = row(input.services);
  const overviewResult = row(input.overview);
  const fuseResult = row(input.fuse);
  const attention: string[] = [];
  const sections: string[][] = [];

  const overview = row(overviewResult.data);
  const morning = reportPeriod === 'morning';
  const label = morning ? '昨日' : '今日';
  const day = row(row(overview.dailyUsage)[morning ? 'yesterday' : 'today']);
  const expectedDay = shanghaiDay(morning ? new Date(now.getTime() - 86_400_000) : now);
  const fuse = row(fuseResult.data);
  const currentFuse = fuse.day === shanghaiDay(now) && recent(fuse.lastSampleAt, now);
  const cap = finite(fuse.capThresholdBytes);
  const warning = finite(fuse.warningThresholdBytes);
  if (day.day !== expectedDay || (!morning && !recent(day.endAt, now))) {
    attention.push(`${label}流量数据不可用或已过期`);
    sections.push([`🕛 **${label}流量** · 自然日统计不可用或已过期`]);
  } else {
    const lines = [
      `🕛 **${label}流量** ${expectedDay.slice(5)} · 北京时间${morning ? '' : ' ' + stamp(day.endAt, false)}`,
      `• 整机计量 **${traffic(day.effectiveBytes)}**\n• 网卡收发 ${traffic(day.localWanBytes)}`,
    ];
    const used = finite(day.effectiveBytes);
    if (used === null) attention.push(`${label}整机计量未知`);
    else if (morning) {
      if (cap !== null && cap > 0 && used >= cap) attention.push(`昨日用量已达 ${threshold(cap)} 保护线`);
      else if (warning !== null && warning > 0 && used >= warning) attention.push(`昨日用量已达 ${threshold(warning)} 预警线`);
    }
    if (day.coverage !== 'complete') lines.push(`• ${FUSE_COVERAGE[String(day.coverage)] ?? '完整性未知'}`);
    if (day.coverage === 'partial_coverage') lines.push('  跨零点的流量按时长分摊');
    sections.push(lines);
    const rows = Array.isArray(day.accounts) ? day.accounts.map(row) : [];
    const accounts = [`👥 **${label}账号**`, '双向估算 / 上下行载荷'];
    let resetCount = 0;
    let partial = false;
    for (const entry of rows.sort((a, b) => (finite(b.estimatedBytes) ?? -1) - (finite(a.estimatedBytes) ?? -1))) {
      const name = String(entry.accountId);
      if (finite(entry.payloadBytes) === null) {
        accounts.push(`• ${name} · 无记录`);
        continue;
      }
      const interrupted = entry.partial && entry.counterReset !== true;
      if (entry.counterReset === true) resetCount++;
      if (interrupted) partial = true;
      accounts.push(`• ${name}${interrupted ? ' ※' : ''}`, `  **${traffic(entry.estimatedBytes)}** / ${traffic(entry.payloadBytes)}`);
    }
    if (resetCount) accounts.push(`• ${resetCount} 个账号的计数器重置`, '  重置前后已累计，交界处可能少计');
    if (partial) accounts.push('※ 采样不完整，仅计已记录流量');
    if (!rows.some((entry) => finite(entry.payloadBytes) !== null)) attention.push(`${label}账号均无记录`);
    if (finite(day.unattributedBytes) !== null) {
      accounts.push(`• 整机与账号估算差额 ${traffic(day.unattributedBytes)}`);
      if (day.unattributedBytes === 0 && used !== null && used > 0) {
        accounts.push('  按载荷占比分摊整机用量', '  无法单独计量其他服务');
      } else {
        accounts.push('  双向估算按载荷的两倍计算', '  差额可能含其他服务或采样遗漏');
      }
    }
    sections.push(accounts);
  }

  // 📊 whole-plan traffic
  const usage = row(usageResult.usage);
  const usedPercent = finite(usage.usedPercent);
  if (unavailable(usageResult) || usedPercent === null) {
    attention.push('流量套餐数据不可用');
    sections.push(['📊 **流量套餐**', '• ⚠️ 套餐用量暂时读取失败']);
  } else {
    if (usedPercent >= 80) attention.push(`套餐已用 ${usedPercent.toFixed(1)}%`);
    const reset = stamp(usage.resetAt);
    const delta = finite(usage.deltaSincePreviousSampleBytes);
    sections.push([
      '📊 **流量套餐**',
      `${progressBar(usedPercent)} **${usedPercent.toFixed(1)}%**\n• 已用 **${traffic(usage.usedBytes)}** / ${traffic(usage.totalBytes)}`,
      `• 剩余 ${traffic(usage.remainingBytes)}\n• 重置日 **${reset ? reset.slice(0, 5) : '未知'}**${reset ? ` ${reset.slice(6)}` : ''}`,
      `• 较上次采样 ${usage.counterReset === true ? '计数器已重置' : delta === null ? '未知' : `+${traffic(delta)}`}`,
    ]);
  }

  // 🖥️ host
  const system = row(systemResult.system);
  const memory = row(system.memory);
  const root = row(system.rootFilesystem);
  const load = row(system.loadAverage);
  const serviceList = Array.isArray(servicesResult.services)
    ? servicesResult.services.map(row).filter((service) => service.name !== 'Hysteria2')
    : [];
  const liveInfo = row(live.live);
  const hostLines: string[] = ['🖥️ **主机**'];
  if (unavailable(systemResult) && !Object.keys(system).length) {
    attention.push('主机状态不可用');
    hostLines.push('• ⚠️ 系统状态读取失败（SSH 探针无数据）');
  } else {
    hostLines.push(`• 运行 ${duration(system.uptimeSeconds)}\n• 负载 ${fixed(load.oneMinute, 2)} / ${fixed(load.fiveMinutes, 2)} / ${fixed(load.fifteenMinutes, 2)}`);
    hostLines.push(`• 内存 ${bytes(memory.usedBytes)} / ${bytes(memory.totalBytes)}（${sharePercent(memory.usedBytes, memory.totalBytes)}）`);
    const rootPercent = finite(root.usedPercent);
    if (rootPercent !== null && rootPercent >= 85) attention.push(`根分区已用 ${rootPercent}%`);
    hostLines.push(`• 根分区 ${bytes(root.usedBytes)} / ${bytes(root.sizeBytes)}（${rootPercent === null ? '未知' : `${Math.round(rootPercent)}%`}）`);
  }
  if (liveInfo.state !== undefined && liveInfo.state !== 'running') attention.push(`VPS 状态：${String(liveInfo.state)}`);
  hostLines.push(`• KiwiVM：${liveInfo.state === 'running' ? '✅ 运行中' : liveInfo.state === undefined ? '⚠️ 状态未知' : `⚠️ ${String(liveInfo.state)}`}`);
  if (liveInfo.cpuThrottled == null) hostLines.push('• CPU 限速状态未知');
  else if (liveInfo.cpuThrottled === true) hostLines.push('• ⚠️ CPU 被限速');
  if (unavailable(servicesResult) && !serviceList.length) {
    attention.push('服务状态不可用');
    hostLines.push('• ⚠️ 核心服务状态读取失败');
  } else {
    const good = serviceList.filter((service) => service.healthy === true).map((service) => String(service.name));
    const bad = serviceList.filter((service) => service.healthy !== true).map((service) => String(service.name));
    if (bad.length) attention.push(`${bad.join('、')} 未运行`);
    if (good.length) hostLines.push(`• ✅ ${good.join('、')}`);
    if (bad.length) hostLines.push(`• ⚠️ **${bad.join('、')}** 异常`);
  }
  sections.push(hostLines);

  // 🛡️ daily fuse and security
  const security = row(overview.security);
  const safety: string[] = ['🛡️ **流量保护与安全**'];
  if (currentFuse && typeof fuse.state === 'string') {
    const state = fuse.state;
    if (FUSE_BAD.has(state)) attention.push(`流量保护：${FUSE_STATE[state] ?? state}`);
    const watched = fuse.sourceStatus === 'provider_confirmed' || fuse.sourceStatus === 'local_wan_estimate'
      ? finite(fuse.effectiveBytes) : null;
    const remaining = watched === null || cap === null ? '距保护线 未知'
      : watched >= cap ? '已达到保护线' : `距保护线 ${traffic(cap - watched)}`;
    safety.push(`• 今日已用 **${traffic(watched)}** 截至 ${stamp(fuse.lastSampleAt, false)}\n• ${remaining}`);
    safety.push(`• 预警 ${threshold(warning)} · 保护线 ${threshold(cap)}\n• 北京时间 00:00 重置`);
    safety.push(`• 保护状态 ${FUSE_BAD.has(state) ? '⚠️ ' : ''}**${FUSE_STATE[state] ?? state}**`);
    safety.push(`• ${FUSE_SOURCE[String(fuse.sourceStatus)] ?? '来源未知'}，${FUSE_COVERAGE[String(fuse.coverage)] ?? '完整性未知'}`);
    if (state === 'CAPPED') {
      const rate = finite(fuse.rateBitsPerSecond);
      const next = stamp(fuse.nextRecoveryAt);
      if (rate !== null) safety.push(`• 出口限速 ${fixed(rate / 1_000_000, 1)} Mbps`);
      if (next) safety.push(`• 恢复于 ${next}`);
    }
    if (FUSE_BAD.has(state)) safety.push('• 保护仅限出口，入站仍计费');
  } else {
    attention.push('流量保护状态未知');
    safety.push('• ⚠️ 无法确认是否正在限速');
  }
  const signals = Array.isArray(security.signals) ? security.signals.map(row) : [];
  for (const signal of signals) {
    if (signal.code === 'hy2_auth_failures' || signal.code === 'hy2_auth_rate_limited') continue;
    if (signal.code === 'reality_fallback_traffic') safety.push(`• ⚠️ Reality 回落流量 ${bytes(signal.value)}\n  超过阈值 ${bytes(signal.threshold)}，尚不能判定入侵`);
    else safety.push(`• ⚠️ 观察到可疑信号：${String(signal.code ?? '未知')}`);
  }
  sections.push(safety);

  // 🔎 data quality
  const sources = row(overview.sources);
  const retiredSources = new Set(['hysteria_traffic', 'hysteria_online', 'reality_fallback']);
  const sourceNames: Record<string, string> = {
    provider: 'VPS 服务商计量', xray: '账号流量统计', xray_online: '账号在线状态',
  };
  const bad = Object.entries(sources)
    .filter(([name, source]) => !retiredSources.has(name) && row(source).status !== 'ok')
    .map(([name]) => sourceNames[name] ?? '其他监控来源');
  const quality: string[] = ['🔎 **数据状态**'];
  if (bad.length) attention.push(`${bad.join('、')}异常或过期`);
  quality.push(!Object.keys(sources).length ? '• 监控来源状态未知' : bad.length ? `• ⚠️ 异常或过期\n  ${bad.join('\n  ')}` : '• 当前监控数据已更新');
  sections.push(quality);

  const failed = unavailable(usageResult) && unavailable(systemResult);
  const conclusion = failed
    ? '❌ 多项数据读取失败'
    : attention.length ? `⚠️ 需要关注：${attention.join('；')}`
      : day.partial ? '仅统计已记录的流量' : '✅ 运行正常';
  const headline = attention.length && !failed ? `⚠️ **需要关注**\n• ${attention.join('\n• ')}` : `**结论：** ${conclusion}`;
  const text = [headline, ...sections.flatMap((section) => ['', ...section])].join('\n');
  return { text, conclusion, attention, failed };
}

async function settle(call: () => Promise<unknown>): Promise<unknown> {
  try { return await call(); } catch (error) { return { status: 'error', error: { message: error instanceof Error ? error.message : String(error) } }; }
}

export async function vpsReport(
  config: AmadeusConfig,
  context: OpenClawPluginToolContext,
  notifier: OwnerNotifier,
  notifyOwner: boolean,
  reportPeriod?: 'morning' | 'evening',
  signal?: AbortSignal,
): Promise<unknown> {
  if ((notifyOwner || reportPeriod) && (isGroupContext(context) || !isTrustedOwnerContext(context))) {
    throw new Error('VPS owner notification requires direct owner authorization');
  }
  const [live, usage, sshCombined, overview, fuse] = await Promise.all([
    settle(() => getVpsLiveStatus(config, signal)),
    settle(() => getVpsUsage(config, signal)),
    getVpsSystemAndServices(config, signal),
    settle(() => getVpsSubscriptionOverview(config, context, signal)),
    settle(() => getVpsTrafficFuseStatus(config, context, signal)),
  ]);
  const { system, services } = sshCombined;
  const now = new Date();
  const card = renderVpsReport({ live, usage, system, services, overview, fuse }, reportPeriod, now);
  let notification: unknown;
  if (notifyOwner) {
    const occurredAt = now.toISOString();
    const period = reportPeriod ?? 'manual';
    const eventKey = reportPeriod ? `vps-report:${shanghaiDay(now)}:${reportPeriod}` : `vps-report:manual:${occurredAt}:evening`;
    const healthy = !card.failed && !card.attention.length;
    const checkedAt = row(usage).checkedAt;
    notification = await notifier.notify(ownerEventForContext(adaptWorldlineNotification({
      type: 'worldline_notification_intent',
      eventType: reportPeriod ? `vps_report_${period}` : 'vps_report_manual',
      kind: healthy ? 'scheduled_report' : 'status_changed',
      severity: healthy ? 'success' : card.failed ? 'error' : 'warning',
      significance: healthy ? 'notable' : card.failed ? 'critical' : 'major',
      eventKey,
      source: 'vps-report',
      headline: reportPeriod === 'morning' ? '☁️ VPS 晨间报告' : reportPeriod === 'evening' ? '☁️ VPS 晚间报告' : '☁️ VPS 状态报告',
      facts: [],
      summary: card.text,
      ...(typeof checkedAt === 'string' ? { dataUpdatedAt: checkedAt } : {}),
      occurredAt,
    }), context));
  }
  return { text: card.text, conclusion: card.conclusion, ...(notification === undefined ? {} : { notification }) };
}
