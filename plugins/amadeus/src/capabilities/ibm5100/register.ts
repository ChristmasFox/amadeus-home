import type { OpenClawPluginApi, OpenClawPluginToolContext } from 'openclaw/plugin-sdk/core';
import { textResult } from 'openclaw/plugin-sdk/tool-results';
import { Value } from 'typebox/value';
import { ownerRouting } from '../../config.js';
import { isOwnerDirectSession, ownerLookups } from '../../dm-digest.js';
import type { PerformanceToolTraceRunner } from '../../performance-observability.js';
import type { Infer } from '../../intent/structured.js';
import { registerPower } from './power.js';
import { history, noTarget, readMetrics } from './reader.js';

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
          if (path !== 'snapshot') {
            const data = await readMetrics(path, raw, signal);
            if (data.status === 'invalid_parameters' || data.status === 'invalid_time') return textResult(data.status, data);
            if (data.status === 'unavailable') return textResult('监控服务不可用，无法判断电脑状态。', data);
            return textResult(JSON.stringify(data), data);
          }
          if (!Value.Check(noTarget, raw)) return textResult('invalid_parameters', { status: 'invalid_parameters' });
          try {
            const timeout = AbortSignal.timeout(10_000);
            const response = await fetch('http://ibm5100-reader:8080/snapshot', {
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
