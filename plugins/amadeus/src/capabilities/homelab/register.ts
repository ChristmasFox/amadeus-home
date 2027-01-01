import { readFileSync } from 'node:fs';
import type { OpenClawPluginApi, OpenClawPluginToolContext } from 'openclaw/plugin-sdk/core';
import { adaptWorldlineNotification } from '@rine-kit/presentation';
import { configFor, type AmadeusConfig } from '../../config.js';
import { SPEECH_METRICS_PATH } from '../../delivery-speech.js';
import { assertMacHostQueryContext, isGroupContext, macHostStatus } from '../macos-host/register.js';
import { renderHomelabReport } from '../../homelab-report.js';
import { requestJson } from '../../http.js';
import { isTrustedOwnerContext, ownerEventForContext, type OwnerNotifier } from '../../owner.js';
import { registerTool } from '../../shared/register-tool.js';
import { Type } from 'typebox';

function formatDurationZh(ms: number): string {
  const totalSec = Math.round(ms / 1000);
  const min = Math.floor(totalSec / 60);
  const sec = totalSec % 60;
  return min > 0 ? `${min} 分 ${sec} 秒` : `${sec} 秒`;
}

export const TTS_METRICS_PATH = '/data/tts-metrics.jsonl';

export function renderSpeechMorningSummary(nowMs = Date.now(), metricsPath = SPEECH_METRICS_PATH, ttsMetricsPath = TTS_METRICS_PATH): string {
  let raw = '';
  try { raw = readFileSync(metricsPath, 'utf8'); } catch { return '🎙️ 语音合成链路（近 24h）\n• 近 24h 无语音合成请求'; }
  const cutoff = nowMs - 24 * 60 * 60 * 1000;
  const ttsRows: Array<{ ts: number; model: string; voice?: string; used?: boolean }> = [];
  try {
    const ttsRaw = readFileSync(ttsMetricsPath, 'utf8');
    for (const line of ttsRaw.split('\n')) {
      if (!line.trim()) continue;
      try {
        const parsed = JSON.parse(line) as { ts?: number; model?: string; voice?: string };
        if (typeof parsed.ts === 'number' && parsed.ts >= cutoff - 60_000 && typeof parsed.model === 'string') {
          ttsRows.push({ ts: parsed.ts, model: parsed.model, ...(typeof parsed.voice === 'string' ? { voice: parsed.voice } : {}) });
        }
      } catch { /* ignore malformed lines */ }
    }
  } catch { /* optional 9Router metrics mount may be absent */ }
  const resolveProviderModel = (ts: number, model: string, voice?: string): string => {
    if (!model.startsWith('amadeus-tts') || !ttsRows.length) return model;
    let best: typeof ttsRows[number] | undefined;
    let bestDelta = 10_001;
    for (const candidate of ttsRows) {
      if (candidate.used) continue;
      if (voice && candidate.voice && candidate.voice !== voice) continue;
      const delta = Math.abs(ts - candidate.ts);
      if (delta < bestDelta) { best = candidate; bestDelta = delta; }
    }
    if (best) { best.used = true; return best.model; }
    return model;
  };
  const rows: Array<{ model: string; ok: boolean; audio_ms?: number; synth_ms: number }> = [];
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    try {
      const parsed = JSON.parse(line) as { ts?: number; model?: string; voice?: string; ok?: boolean; audio_ms?: number; synth_ms?: number };
      if (typeof parsed.ts === 'number' && parsed.ts >= cutoff && typeof parsed.model === 'string') {
        const resolvedModel = resolveProviderModel(parsed.ts, parsed.model, typeof parsed.voice === 'string' ? parsed.voice : undefined);
        rows.push({ model: resolvedModel, ok: parsed.ok === true, ...(typeof parsed.audio_ms === 'number' ? { audio_ms: parsed.audio_ms } : {}), synth_ms: typeof parsed.synth_ms === 'number' ? parsed.synth_ms : 0 });
      }
    } catch { /* ignore malformed lines */ }
  }
  if (!rows.length) return '🎙️ 语音合成链路（近 24h）\n• 近 24h 无语音合成请求';
  const okRows = rows.filter((r) => r.ok);
  const totalAudioMs = okRows.reduce((sum, r) => sum + (r.audio_ms ?? 0), 0);
  const avgAudioSec = okRows.length ? (totalAudioMs / okRows.length / 1000).toFixed(1) : '0.0';
  const localRows = rows.filter((r) => r.model.includes('mlx') || r.model.includes('local') || r.model.includes('s2-pro'));
  const cloudRows = rows.filter((r) => !localRows.includes(r));
  const avgSec = (list: typeof rows) => (list.reduce((sum, r) => sum + r.synth_ms, 0) / list.length / 1000).toFixed(1);
  const synthParts = [
    ...(cloudRows.length ? [`云端 ${avgSec(cloudRows)}s`] : []),
    ...(localRows.length ? [`本地 ${avgSec(localRows)}s`] : []),
  ];
  const rate = ((okRows.length / rows.length) * 100).toFixed(1);
  const byModel = new Map<string, typeof rows>();
  for (const r of rows) { const list = byModel.get(r.model) ?? []; list.push(r); byModel.set(r.model, list); }
  const lines = [
    '🎙️ 语音合成链路（近 24h）',
    `• 总请求：${rows.length} 次 · 成功 ${okRows.length} · 失败 ${rows.length - okRows.length} · 成功率 ${rate}%`,
    `• 总语音时长：${formatDurationZh(totalAudioMs)}（平均 ${avgAudioSec}s/条）`,
    `• 平均耗时：${synthParts.join(' · ')}`,
  ];
  for (const [model, list] of byModel) {
    const mOk = list.filter((r) => r.ok);
    const mRate = ((mOk.length / list.length) * 100).toFixed(1);
    const mAudioMs = mOk.reduce((sum, r) => sum + (r.audio_ms ?? 0), 0);
    lines.push(`• ${model}：${list.length} 次（成功 ${mOk.length} / 失败 ${list.length - mOk.length} · ${mRate}% · 语音 ${formatDurationZh(mAudioMs)}）`);
  }
  return lines.join('\n');
}

/** requestJson only resolves for an HTTP 2xx, so an HTML body (qBittorrent, the router login page) is a live service. */
function healthy(value: unknown): boolean {
  if (!value || typeof value !== 'object') return true;
  const item = value as Record<string, unknown>;
  return item.statusCode === undefined ? true : Number(item.statusCode) >= 200 && Number(item.statusCode) < 300;
}

function hostRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' ? value as Record<string, unknown> : { status: 'unavailable', error: 'host telemetry unavailable' };
}

async function probe(url: string, signal?: AbortSignal): Promise<{ ok: boolean; data?: unknown }> {
  try {
    // Plain GET: several roots (qBittorrent, the router login) are HTML pages, not JSON.
    const data = await requestJson(url, { ...(signal ? { signal } : {}), timeoutMs: 8_000, headers: { Accept: '*/*' } });
    return { ok: healthy(data), data };
  } catch { return { ok: false }; }
}

const HOMELAB_CACHE_TTL_MS = 5_000;
const homelabCache = new Map<string, { at: number; value: unknown }>();
const homelabInflight = new Map<string, Promise<unknown>>();

export async function homelabStatus(
  config: AmadeusConfig,
  context: OpenClawPluginToolContext,
  notifier: OwnerNotifier,
  notifyOwner: boolean,
  reportPeriod?: 'morning' | 'evening',
  signal?: AbortSignal,
): Promise<unknown> {
  assertMacHostQueryContext(context);
  if ((notifyOwner || reportPeriod) && (isGroupContext(context) || !isTrustedOwnerContext(context))) {
    throw new Error('HomeLab owner notification requires direct owner authorization');
  }
  const cacheKey = `${config.macHostAgentBaseUrl}|${config.homeLabServiceBaseUrl}|${config.openWrtBaseUrl}`;
  if (!notifyOwner && !reportPeriod) {
    const cached = homelabCache.get(cacheKey);
    if (cached && Date.now() - cached.at <= HOMELAB_CACHE_TTL_MS) return cached.value;
    const inflight = homelabInflight.get(cacheKey);
    if (inflight) return inflight;
  }
  const load = async (): Promise<unknown> => {
    const serviceUrls: Record<string, string> = {
      OpenClaw: 'http://openclaw:18789/healthz',
      Immich: `${config.homeLabServiceBaseUrl}:2283/api/server/ping`,
      Emby: `${config.homeLabServiceBaseUrl}:8096/emby/system/info/public`,
      qBittorrent: `${config.homeLabServiceBaseUrl}:8080/`,
    };
    const services: Record<string, boolean> = {};
    const [hostRaw, , openWrt] = await Promise.all([
      macHostStatus(config, context, signal),
      Promise.all(Object.entries(serviceUrls).map(async ([name, url]) => {
        services[name] = (await probe(url, signal)).ok;
      })),
      probe(`${config.openWrtBaseUrl}/`, signal),
    ]);
    const host = hostRecord(hostRaw);
    services.OpenWrt = openWrt.ok;
    const unavailable = host.status !== 'ok';
    const anomalies = Array.isArray(host.anomalies) ? host.anomalies : [];
    const activeAnomalies = anomalies.filter((item) => !item || typeof item !== 'object' || (item as Record<string, unknown>).status !== 'resolved');
    const serviceEntries = Object.entries(services).filter(([name]) => name !== 'OpenWrt');
    const unhealthyServices = serviceEntries.filter(([, ok]) => !ok).map(([name]) => name);
    const conclusion = unavailable ? '❌ 宿主机遥测不可用' : activeAnomalies.length || unhealthyServices.length || !openWrt.ok ? '⚠️ 需要关注' : '✅ 正常';
    const text = renderHomelabReport({ host, unavailable, conclusion, services: Object.fromEntries(serviceEntries), routerOk: openWrt.ok, anomalies });
    let notification: unknown;
    if (notifyOwner) {
      const occurredAt = new Date().toISOString();
      const date = occurredAt.slice(0, 10);
      const period = reportPeriod ?? 'manual';
      const eventKey = reportPeriod ? `mac-host-report:${date}:${reportPeriod}` : `mac-host-report:manual:${occurredAt}`;
      const allHealthy = !unavailable && Object.values(services).every(Boolean) && !activeAnomalies.length;
      notification = await notifier.notify(ownerEventForContext(adaptWorldlineNotification({
        type: 'worldline_notification_intent',
        eventType: reportPeriod ? `mac_host_report_${reportPeriod}` : 'mac_host_report',
        kind: allHealthy ? 'scheduled_report' : 'network_degraded',
        severity: allHealthy ? 'success' : unavailable ? 'error' : 'warning',
        significance: allHealthy ? 'notable' : unavailable ? 'critical' : 'major',
        eventKey,
        source: 'mac-host-report',
        headline: reportPeriod === 'morning' ? '🖥 M204 晨间状态' : reportPeriod === 'evening' ? '🖥 M204 晚间状态' : '🖥 M204 状态',
        facts: [],
        summary: reportPeriod === 'morning' ? `${text}\n\n${renderSpeechMorningSummary()}` : text,
        ...(typeof host.observedAt === 'string' ? { dataUpdatedAt: host.observedAt } : {}),
        occurredAt,
      }), context));
    }
    const result = { text, host, services, openWrt: { ok: openWrt.ok, data: openWrt.data }, anomalies, ...(notification === undefined ? {} : { notification }) };
    if (!notifyOwner && !reportPeriod && !unavailable && unhealthyServices.length === 0 && openWrt.ok) {
      if (homelabCache.size >= 16) homelabCache.clear();
      homelabCache.set(cacheKey, { at: Date.now(), value: result });
    }
    return result;
  };
  if (notifyOwner || reportPeriod) return load();
  const promise = load().finally(() => { homelabInflight.delete(cacheKey); });
  homelabInflight.set(cacheKey, promise);
  return promise;
}

const HomeLabParameters = Type.Object({
  notifyOwner: Type.Optional(Type.Boolean()),
  reportPeriod: Type.Optional(Type.Union([Type.Literal('morning'), Type.Literal('evening')])),
}, { additionalProperties: false });

export function registerHomeLab(api: OpenClawPluginApi): void {
  registerTool(api, 'amadeus_homelab_status', 'Read current HomeLab host and service status from owner or group query contexts. It never restarts or modifies services; notifyOwner is an explicit direct-owner-only delivery request.', HomeLabParameters, async (params, context, notifier, signal) => homelabStatus(configFor(api), context, notifier, params.notifyOwner === true, params.reportPeriod, signal));
}
