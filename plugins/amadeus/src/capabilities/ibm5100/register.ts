import type { OpenClawPluginApi, OpenClawPluginToolContext } from 'openclaw/plugin-sdk/core';
import { textResult } from 'openclaw/plugin-sdk/tool-results';
import { Type, type Static } from 'typebox';
import { Value } from 'typebox/value';
import { ownerRouting } from '../../config.js';
import { isOwnerDirectSession, ownerLookups } from '../../dm-digest.js';
import type { PerformanceToolTraceRunner } from '../../performance-observability.js';
import type { Infer } from '../../intent/structured.js';
import { registerPower } from './power.js';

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

const descriptions = {
  snapshot: '只读查询 IBM-5100 Windows 游戏电脑当前可达性、硬件负载、前台游戏、帧率和网络等实测数据。不可达不等于关机，缺测不等于零。查历史用 amadeus_ibm5100_catalog 和 amadeus_ibm5100_history。',
  catalog: '发现 IBM-5100 游戏电脑已有的历史指标。目标机器有歧义先澄清，按问题选择指标交给 history。',
  history: '只读查询 IBM-5100 游戏电脑历史。Unix 秒，各桶给出样本数、最小、最大和均值或游戏样本分布。区分暂停值和实时值，探针时延不等于游戏延迟。',
};

export function registerIbm5100(api: OpenClawPluginApi, groupEnabled: (id: string) => boolean,
  power?: { infer: Infer; readKey: () => Promise<string | undefined> }, trace?: PerformanceToolTraceRunner) {
  const owner = ownerLookups(api, {});
  function authorized(ctx: OpenClawPluginToolContext) {
    const account = ownerRouting(api).ownerWhatsappAccountId;
    const route = ctx.deliveryContext;
    if (ctx.agentId !== 'main' || ctx.messageChannel !== 'whatsapp' || ctx.agentAccountId !== account ||
        (route?.accountId !== undefined && route.accountId !== account) ||
        (route?.channel !== undefined && route.channel !== 'whatsapp')) return false;
    const key = ctx.sessionKey ?? '';
    const peers = [ctx.nativeChannelId, route?.to].filter((v): v is string => v !== undefined);
    const group = /^agent:main:whatsapp:group:(\d+(?:-\d+)?@g\.us):thread:whatsapp-account-([\w.-]+)$/u.exec(key);
    if (group) return group[2] === account && peers.every(id => id === group[1] || id === 'whatsapp:' + group[1])
      && groupEnabled(group[1]!);
    if (!ctx.senderIsOwner || !key.startsWith(`agent:main:whatsapp:${account}:direct:`)) return false;
    const digits = owner.getSync();
    return isOwnerDirectSession(key, digits) && [...peers, ctx.requesterSenderId].every(id =>
      /^(?:whatsapp:)?\+?([1-9]\d{6,14})(?:@s\.whatsapp\.net)?$/u.exec(id ?? '')?.[1] === digits);
  }

  registerPower(api, authorized, groupEnabled, power?.infer, power?.readKey, trace);
  for (const path of ['snapshot', 'catalog', 'history'] as const) {
    const name = 'amadeus_ibm5100_' + path;
    const parameters = path === 'history' ? history : noTarget;
    api.registerTool(ctx => {
      if (!authorized(ctx)) return null;
      return {
        name, label: name, description: descriptions[path], parameters,
        ...(path === 'snapshot' ? { catalogMode: 'direct-only' as const } : {}),
        async execute(_id, raw, signal) {
          if (!authorized(ctx)) return textResult('forbidden', { status: 'forbidden' });
          if (!Value.Check(parameters, raw)) return textResult('invalid_parameters', { status: 'invalid_parameters' });
          const query = path === 'history' ? historyQuery(raw as Static<typeof history>) : '';
          if (query === undefined) return textResult('invalid_time', { status: 'invalid_time' });
          try {
            const timeout = AbortSignal.timeout(10_000);
            const response = await fetch(`http://ibm5100-reader:8080/${path}${query ? '?' + query : ''}`, {
              redirect: 'error', signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
            });
            if (response.ok) {
              const data = await response.json();
              if (['ok', 'unreachable', 'no_data'].includes(data?.status)) return textResult(JSON.stringify(data), data);
            }
          } catch {}
          return textResult('监控服务不可用，无法判断电脑状态。', { status: 'unavailable' });
        },
      };
    }, { name });
  }
}
