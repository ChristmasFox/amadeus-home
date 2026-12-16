import assert from 'node:assert/strict';
import test from 'node:test';
import { progressBar, renderVpsReport, type VpsReportInput } from '../src/vps-report.js';

const account = (accountId: string, total: number) => ({ accountId, totalsComplete: true, totalMonitoredBytes: total, knownMonitoredBytes: total, billingCycleBytes: total });
const at = new Date('2026-10-21T02:17:06Z');
const dailyAccounts = [
  { accountId: 'Labmem001', payloadBytes: 1_500_000_000, estimatedBytes: 3_000_000_000, partial: false },
  { accountId: 'Labmem002', payloadBytes: 100_000_000, estimatedBytes: 200_000_000, partial: false },
  { accountId: 'Labmem003', payloadBytes: 0, estimatedBytes: 0, partial: false },
  { accountId: 'Labmem004', payloadBytes: null, estimatedBytes: null, partial: true },
];
const today = {
  day: '2026-10-21', startAt: '2026-10-20T16:00:00Z', endAt: '2026-10-21T02:16:20Z',
  effectiveBytes: 3_500_000_000, localWanBytes: 3_540_000_000, coverage: 'complete',
  accounts: dailyAccounts, unattributedBytes: 300_000_000, partial: true,
};
const yesterday = {
  ...today, day: '2026-10-20', startAt: '2026-10-19T16:00:00Z', endAt: '2026-10-20T16:00:00Z',
  effectiveBytes: 50_300_000_000, localWanBytes: 50_350_000_000, coverage: 'partial_coverage',
  accounts: [{ ...dailyAccounts[0], payloadBytes: 30_000_000_000, estimatedBytes: 50_100_000_000 }, ...dailyAccounts.slice(1)],
  unattributedBytes: 0,
};
const input: VpsReportInput = {
  live: { status: 'partial', live: { state: 'running', cpuThrottled: null } },
  usage: { status: 'ok', usage: { usedBytes: 88_689_600_868, totalBytes: 1_073_741_824_000, remainingBytes: 985_052_223_132, usedPercent: 8.259862742200493, resetAt: '2026-11-17T09:39:14.000Z', deltaSincePreviousSampleBytes: 92_214_195, counterReset: false }, checkedAt: '2026-10-21T02:17:06.272Z' },
  system: { status: 'ok', system: { uptimeSeconds: 319_544, loadAverage: { oneMinute: 0.24, fiveMinutes: 0.05, fifteenMinutes: 0.02 }, memory: { totalBytes: 1_073_373_184, usedBytes: 344_834_048 }, rootFilesystem: { sizeBytes: 19_540_049_920, usedBytes: 2_071_572_480, usedPercent: 12 } } },
  services: { status: 'ok', services: ['Caddy', 'Xray', 'frps'].map((name) => ({ name, healthy: true })) },
  overview: {
    status: 'partial',
    data: {
      dailyUsage: { today, yesterday },
      monitoringStartedAt: '2026-10-17T12:27:16.000Z',
      billingCycleStartedAt: '2026-10-20T00:00:00.000Z',
      accounts: [account('Labmem001', 2_573_490_736), account('Labmem002', 3_900_000_000), account('Labmem003', 0), { accountId: 'Labmem004', totalsComplete: false, totalMonitoredBytes: null, knownMonitoredBytes: 5_000_000_000, billingCycleBytes: null }],
      legacy: { totalMonitoredBytes: 0 },
      reportWindow: { seconds: 43_200, startAt: '2026-10-20T14:16:20.000Z', endAt: '2026-10-21T02:16:20.000Z', providerBytes: 6_058_572_019, providerComplete: true, providerSampleCount: 720, subscriptionBytes: 2_936_271_736, subscriptionComplete: true, legacyBytes: null, legacyComplete: false, otherServiceBytes: 3_122_300_283, otherServiceStatus: 'uncalibrated', topAccount: { accountId: 'M204-Net-Core', windowBytes: 1_804_904_968 } },
      reconciliation: { status: 'uncalibrated' },
      sources: { provider: { status: 'ok' }, xray: { status: 'ok' } },
      security: { hysteriaAuth: { authFailuresWindow: 233, authRateLimitedWindow: 0 }, realityFallback: { windowTotalBytes: 44_672 }, signals: [{ code: 'reality_fallback_traffic', value: 44_672, threshold: 1024 }] },
    },
  },
  fuse: { status: 'ok', data: { state: 'NORMAL', day: today.day, lastSampleAt: today.endAt, effectiveBytes: today.effectiveBytes, warningThresholdBytes: 40_000_000_000, capThresholdBytes: 50_000_000_000, coverage: 'complete', sourceStatus: 'provider_confirmed', rateBitsPerSecond: null, nextRecoveryAt: '2026-10-21T16:00:00.000Z' } },
};

/** Every bold span is followed by a space, a newline or the end, as the WhatsApp client requires. */
function boldSpansAreSpaced(text: string): boolean {
  return text.split('\n').every((line) => line.split('**').every((part, index) => index === 0 || index % 2 === 1 || part === '' || /^\s/u.test(part)));
}

test('the progress bar fills in tenths and never shows a non-zero share as empty', () => {
  assert.equal(progressBar(62), '▓▓▓▓▓▓░░░░');
  assert.equal(progressBar(8.26), '▓░░░░░░░░░');
  assert.equal(progressBar(0.3), '▓░░░░░░░░░');
  assert.equal(progressBar(0), '░░░░░░░░░░');
  assert.equal(progressBar(100), '▓▓▓▓▓▓▓▓▓▓');
  assert.equal(progressBar(null), '░░░░░░░░░░');
});

test('morning uses the closed Shanghai day, with today’s protection separate', () => {
  const { text, conclusion } = renderVpsReport(input, 'morning', at);
  assert.match(conclusion, /昨日用量已达 50 GB 保护线/u);
  assert.match(text, /整机用量为近似值\n  跨零点的流量按时长分摊/u);
  assert.doesNotMatch(text, /账号本计费周期载荷/u);
  assert.match(text, /昨日流量.*10-20 · 北京时间/u);
  assert.match(text, /整机计量 .*50\.30 GB.*\n• 网卡收发 50\.35 GB/u);
  assert.match(text, /Labmem001\n .*50\.10 GB.*30\.00 GB/u);
  assert.match(text, /差额 0 B\n  按载荷占比.*\n.*其他服务/u);
  assert.match(text, /今日已用 .*3\.50 GB.*\n• 距保护线 .*46\.50 GB/u);
  assert.doesNotMatch(text, /近 .*小时|近 24|昨日每人流量|增长最多|已限速/u);
});

test('yesterday’s thresholds use the meter without claiming a throttle event', () => {
  const report = (amount: number) => renderVpsReport({
    ...input, overview: { status: 'ok', data: { dailyUsage: { yesterday: {
      ...yesterday, effectiveBytes: amount, accounts: [{ ...yesterday.accounts[0], estimatedBytes: amount }],
    } } } },
  }, 'morning', at);
  assert.doesNotMatch(report(39_999_999_999).conclusion, /昨日用量/u);
  assert.match(report(40_000_000_000).conclusion, /昨日用量已达 40 GB 预警线/u);
  assert.match(report(50_000_000_000).conclusion, /昨日用量已达 50 GB 保护线/u);
  assert.doesNotMatch(report(50_000_000_000).text, /昨日已限速|正在限速/u);
  const delayed = renderVpsReport(input, 'morning', new Date('2026-10-21T02:19:21Z'));
  assert.match(delayed.conclusion, /昨日用量已达 50 GB 保护线.*流量保护状态未知/u);
  assert.doesNotMatch(delayed.text, /距保护线 46\.50 GB/u);
});

test('inactive counters stay out of data quality while stale metering is visible', () => {
  const data = (input.overview as { data: { sources: object } }).data;
  const report = (xray: string) => renderVpsReport({
    ...input, overview: { status: 'stale', data: { ...data, sources: {
      ...data.sources, xray: { status: xray }, reality_fallback: { status: 'stale' }, hysteria_traffic: { status: 'stale' },
    } } },
  }, 'evening', at);
  const active = report('ok');
  assert.doesNotMatch(active.text, /其他监控来源|监控来源异常或过期/u);
  assert.match(active.conclusion, /仅统计已记录的流量/u);
  assert.match(active.text, /Reality 回落流量/u);
  assert.match(report('stale').conclusion, /账号流量统计/u);
});

test('evening and manual cards lead with today, using decimal traffic units and binary host units', () => {
  const card = renderVpsReport(input, 'evening', at);
  const text = card.text;
  assert.equal(text, renderVpsReport(input, undefined, at).text);
  assert.match(text, /今日流量.*10-21 · 北京时间 10:16/u);
  assert.match(text, /整机计量 .*3\.50 GB.*\n• 网卡收发 3\.54 GB/u);
  assert.match(text, /账号.*\n双向估算.*上下行载荷/u);
  assert.match(text, /Labmem001\n .*3\.00 GB.*1\.50 GB/u);
  assert.match(text, /Labmem003\n .*0 B.*0 B/u);
  assert.match(text, /Labmem004 · 无记录/u);
  assert.match(text, /差额 .*300\.00 MB/u);
  assert.match(text, /预警 40 GB.*保护线 50 GB/u);
  assert.doesNotMatch(text, /昨日流量|近 .*小时|50\.30 GB|46\.57 GiB/u);
  assert.ok(text.includes('▓░░░░░░░░░ **8.3%**\n• 已用 **88.69 GB** / 1.07 TB'));
  assert.ok(text.includes('• 剩余 985.05 GB\n• 重置日 **11-17** 17:39'));
  assert.ok(text.includes('• 较上次采样 +92.21 MB'));
  assert.doesNotMatch(text, /账号本计费周期载荷|2\.57 GB/u);
  assert.ok(text.includes('• 运行 3 天 16 小时\n• 负载 0.24 / 0.05 / 0.02'));
  assert.ok(text.includes('• 内存 329 MiB / 1024 MiB（32%）'));
  assert.ok(text.includes('• ✅ Caddy、Xray、frps'));
  assert.ok(text.includes('CPU 限速状态未知'));
  assert.ok(text.includes('• 保护状态 **正常**\n• VPS 服务商计量，当天统计完整'));
  assert.ok(text.includes('Reality 回落流量 44 KiB\n  超过阈值 1 KiB'));
  assert.doesNotMatch(text, /Hysteria2|\bHY2\b/u);
  assert.doesNotMatch(text, /整机与代理归因的对账/u);
  assert.doesNotMatch(text, /\bB\)|UTC|CST|uncalibrated|partial|liveStatus|providerBytes|null|undefined/u);
  assert.equal(boldSpansAreSpaced(text), true);
  assert.ok(text.length < 2_800, `${text.length} characters`);
  assert.equal(card.failed, false);
});

test('stale and previous-format reports cannot substitute a rolling window or old day', () => {
  const old = renderVpsReport(input, 'morning', new Date('2026-10-22T01:30:00Z'));
  assert.match(old.text, /昨日流量.*(不可用|缺失|过期)/u);
  assert.doesNotMatch(old.text, /50\.30 GB|3\.50 GB|近 .*小时/u);
  const morning = renderVpsReport({ ...input, overview: { status: 'ok', data: { reportWindow: { providerBytes: 1200 } } } }, 'morning', at);
  assert.match(morning.text, /昨日流量.*(不可用|缺失|过期)/u);
  assert.doesNotMatch(morning.text, /1\.20 KB|近 .*小时/u);
  const late = renderVpsReport(input, 'evening', new Date('2026-10-21T02:25:00Z'));
  assert.match(late.text, /今日流量.*(不可用|缺失|过期)/u);
  assert.doesNotMatch(late.text, /3\.50 GB|保护状态 \*\*正常/u);
});

test('warnings are actionable and degraded metering never implies known headroom', () => {
  const fuse = (input.fuse as { data: object }).data;
  const report = (state: string, sourceStatus: string) => renderVpsReport({
    ...input, fuse: { status: 'partial', data: { ...fuse, state, sourceStatus, effectiveBytes: 41_000_000_000 } },
  }, 'morning', at);
  const warned = report('WARNED', 'provider_confirmed');
  assert.match(warned.conclusion, /需要关注.*已预警/u);
  assert.match(warned.text, /距保护线 9\.00 GB/u);
  const stale = report('DEGRADED', 'unknown');
  assert.match(stale.text, /今日已用 .*未知.*\n• 距保护线 未知/u);
  assert.doesNotMatch(stale.text, /41\.00 GB|9\.00 GB/u);
});

test('failures and incomplete data stay visible and change the conclusion', () => {
  const degraded = renderVpsReport({
    ...input,
    usage: { status: 'ok', usage: { ...(input.usage as { usage: object }).usage, usedPercent: 83.4, usedBytes: 895_000_000_000, counterReset: false } },
    services: { status: 'ok', services: [{ name: 'Caddy', healthy: true }, { name: 'Xray', healthy: false }] },
    fuse: { status: 'error', data: null },
    live: { status: 'error' },
  }, 'evening', at);
  assert.match(degraded.conclusion, /^⚠️ 需要关注：.*套餐已用 83\.4%.*Xray 未运行/u);
  assert.ok(degraded.text.includes('• ⚠️ 无法确认是否正在限速'));
  assert.ok(degraded.text.includes('✅ Caddy\n• ⚠️ **Xray** 异常'));
  assert.ok(degraded.text.includes('KiwiVM：⚠️ 状态未知'));
  const notInstalled = renderVpsReport({ ...input, fuse: { status: 'stale', error: { code: 'TRAFFIC_FUSE_UNAVAILABLE' }, data: null } });
  assert.match(notInstalled.text, /无法确认是否正在限速/u);
  assert.equal(notInstalled.text.includes('入口流量可能已被计费'), false);
  const down = renderVpsReport({ ...input, usage: { status: 'error' }, system: { status: 'error' }, overview: { status: 'error' }, services: { status: 'error' }, fuse: { status: 'error' }, live: { status: 'error' } });
  assert.equal(down.failed, true);
  assert.match(down.text, /^\*\*结论：\*\* ❌ 多项数据读取失败/u);
  assert.ok(down.text.includes('• ⚠️ 套餐用量暂时读取失败'));
  assert.doesNotMatch(down.text, /0\.0%|\b0 B\b/u);
});

test('partial accounts share one note, distinct from absent records and measured zero', () => {
  const accounts = dailyAccounts.map(entry => ({ ...entry, partial: true }));
  const { text } = renderVpsReport({
    ...input, overview: { status: 'ok', data: { dailyUsage: { today: { ...today, accounts } } } },
  }, 'evening', at);
  assert.match(text, /Labmem001 ※\n  [*]{2}3\.00 GB[*]{2} \/ 1\.50 GB/u);
  assert.match(text, /Labmem003 ※\n .*0 B.*0 B/u);
  assert.match(text, /Labmem004 · 无记录/u);
  assert.equal(text.match(/采样不完整/gu)?.length, 1);
  assert.match(text, /差额可能含其他服务或采样遗漏/u);
});

test('counter resets share one note and preserve separately incomplete accounts', () => {
  const report = (count: number) => renderVpsReport({
    ...input, overview: { status: 'ok', data: { dailyUsage: { today: {
      ...today, accounts: dailyAccounts.map((entry, i) => ({ ...entry, partial: true, counterReset: i < count })),
    } } } },
  }, 'evening', at).text;
  const all = report(3);
  assert.match(all, /3 个账号的计数器重置\n  重置前后已累计，交界处可能少计/u);
  assert.equal(all.match(/计数器重置/gu)?.length, 1);
  assert.doesNotMatch(all, /※|采样不完整/u);
  assert.match(all, /Labmem004 · 无记录/u);
  const mixed = report(2);
  assert.match(mixed, /2 个账号的计数器重置/u);
  assert.match(mixed, /Labmem003 ※/u);
  assert.match(mixed, /※ 采样不完整/u);
});
