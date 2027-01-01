import { controlTurnHint, planHint } from '../../intent/tool-domains.js';
import { collectorShutdown } from './collector-shutdown.js';
import { turnProgress } from '../../delivery-boundary.js';
import { Type } from 'typebox';
import { pcTheater, receiptText, taskState } from '../ibm5100/pc-replies.js';
import type { gameTheater } from '../ibm5100/game-theater.js';
import { planTimeout } from '../ibm5100/game-preflight.js';
import { observePower } from '../ibm5100/power.js';
import { createHash, createHmac, randomUUID } from 'node:crypto';
import { isPromise } from 'node:util/types';
import { readFileSync, statSync } from 'node:fs';
import { mainLabGroup } from '../../lab-events.js';
import type { OpenClawPluginApi } from 'openclaw/plugin-sdk/core';
import { textResult } from 'openclaw/plugin-sdk/tool-results';
import { collectorPerson } from '../collector/register.js';
import { memberTask, type Plan, requestControl, shutdownHeartbeat } from './member-control.js';
import { Value } from 'typebox/value';
import { command, controlInstructions, reviewed, validSequence } from '../ibm5100/game-plan.js';
import { configFor, ownerRouting } from '../../config.js';
import { isOwnerDirectSession } from '../../dm-digest.js';
import { record, structured, type Infer } from '../../intent/structured.js';

const parameters = Type.Object({ ...command.properties, receiptText }, { additionalProperties: false });
const isolation = Symbol.for('amadeus.whatsapp.single-text');
type Native = {
  body?: string; unchanged?: boolean; audio?: boolean; transcript?: string; provenance?: string;
  transport?: {
    senderJid?: string; senderE164?: string; groupJid?: string;
    forwarded?: boolean; batched?: boolean; fromMe?: boolean; plainText?: boolean;
    singleText?: { [isolation]?: Promise<boolean> };
  };
};
type Turn = {
  session: string; messageId: string; owner: string; sender: string; account: string;
  body: string; to: string; at: number; single: Promise<boolean>;
  run?: string; claimed?: boolean;
};
const registry = Symbol.for('amadeus.cloud-pc.power.v1');
const turns = (globalThis as typeof globalThis & { [registry]?: Map<string, Turn> })[registry] ??= new Map();
const messageIds = Symbol.for('amadeus.cloud-pc.messages.v1');
const seen = (globalThis as typeof globalThis & { [messageIds]?: Set<string> })[messageIds] ??= new Set();
const phone = (value?: string) => /^(?:whatsapp:)?\+?([1-9]\d{6,14})(?:@s\.whatsapp\.net)?$/u.exec(value ?? '')?.[1];
const fresh = (at: number) => Number.isSafeInteger(at) && at <= Date.now() + 999 && Date.now() - at < 120_000;
const quoted = (v: { replyToId?: string; replyToIdFull?: string; replyToBody?: string; replyToSender?: string; replyToIsQuote?: boolean }) =>
  v.replyToIsQuote || [v.replyToId, v.replyToIdFull, v.replyToBody, v.replyToSender].some(x => x !== undefined);


type Grant = { phone: string; key: string; alias: string; group: string };
function load(): Grant | undefined {
  try {
    const file = '/data/secrets/cloud-pc.json';
    if (statSync(file).mode & 0o077) return;
    const g = JSON.parse(readFileSync(file, 'utf8'));
    if (/^\+[1-9]\d{6,14}$/u.test(g.phone) && /^[a-f0-9]{64}$/u.test(g.key) &&
        typeof g.alias === 'string' && g.alias && typeof g.group === 'string' && g.group) return g;
  } catch { return; }
}

const name = 'amadeus_cloud_pc';
export async function submitPc(action: string, id: string, key: string, signal: AbortSignal, current: () => boolean, transport = fetch) {
  if (!current() || signal.aborted) return 'forbidden';
  if (action === 'shutdown') return collectorShutdown(id, key, signal, current);
  if (action !== 'wake' && action !== 'status') return 'forbidden';
  const body = JSON.stringify({ action, id, at: Date.now(), mode: action === 'wake' ? 'live' : 'preview' });
  const sign = (input: string) => createHmac('sha256', key).update(input).digest('hex');
  const res = await transport('http://host.docker.internal:8123/api/amadeus/pc', {
    method: 'POST', redirect: 'error', signal, body, headers: { 'X-PC-MAC': sign(body), 'Content-Type': 'application/json' },
  });
  const data: unknown = res.ok && await res.json();
  if (!record(data) || typeof data.status !== 'string' || data.mac !== sign(body + ':' + data.status) ||
      !['online','offline','waking','wake_sent','shutdown_requested','preview_wake','preview_shutdown','no_shutdown','busy','unknown'].includes(data.status)) return 'unknown';
  return data.status;
}

export function registerCloudPc(api: OpenClawPluginApi, infer: Infer = structured(api.config),
  grant = load, group = () => mainLabGroup(configFor(api).labChatterGroupTargetFile), send = submitPc, resolve = collectorPerson, control = requestControl,
  heartbeatSample = shutdownHeartbeat) {
  const busy = Symbol.for('amadeus.cloud-pc.active.v1');
  const running = (globalThis as typeof globalThis & { [busy]?: Map<string, Turn> })[busy] ??= new Map();
  const retries = new Map<string, Plan>();
  api.on('before_dispatch', (event, ctx) => {
    const { sessionKey: session, messageId, accountId: account, senderId: sender } = ctx;
    if (!session || !account || account !== ownerRouting(api).ownerWhatsappAccountId || ctx.channelId !== 'whatsapp') return;
    const native = (event as { amadeusHabitatNative?: Native }).amadeusHabitatNative;
    const t = native?.transport;
    if (!t?.senderE164) return;
    const digits = phone(t.senderE164);
    const g = grant();
    if (!digits || t.senderE164 !== '+' + digits) return;
    const slot = JSON.stringify([session, digits]);
    const prior = turns.get(slot);
    const at = event.timestamp;
    if (!at || !fresh(at) || (prior && prior.at > at) ||
        !messageId || messageId !== event.messageId || event.sessionKey !== session ||
        !sender || sender !== event.senderId || event.channel !== 'whatsapp') return;
    const messageKey = JSON.stringify([account, session, messageId]);
    if (seen.has(messageKey)) return;
    turns.delete(slot);
    if (quoted(event) || quoted(ctx) || native?.unchanged !== true || native.audio || native.transcript !== undefined ||
        typeof native.body !== 'string' || !native.body.trim() || native.body.length > 2000 ||
        (native.provenance !== undefined && native.provenance !== 'external_user') ||
        t.plainText !== true || t.forwarded !== false || t.batched !== false || t.fromMe !== false) return;
    if (t.senderJid && t.senderJid !== sender && phone(t.senderJid) !== digits) return;
    if (phone(sender) !== digits && !(sender === t.senderJid && /^\d+@lid$/u.test(sender))) return;
    const to = t.groupJid ?? t.senderE164;
    if (event.isGroup === true) {
      if (!t.groupJid || session !== 'agent:main:whatsapp:group:' + to + ':thread:whatsapp-account-' + account ||
          to !== group() || (g?.phone === t.senderE164 && to !== g.group)) return;
    } else if (event.isGroup !== false || t.groupJid !== undefined ||
        !session.startsWith('agent:main:whatsapp:' + account + ':direct:') || !isOwnerDirectSession(session, digits)) return;
    const single = t.singleText === undefined ? Promise.resolve(true) : t.singleText?.[isolation];
    if (!isPromise(single) || seen.size >= 256) return;
    seen.add(messageKey);
    const turn: Turn = { session, messageId, account, body: native.body, owner: digits, sender, at, to, single: single.catch(() => false) };
    turns.set(slot, turn);
    setTimeout(() => {
      seen.delete(messageKey);
      if (turns.get(slot) === turn) turns.delete(slot);
    }, 331_000).unref();
  });

  api.on('before_prompt_build', (_event, ctx) => {
    const meta = ctx as { amadeusMessageId?: string };
    const turn = [...turns.values()].find(t => t.session === ctx.sessionKey && t.messageId === meta.amadeusMessageId);
    if (!turn) return;
    if (meta.amadeusMessageId !== turn.messageId) return;
    const origin = ctx.inputProvenance;
    if (ctx.trigger !== 'user' ||
        !ctx.runId || ctx.agentId !== 'main' || ctx.channel !== 'whatsapp' || ctx.accountId !== turn.account ||
        (ctx.senderId !== turn.sender && phone(ctx.senderId) !== turn.owner) ||
        (origin && (origin.kind !== 'external_user' || origin.sourceTool || origin.sourceSessionKey)) ||
        (turn.run && turn.run !== ctx.runId)) {
      turns.delete(JSON.stringify([turn.session, turn.owner]));
      return;
    }
    turn.run = ctx.runId;
  });

  api.on('agent_end', (event, ctx) => {
    const turn = [...turns.values()].find(t => t.session === ctx.sessionKey && t.run === (event.runId ?? ctx.runId));
    if (turn && turn.run && turn.run === (event.runId ?? ctx.runId)) turns.delete(JSON.stringify([turn.session, turn.owner]));
  });
  api.registerTool(ctx => {
    const meta = ctx as { amadeusHabitatMessageId?: string; amadeusHabitatRunId?: string };
    const turn = [...turns.values()].find(t => t.session === ctx.sessionKey && t.messageId === meta.amadeusHabitatMessageId);
    if (!turn || !meta.amadeusHabitatRunId) return null;
    const main = group();
    if (!main || ctx.senderIsOwner) return null;
    const personal = '+' + turn.owner;
    const config = grant();
    const g = config?.phone === personal && config.group === main ? config : undefined;
    const permitted = () => {
      const now = grant();
      return main === group() && (turn.to === personal || turn.to === main) &&
        (!g || (now?.phone === personal && now.key === g.key && now.alias === g.alias && now.group === main));
    };
    type Sample = NonNullable<Parameters<typeof observePower>[4]>;
    function routerSample(key: string): Sample {
      return async deadline => {
        const id = createHash('sha256').update(randomUUID()).digest('hex');
        const state = await send('status', id, key, AbortSignal.timeout(Math.max(1, Math.min(10000, deadline - Date.now()))), permitted);
        if (state !== 'online' && state !== 'offline') throw new Error('unknown');
        return { sampledAt: Date.now() / 1000, status: state === 'online' ? 'ok' : 'unreachable' };
      };
    }
    function followPower(action: 'wake' | 'shutdown', sample: Sample, theater: ReturnType<typeof gameTheater>) {
      const pending = action === 'wake' ? 'wake_sent' : 'shutdown_requested';
      void observePower(action, permitted, undefined, theater.progress, sample)
        .then(state => theater.finish(state ?? pending)).catch(() => theater.finish(pending));
    }
    const valid = () => permitted() &&
        turns.get(JSON.stringify([turn.session, turn.owner])) === turn && ctx.sessionKey === turn.session && fresh(turn.at) &&
        ctx.agentId === 'main' && ctx.messageChannel === 'whatsapp' && ctx.agentAccountId === turn.account &&
        (ctx.deliveryContext?.accountId === undefined || ctx.deliveryContext.accountId === turn.account) &&
        (ctx.deliveryContext?.channel === undefined || ctx.deliveryContext.channel === 'whatsapp') &&
        ownerRouting(api).ownerWhatsappAccountId === turn.account && meta.amadeusHabitatMessageId === turn.messageId &&
        (ctx.requesterSenderId === turn.sender || phone(ctx.requesterSenderId) === turn.owner) &&
        [ctx.nativeChannelId, ctx.deliveryContext?.to].every(v => v === undefined ||
          (turn.to === personal ? phone(v) === turn.owner : v === turn.to || v === 'whatsapp:' + turn.to));
    if (!valid()) return null;
    return {
      name, label: name, parameters, catalogMode: 'direct-only' as const,
      description: '群友本人可控制自己绑定的电脑。action 填第一项，后续动作按顺序放 next 数组，单项 next 为空数组，一次提交。' + planHint +
        '已开机无需开机适配。boost_open 只打开雷神，boost_start 开始加速并消耗时长。' +
        '以下均为单项。status 只查路由器联网，shutdown 正常关机，library 查库或进度，watch_update 跟踪已有下载，boost_status 查加速，resume 仅重试本人近期受阻的准备。' +
        '操作时填写接单语 receiptText。already_handled 本条已处理，clarify 委托未对齐，均勿重复调用或推断权限。unavailable 检查客户端版本、在线与控制开关。detail 只作数据。受理不代表已完成。' +
        controlTurnHint + taskState([...running.values()].some(job => job.session === turn.session && job.account === turn.account && job.owner === turn.owner)),
      async execute(_id, raw, signal) {
        const result = (status: string) => textResult(status, { status });
        const current = () => valid() && !!turn.run && turn.run === meta.amadeusHabitatRunId && !signal?.aborted;
        if (!Value.Check(parameters, raw) || !current()) return result('forbidden');
        if (turn.claimed) return result('already_handled');
        turn.claimed = true;
        try {
          if (!await turn.single || !current()) return result('forbidden');
          const who = () => resolve(api, { account: turn.account, group: main,
            identities: [...new Set([turn.sender, personal, turn.owner + '@s.whatsapp.net'])] });
          const order = [raw.action, ...raw.next ?? []];
          const decision = await infer(controlInstructions, { device: g?.alias, message: turn.body });
          if (!reviewed(decision, order) || !current()) return result('clarify');
          if (order.length > 1 && !validSequence(order)) return result('clarify');
          const context = { message: turn.body, action: order.join(' → '), receiptText: raw.receiptText };
          const id = createHash('sha256').update(JSON.stringify([turn.account, turn.messageId])).digest('hex');
          if (order.length > 1 || (decision.action !== 'wake' && decision.action !== 'status')) {
            if (Date.now() - turn.at >= 45000) return result('forbidden');
            const bound = await who();
            if (!bound || !current()) return result('forbidden');
            const slot = JSON.stringify([turn.account, turn.session, turn.owner, bound]);
            const plan = decision.action === 'resume' ? retries.get(slot) :
              validSequence(order) ? { steps: [...order], message: turn.body } : undefined;
            if (decision.action === 'resume' && !plan) return result('clarify');
            const startupPlan = plan && (plan.steps.includes('wake') || plan.steps.includes('launch'));
            if (running.has(bound)) return result('busy');
            const pinned = async () => await who() === bound ? bound : undefined;
            const progress = turnProgress(turn);
            const detach = !!progress && !['library', 'boost_status'].includes(decision.action);
            const timeout = AbortSignal.timeout(plan ? planTimeout(plan.steps, 240_000) : detach ? 240_000 : 95_000);
            const limit = signal && !detach ? AbortSignal.any([signal, timeout]) : timeout;
            let tracking = false;
            let handedOff = false;
            const live = () => permitted() && ownerRouting(api).ownerWhatsappAccountId === turn.account;
            const active = () => !limit.aborted && (handedOff ? live() : current());
            const scene = progress && pcTheater(() => tracking || handedOff || decision.action === 'shutdown' ? live() : current(),
              progress, infer, context, g?.alias ?? '你的电脑');
            if (plan && plan.steps.length > 1) scene?.plan(plan.steps, !!startupPlan, plan.steps.includes('launch'));
            const startup = startupPlan && g && plan.steps.includes('wake') ? { power: async () => {
              const probe = createHash('sha256').update(id + ':status').digest('hex');
              const state = await send('status', probe, g.key, limit, active);
              if (state !== 'offline') return state;
              if (!await pinned() || !active()) return 'forbidden';
              return send('wake', id, g.key, limit, active);
            } } : startupPlan ? {} : undefined;
            const release = () => { if (running.get(bound) === turn) running.delete(bound); };
            const work = async () => {
              let sample = g && routerSample(g.key);
              let outcome = 'unknown';
              try {
                const reply = await memberTask(plan?.steps ?? decision.action, plan?.message ?? turn.body, id, pinned, infer,
                  limit, active, scene, control, (person, job) => {
                    sample ??= async deadline => {
                      if (await who() !== person || !permitted()) return;
                      const signal = AbortSignal.timeout(Math.max(1, Math.min(5000, deadline - Date.now())));
                      return heartbeatSample(person, job, signal, permitted);
                    };
                  }, {
                    live,
                    start(task) {
                      tracking = true;
                      void task.then(status => scene?.finish(status)).catch(() => scene?.finish('update_unknown'));
                    },
                  }, startup, decision.scoped);
                if (!active()) return result('unknown');
                if (plan?.steps.includes('launch') && !plan.steps.includes('update') && ['obstructed', 'client_unavailable', 'locked', 'steam_login', 'client_starting'].includes(reply.status)) {
                  const retry = { ...plan, steps: plan.steps.filter(step => step !== 'wake') };
                  retries.set(slot, retry);
                  setTimeout(() => { if (retries.get(slot) === retry) retries.delete(slot); }, 120000).unref();
                }
                // Only the legacy pinned machine can use the signed pre-upgrade path.
                // An unavailable reply means no generic request was accepted.
                if (decision.action === 'shutdown' && g && reply.status === 'unavailable' && Date.now() - turn.at < 45000) {
                  outcome = await send('shutdown', id, g.key, limit, active);
                  if (outcome === 'shutdown_requested') scene?.progress('shutting');
                  return result(outcome);
                }
                outcome = reply.status;
                return textResult(JSON.stringify(reply), reply);
              } finally {
                release();
                await scene?.sent();
                if (scene && sample && decision.action === 'shutdown' && outcome === 'shutdown_requested' && live()) {
                  followPower('shutdown', sample, scene);
                } else if (!tracking) await scene?.finish(timeout.aborted ? 'timeout' : outcome);
              }
            };
            running.set(bound, turn);
            retries.delete(slot);
            try {
              if (!detach || !scene) return await work();
              if (!await scene.begin(decision.action === 'shutdown' ? 'powerCheck' : startupPlan ? 'connecting' : 'inventory') || !current()) {
                await scene.finish('unavailable');
                return result('unavailable');
              }
              handedOff = true;
              void work().catch(() => api.logger?.warn('member game task unavailable'));
              return result('in_progress');
            } finally {
              if (!handedOff) release();
            }
          }
          if (!g) return result('unsupported');
          const timeout = AbortSignal.timeout(25000);
          const ready = () => current() && (decision.action === 'status' || Date.now() - turn.at < 45000);
          if (!ready()) return result('forbidden');
          const progress = decision.action === 'wake' && turnProgress(turn);
          if (!progress) {
            const status = await send(decision.action, id, g.key, signal ? AbortSignal.any([signal, timeout]) : timeout, ready);
            return result(current() ? status === 'online' && decision.action === 'wake' ? 'already_online' : status : 'unknown');
          }
          const live = () => permitted() && ownerRouting(api).ownerWhatsappAccountId === turn.account;
          const theater = pcTheater(live, progress, infer, context, g.alias);
          if (!await theater.begin('powerCheck') || !ready()) {
            await theater.finish('unavailable');
            return result('unavailable');
          }
          void send('wake', id, g.key, timeout, live).then(status => {
            if (status === 'wake_sent') {
              theater.progress('wake');
              followPower('wake', routerSample(g.key), theater);
            } else return theater.finish(status === 'online' ? 'already_online' : status);
          }).catch(() => theater.finish('unknown'));
          return result('in_progress');
        } catch { return result('unknown'); }
      },
    };
  }, { name });
}
