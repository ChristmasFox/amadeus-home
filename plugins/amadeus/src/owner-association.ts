import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { isPromise } from 'node:util/types';
import type { OpenClawPluginApi } from 'openclaw/plugin-sdk/core';
import { associationContext, declinesMemory, factText, indexFacts, type FactIndex } from './association-facts.js';
import { turns, type Turn } from './association-turns.js';
import { checkedEntries, interpret, referenceFor } from './association-updates.js';
import { ownerRouting } from './config.js';
import { configuredSessionWorkspaces, isOwnerDirectSession, onceLogger, ownerLookups, type OwnerDependencies } from './dm-digest.js';
import { shanghaiDay } from './memory-calendar.js';
import { privateFactReader, rememberFact, sanitizeEntry, type PrivateFact, type ProvenanceMarker } from './memory-store.js';
import { loadProvenanceMarker, readPrivateProvenance } from './remember.js';

const lifetime = 5 * 60_000;
const candidateHint = '本轮成功且未用工具时会尝试自动记录。无需重复调用，不得声称已保存。明确的记忆请求仍用工具。';
const id = (value: unknown): value is string => typeof value === 'string' && /^[a-zA-Z0-9][\w.-]{0,127}$/u.test(value);
const phone = (value: unknown) => typeof value === 'string'
  ? /^(?:whatsapp:)?\+?([1-9]\d{6,14})(?:@s\.whatsapp\.net)?$/u.exec(value)?.[1] : undefined;

const isolation = Symbol.for('amadeus.whatsapp.single-text');
type Native = {
  body?: unknown;
  unchanged?: boolean;
  audio?: boolean;
  transcript?: unknown;
  provenance?: string;
  transport?: {
    forwarded?: boolean;
    fromMe?: boolean;
    batched?: boolean;
    plainText?: boolean;
    senderE164?: string;
    singleText?: { [isolation]?: Promise<boolean> };
  };
};
type Agent = {
  agentId?: string;
  channel?: string;
  messageProvider?: string;
  accountId?: string;
  senderId?: string;
  workspaceDir?: string;
  sessionKey?: string;
  sessionId?: string;
  runId?: string;
  trigger?: string;
  inputProvenance?: { kind: string; sourceTool?: string; sourceSessionKey?: string };
  amadeusMessageId?: string;
  amadeusSenderIsOwner?: boolean;
};
function close(turn: Turn) {
  turn.state = { kind: 'closed' };
}

function reply(value: { replyToId?: string; replyToIdFull?: string; replyToBody?: string; replyToSender?: string; replyToIsQuote?: boolean }) {
  return value.replyToId !== undefined || value.replyToIdFull !== undefined || value.replyToBody !== undefined ||
    value.replyToSender !== undefined || (value.replyToIsQuote !== undefined && value.replyToIsQuote !== false);
}

function suitable(body: unknown): body is string {
  return typeof body === 'string' && body.length <= 300 &&
    !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}<>「」“”"\[\]]|转发|引用|转述|隐私|保密|验证码|身份证|密钥|token|secret/iu.test(body) &&
    !declinesMemory(body) &&
    'text' in sanitizeEntry(body, 'public');
}

function unrelated(body: string) {
  const text = body.trim().replace(/[。！!？?.~～]+$/u, '');
  if (/^(?:好[的呀啊吧]?|嗯+|收到|行|明白了?|知道了|谢谢你?|多谢|不客气|早安?|晚安|你好|嗨|再见|哈哈+|ok(?:ay)?|thanks?|hello|hi)$/iu.test(text)) return true;
  return /^(?:请)?(?:帮我|给我)?(?:写|生成|实现)一?[个段份](?!.*(?:记忆|偏好|习惯|我|之前|上次|常用))[^，。！？]{0,50}(?:函数|程序|代码|脚本|算法|正则表达式)$/u.test(text);
}

interface Dependencies extends OwnerDependencies {
  now?: () => number;
  markProvenance?: () => Promise<ProvenanceMarker | undefined>;
  readProvenance?: typeof readPrivateProvenance;
}

export function registerOwnerAssociation(api: OpenClawPluginApi, dependencies: Dependencies = {}): void {
  const mode = api.pluginConfig?.ownerMemoryMode;
  if (mode !== 'auto' && mode !== 'recall') return;
  const [workspaceDir] = configuredSessionWorkspaces(api, undefined, { agentId: 'main' });
  if (!workspaceDir) return;
  const { ownerWhatsappAccountId: accountId, ownerTargetFile } = ownerRouting(api);
  const owner = ownerLookups(api, dependencies);
  const readSource = dependencies.readProvenance ?? readPrivateProvenance;
  const readPrivate = privateFactReader(workspaceDir);
  let cached: { rows: PrivateFact[]; day: string; index: FactIndex } | undefined;
  const read = async (at: number) => {
    const snapshot = readPrivate(await readSource(workspaceDir) ?? null);
    if (!snapshot) { cached = undefined; return; }
    const day = shanghaiDay(at);
    const { rows, revisedAtMs } = snapshot;
    if (cached?.rows !== rows || cached.day !== day) cached = { rows, day, index: indexFacts(rows, day) };
    return { rows, revisedAtMs, index: cached.index };
  };
  const logOnce = onceLogger(api);
  const now = dependencies.now ?? (() => Date.now());
  const fresh = (at: number) => Number.isSafeInteger(at) && at <= now() + 999 && now() - at < lifetime;
  const local = () => [...turns].filter(t => t.workspaceDir === workspaceDir && t.accountId === accountId);
  const current = (turn: Turn, ctx: Agent) => {
    const origin = ctx.inputProvenance;
    if (!turns.has(turn) || !fresh(turn.sentAt) || mode !== turn.mode || mode !== api.pluginConfig?.ownerMemoryMode ||
        ctx.sessionKey !== turn.sessionKey || ctx.trigger !== 'user' || ctx.channel !== 'whatsapp' ||
        (ctx.messageProvider !== undefined && ctx.messageProvider !== 'whatsapp') || ctx.agentId !== 'main' ||
        ctx.accountId !== accountId || !ctx.workspaceDir || resolve(ctx.workspaceDir) !== resolve(workspaceDir) ||
        (ctx.amadeusMessageId !== undefined && ctx.amadeusMessageId !== turn.messageId) ||
        (ctx.amadeusSenderIsOwner !== undefined && ctx.amadeusSenderIsOwner !== true) ||
        (origin !== undefined && (origin?.kind !== 'external_user' || origin.sourceTool !== undefined || origin.sourceSessionKey !== undefined))) return false;
    const config = ownerRouting(api);
    const digits = owner.getSync();
    return config.ownerWhatsappAccountId === accountId && config.ownerTargetFile === turn.ownerTargetFile &&
      isOwnerDirectSession(turn.sessionKey, digits) && phone(ctx.senderId) === digits &&
      configuredSessionWorkspaces(api, turn.sessionKey)[0] === workspaceDir && realpathSync(workspaceDir) === turn.root;
  };

  api.on('before_dispatch', (event, ctx) => {
    const { sessionKey, messageId } = ctx;
    if (typeof sessionKey !== 'string' || !sessionKey.startsWith(`agent:main:whatsapp:${accountId}:direct:`)) return;
    let prior: Turn | undefined;
    let replay: Turn | undefined;
    for (const turn of local()) {
      if (!fresh(turn.sentAt)) turns.delete(turn);
      else if (turn.sessionKey === sessionKey) {
        if (turn.messageId === messageId) replay = turn;
        if (turn.latest && (turn.state.kind === 'saving' || turn.state.kind === 'closed' && turn.state.reference)) prior = turn;
        turn.latest = false;
      }
    }
    if (replay) return close(replay);
    if (!id(messageId)) return;
    const native = (event as { amadeusHabitatNative?: Native }).amadeusHabitatNative;
    const transport = native?.transport;
    const sentAt = event.timestamp;
    if (!transport || transport.plainText !== true || transport.fromMe !== false || transport.forwarded !== false ||
        transport.batched !== false || native?.unchanged !== true || (native.audio !== undefined && native.audio !== false) ||
        native.transcript !== undefined || (native.provenance !== undefined && native.provenance !== 'external_user') ||
        event.messageId !== messageId || event.sessionKey !== sessionKey || ctx.accountId !== accountId ||
        event.channel !== 'whatsapp' || ctx.channelId !== 'whatsapp' || event.isGroup !== false || reply(event) || reply(ctx) ||
        !sentAt || !fresh(sentAt) || !suitable(native.body) || unrelated(native.body) || turns.size >= 256) return;
    const digits = owner.getSync();
    if (!digits || !isOwnerDirectSession(sessionKey, digits) || phone(event.senderId) !== digits || phone(ctx.senderId) !== digits ||
        transport.senderE164 !== '+' + digits || configuredSessionWorkspaces(api, sessionKey)[0] !== workspaceDir) return;
    let root: string;
    try { root = realpathSync(workspaceDir); } catch { return; }
    if (prior && (prior.sentAt > sentAt || prior.root !== root || prior.mode !== mode ||
        prior.ownerTargetFile !== ownerTargetFile || !/[他她]|[这那][个场]会/u.test(native.body))) prior = undefined;
    const turn: Turn = { workspaceDir, root, mode, accountId, ownerTargetFile, sessionKey, messageId, sentAt, latest: true,
      state: { kind: 'staged', body: native.body, excluded: new Set(), prior } };
    if (transport.singleText !== undefined) {
      const decision = transport.singleText?.[isolation];
      turn.singleText = isPromise(decision) ? decision.catch(() => false) : Promise.resolve(false);
    }
    turns.add(turn);
    setTimeout(() => turns.delete(turn), lifetime + 1000).unref();
  });

  api.on('before_prompt_build', async (_event, context) => {
    const ctx: Agent = context;
    const { runId, sessionId, amadeusMessageId: messageId } = ctx;
    const active = local();
    const turn = active.find(t => t.messageId === messageId && t.sessionKey === ctx.sessionKey);
    const previous = runId && active.find(t => t.runId === runId);
    if (!turn && ctx.trigger === 'user') {
      for (const t of active) if (t.sessionKey === ctx.sessionKey) t.latest = false;
    }
    if (previous && previous !== turn) {
      close(previous);
      if (turn) close(turn);
      return;
    }
    if (!turn || turn.state.kind === 'closed' || turn.state.kind === 'saving') return;
    try {
      if (!id(runId) || !id(sessionId) || ctx.amadeusSenderIsOwner !== true || !current(turn, ctx) ||
          (turn.state.kind === 'bound' && (runId !== turn.runId || sessionId !== turn.state.sessionId))) return close(turn);
      const { body } = turn.state;
      if (turn.state.kind === 'staged') {
        if (turn.state.excluded.has(runId)) return close(turn);
        turn.runId = runId;
        turn.state = { kind: 'bound', body, sessionId, prior: turn.state.prior };
      }
      const bound = turn.state;
      const prior = bound.prior;
      const prepare = (snapshot: NonNullable<Awaited<ReturnType<typeof read>>>) => {
        const { index, revisedAtMs } = snapshot;
        const hash = prior && fresh(prior.sentAt) && prior.sentAt >= revisedAtMs &&
          prior.state.kind === 'closed' && prior.state.sessionId === sessionId ? prior.state.reference : undefined;
        const { hint, plan, query } = interpret(body, turn.sentAt, index, hash);
        const candidate = mode === 'auto' && turn.sentAt > revisedAtMs ? plan : undefined;
        const cue = hint ?? (candidate ? undefined : associationContext(query ?? body, turn.sentAt, index));
        return { cue, candidate, hash };
      };
      const initial = await read(turn.sentAt);
      let prepared = initial && prepare(initial);
      const pending = active.flatMap(t => {
        if (t.sessionKey !== turn.sessionKey || t.state.kind !== 'saving') return [];
        if (!initial || prior === t) return [t.state.task];
        const { plan } = t.state;
        const day = shanghaiDay(t.sentAt);
        const kept = initial.rows.filter(r => !plan.supersedes.some(old => r.automatic && r.day === old.day && r.text === old.text));
        const rows = kept.concat(plan.facts.map(f => ({ day, text: factText(f), automatic: true })));
        const preview = prepare({ ...initial, rows, index: indexFacts(rows, shanghaiDay(turn.sentAt)) });
        return JSON.stringify(preview) !== JSON.stringify(prepared) ? [t.state.task] : [];
      });
      if (pending.length) {
        let timer: NodeJS.Timeout;
        const timeout = new Promise<void>(resolve => { timer = setTimeout(resolve, 200); });
        const completed = await Promise.race([Promise.all(pending), timeout]);
        clearTimeout(timer!);
        if (!completed) return close(turn);
        const committed = await read(turn.sentAt);
        prepared = committed && prepare(committed);
      }
      if (prepared?.candidate && turn.singleText) {
        let timer: NodeJS.Timeout;
        const timeout = new Promise<boolean>(resolve => { timer = setTimeout(resolve, 600, false); });
        try {
          if (await Promise.race([turn.singleText, timeout]) !== true) return close(turn);
        } finally { clearTimeout(timer!); }
      }
      if (!prepared || turn.state !== bound || !current(turn, ctx)) return close(turn);
      const { cue, candidate, hash } = prepared;
      if (candidate) bound.ready = { plan: candidate, hash };
      else delete bound.ready;
      const prependContext = [cue, candidate && candidateHint].filter(Boolean).join('\n');
      if (prependContext) return { prependContext };
    } catch { close(turn); }
  });

  const exclude = (event: { runId?: string }, ctx: { runId?: string; sessionKey?: string }) => {
    const ids = [event.runId, ctx.runId].filter(id);
    for (const turn of local()) {
      if (turn.runId && ids.includes(turn.runId)) close(turn);
      else if (turn.sessionKey === ctx.sessionKey) {
        if (!ids.length) close(turn);
        else if (turn.state.kind === 'staged') {
          for (const runId of ids) turn.state.excluded.add(runId);
          if (turn.state.excluded.size > 32) close(turn);
        }
      }
    }
  };
  api.on('before_tool_call', exclude, { priority: 200 });
  api.on('after_tool_call', exclude);
  api.on('before_reset', (_event, ctx) => {
    for (const turn of local()) if (ctx.sessionKey === turn.sessionKey) close(turn);
  });
  api.on('agent_end', (event, ctx) => {
    if (!id(ctx.runId) || event.runId !== ctx.runId || event.success !== true || event.error !== undefined) return exclude(event, ctx);
    const turn = local().find(t => t.runId && t.runId === ctx.runId);
    if (!turn) return exclude(event, ctx);
    if (turn.state.kind === 'closed' || turn.state.kind === 'staged') return;
    const { sessionId } = turn.state;
    const completion = event as { amadeusAttemptAccepted?: boolean; amadeusMessageId?: string };
    if (mode !== 'auto' || ctx.sessionId !== sessionId ||
        completion.amadeusAttemptAccepted !== true || completion.amadeusMessageId !== turn.messageId) return close(turn);
    try {
      if (!current(turn, ctx)) return close(turn);
    } catch { return close(turn); }
    if (turn.state.kind === 'saving') return turn.state.task;
    const { body, prior, ready } = turn.state;
    if (!ready) return close(turn);
    const { plan, hash } = ready;
    const stillCurrent = () => turn.state.kind === 'saving' && ctx.runId === turn.runId && ctx.sessionId === sessionId &&
      (!hash || prior?.state.kind === 'closed' && prior.state.reference === hash && fresh(prior.sentAt)) && current(turn, ctx);
    const save = async () => {
      const markProvenance = await (dependencies.markProvenance ?? loadProvenanceMarker)();
      if (!stillCurrent()) return;
      if (!markProvenance) return logOnce('amadeus owner memory skipped reason=provenance_unavailable');
      const result = await rememberFact({
        workspaceDir, sessionKey: turn.sessionKey, sessionId, now: new Date(now()), markProvenance,
        scope: 'private', action: 'observe', observedAtMs: turn.sentAt, stillCurrent,
        entries: previous => checkedEntries(body, turn.sentAt, previous, hash, plan),
      });
      if (!result.ok) return logOnce('amadeus owner memory skipped reason=' + result.reason);
      const reference = referenceFor(plan);
      if (reference && stillCurrent()) turn.state = { kind: 'closed', sessionId, reference };
    };
    const task = Promise.resolve().then(save)
      .catch(() => logOnce('amadeus owner memory skipped reason=storage_failure'))
      .finally(() => { if (turn.state.kind === 'saving') close(turn); });
    turn.state = { kind: 'saving', sessionId, plan, task };
    return task;
  });
}
