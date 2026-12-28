import { createHash } from 'node:crypto';
import type { OpenClawPluginApi, OpenClawPluginToolContext } from 'openclaw/plugin-sdk/core';
import { BARE_RECORD_TTL_MS, droppedReplyFacts as legacyMissing, forceTeamScope as sharedForceTeamScope, SAFE_REPLY } from '@rine-kit/pubg-reply';
import { assessPubgEvidence, currentTurn, messageText, semanticReview, type Review, type Request, type Claim } from './semantic-review.js';
import { commentaryAddressRule, groupNames, type ReadGroupRoster } from './group-addressing.js';
import { completeTeamReport, teamParagraph, teamReplyGuide } from './team-commentary.js';
import { discardObtainedReply, isDegenerateReply, isFinalReply, obtainedReply } from './empty-reply-guard.js';
import { isWhatsAppGroup, remember, turnKeys } from './turn-keys.js';
import { dropConflictingRecentMatches, enforceRecentMatches } from './recent-matches.js';

export { assessPubgEvidence };

// The shared validator requires cumulative damage and team totals. A mobile
// receipt instead binds every displayed line to the canonical tool output.
export function droppedReplyFacts(messages:unknown, text:string) {
  const last=currentTurn(messages).entries.filter(m=>m.role==='toolResult').at(-1);
  if (last?.toolName==='pubg_query_stats') {
    try {
      const result=JSON.parse(messageText(last.content));
      if (result.cardVersion===2 && completeTeamReport(result)) {
        return result.displayText.split('\n').filter((line:string)=>line && !text.includes(line)) as string[];
      }
    } catch { /* Preserve the existing malformed-receipt handling. */ }
  }
  return legacyMissing(messages,text);
}

function withDecision<T, R>(decision: T | Promise<T>, apply: (value: T) => R | Promise<R>): R | Promise<R> {
  return decision instanceof Promise ? decision.then(apply) : apply(decision);
}

export function forceTeamScope(params: Record<string, unknown>): Record<string, unknown> | undefined {
  const forced = sharedForceTeamScope(params);
  if (!Array.isArray(params.personAliases) || !params.personAliases.length) return forced;
  return { ...(forced ?? params), personAliases: [] };
}

type Native = {
  body?: string; unchanged?: boolean; audio?: boolean; transcript?: unknown; provenance?: string;
  transport?: { groupJid?: string; senderJid?: string; senderE164?: string; plainText?: boolean; forwarded?: boolean; fromMe?: boolean; batched?: boolean; selfMention?: boolean };
};
type SelfTarget = { accountId: string; conversationId: string; platformUserId: string };
type Policy = {
  team: boolean; count: number | null; at: number; reportHash?: string; named?: boolean;
  damageHash?: string;
  damagePeriod?: 'today' | 'yesterday' | 'day_before_yesterday';
  senderId?: string; selfTarget?: SelfTarget; teamTarget?: SelfTarget; boundMessageId?: string; statsCallId?: string;
};
const BINDING_REPLY = '你的 WhatsApp 身份还未绑定，暂时查不到个人战绩。请联系机器人主人确认身份并完成绑定。';
type DeliveryBoundary = {
  pubgGroupNames?: ReadGroupRoster;
  projectTextDraft?(raw: string, runId?: string): string | undefined;
  setReplyLinkBlocked?(runId: string, blocked: boolean): void;
};

function deliveryBoundary() {
  return (globalThis as Record<string, unknown>).__amadeusDeliveryBoundaryV2_20260930 as DeliveryBoundary | undefined;
}

function teamContext(policy: Policy, context: {
  senderId?: string; accountId?: string; amadeusMessageId?: string; channel?: string; messageProvider?: string; trigger?: string; inputProvenance?: { kind: string };
}): boolean {
  return !!policy.teamTarget && context.senderId === policy.senderId && context.trigger === 'user' &&
    (context.channel ?? context.messageProvider) === 'whatsapp' &&
    (context.messageProvider === undefined || context.messageProvider === 'whatsapp') &&
    (!policy.boundMessageId || context.amadeusMessageId === undefined || context.amadeusMessageId === policy.boundMessageId) &&
    (context.accountId === undefined || context.accountId === policy.teamTarget.accountId) &&
    (!context.inputProvenance || context.inputProvenance.kind === 'external_user');
}

function reportHash(text: string) {
  return createHash('sha256').update(text.trim()).digest('hex');
}

function nativePolicy(native: Native, senderId: string, sessionKey: string, quoted: boolean, decision: Request): Policy {
  const text = typeof native.body === 'string' ? native.body.trim() : '';
  const transport = native.transport;
  const group = /(?:^|:)whatsapp:(?:([^:]+):)?group:(\d+(?:-\d+)?@g\.us)(?::thread:whatsapp-account-([\w-]+))?$/u.exec(sessionKey);
  const sameSender = transport?.senderJid !== undefined
    ? transport.senderJid === senderId && /^[1-9]\d{5,19}@(lid|s\.whatsapp\.net)$/u.test(senderId)
    : transport?.senderE164 === senderId && /^\+[1-9]\d{6,14}$/u.test(senderId);
  const original = !quoted && native.unchanged === true && native.audio === false && native.transcript === undefined &&
    (native.provenance === undefined || native.provenance === 'external_user') && transport?.plainText === true &&
    group !== null && group[2] === transport.groupJid &&
    sameSender && transport.forwarded === false && transport.fromMe === false && transport.batched === false;
  const body = transport?.selfMention === true ? text.replace(/^@\d+\s+/u, '') : text;
  const count = original ? decision.count ?? null : null;
  const damagePeriod = original ? decision.damagePeriod : undefined;
  const team = original && !body.includes('@') && decision.scope === 'team';
  const named = !original || decision.scope === 'named' || decision.scope === 'self' || body.includes('@');
  const check = decision.scope !== 'none';
  const accountId = original && (!group[1] || !group[3] || group[1] === group[3]) ? group[3] ?? group[1] ?? 'default' : undefined;
  const target = accountId && group ? { accountId, conversationId: group[2], platformUserId: senderId } : undefined;
  const selfTarget = decision.scope === 'self' && !body.includes('@') ? target : undefined;
  return { team, teamTarget: team || damagePeriod ? target : undefined, damagePeriod, damageHash: damagePeriod ? reportHash(text) : undefined, count, named, selfTarget, at: Date.now(), reportHash: check ? reportHash(text) : undefined };
}

function unboundSelf(turn: unknown[], target: SelfTarget): boolean {
  let lookup: string | undefined;
  let confirmed = false;
  for (const item of turn) {
    const message = item as { role?: string; content?: unknown; toolName?: string; toolCallId?: string; isError?: boolean; details?: unknown };
    if (message?.role === 'assistant' && Array.isArray(message.content)) {
      for (const part of message.content) {
        if (part?.type !== 'toolCall') continue;
        if (lookup || part.name !== 'identity_resolve' || part.arguments?.reference !== 'self' ||
            typeof part.id !== 'string' || !part.id.trim()) return false;
        lookup = part.id;
      }
    }
    if (message?.role !== 'toolResult') continue;
    if (confirmed || !lookup || message.toolCallId !== lookup || message.toolName !== 'identity_resolve' || message.isError !== false) return false;
    try {
      const result = JSON.parse(messageText(message.content));
      for (const value of message.details === undefined ? [result] : [result, message.details]) {
        const identity = value?.unboundIdentity;
        if (value?.status !== 'unbound' || value.reliable !== false || value.person || value.channelIdentity || value.resolutionPath !== 'unbound' ||
            value.reason !== 'trusted_channel_identity_is_not_bound' || identity?.channel !== 'whatsapp' ||
            identity.accountId !== target.accountId || identity.conversationId !== target.conversationId ||
            identity.platformUserId !== target.platformUserId) return false;
      }
      confirmed = true;
    } catch { return false; }
  }
  return confirmed;
}

function assessReport(messages: unknown, claim: Claim, policy: Policy | undefined) {
  const { request, entries } = currentTurn(messages);
  const bound = policy?.reportHash === reportHash(request) ? policy : undefined;
  if (bound?.selfTarget && unboundSelf(entries, bound.selfTarget)) return 'unbound_self';
  return assessPubgEvidence(messages, claim, bound?.named ? 'named' : bound?.team ? 'team' : undefined);
}

type GroupTurn = Policy & { sessionKey: string; messageId: string; senderId: string; runId?: string; invalid?: boolean };

// Dispatch, prompt, tool and delivery may each use a different plugin registration.
const groupTurns: GroupTurn[] = [];
const legacy = new Map<string, Policy>();
const shapeRevised = new Set<string>();
type Verdict = { at: number; delivered: boolean };
type BindingNotice = { key: string; accountId: string; conversationId: string };
const pending = new Map<string, Verdict & { runs: string[]; binding?: BindingNotice; unavailable: boolean; draftHash: string }>();
const finalReplies = new Map<string, Verdict & { text?: string; markupHash?: string; short?: Policy }>();

function pendingGuard({ cardKey, runs, guardKeys }: ReturnType<typeof turnKeys>) {
  const since = Date.now() - 120_000;
  const exact = cardKey && pending.get(cardKey);
  if (exact && exact.at >= since) return exact;
  if (!runs.length) return guardKeys.map(key => pending.get(key)).find(guard => guard && guard.at >= since);
  for (const guard of pending.values()) {
    if (guard.at >= since && guard.runs.some(run => runs.includes(run))) return guard;
  }
}

function fresh(policy: Policy): boolean {
  return Date.now() - policy.at <= BARE_RECORD_TTL_MS;
}

function policyFor({ sessionKey, runId }: ReturnType<typeof turnKeys>): Policy | undefined {
  if (!sessionKey) return;
  const policy = runId && isWhatsAppGroup(sessionKey)
    ? groupTurns.find(t => t.sessionKey === sessionKey && t.runId === runId && !t.invalid)
    : legacy.get(sessionKey);
  return policy && fresh(policy) ? policy : undefined;
}

// Tool factories do not receive the run id. Join the host's call id to the bound turn exactly once.
export function takeTeamReportCall(id: string, context: OpenClawPluginToolContext): boolean {
  if (!id?.trim() || !context.sessionKey || (context.messageChannel && context.messageChannel !== 'whatsapp')) return false;
  const matches = groupTurns.filter(t => t.sessionKey === context.sessionKey && t.statsCallId === id && !t.invalid && fresh(t));
  if (matches.length !== 1) return false;
  const [turn] = matches;
  if (!turn.boundMessageId || !turn.teamTarget ||
      (context.requesterSenderId && context.requesterSenderId !== turn.senderId) ||
      (context.agentAccountId && context.agentAccountId !== turn.teamTarget.accountId)) return false;
  delete turn.statsCallId;
  return true;
}

function currentStatsCard(messages: unknown): { text: string; complete: boolean; report?: ReturnType<typeof completeTeamReport> } | undefined {
  if (!Array.isArray(messages)) return undefined;
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index] as { role?: string; toolName?: string; content?: unknown } | undefined;
    if (!message || typeof message !== 'object') continue;
    if (message.role === 'user') return undefined;
    if (message.role !== 'toolResult' || message.toolName !== 'pubg_query_stats') continue;
    const content = messageText(message.content);
    try {
      const result = JSON.parse(content);
      if (!['ok', 'partial', 'no_matches'].includes(result.status) || typeof result.displayText !== 'string' || !result.displayText.trim()) return;
      const complete = result.status === 'ok' && result.presentation?.status === 'ok';
      return { text: result.displayText, complete, report: completeTeamReport(result) };
    } catch { return undefined; }
  }
  return undefined;
}

function singleToolResult(messages: unknown, name: string, requestHash?: string): { content: unknown } | undefined {
  if (!Array.isArray(messages)) return;
  let start = messages.length;
  while (start > 0 && messages[start - 1]?.role !== 'user') start--;
  const turn = messages.slice(start);
  const calls = turn.flatMap((message, index) => message?.role === 'assistant' && Array.isArray(message.content)
    ? message.content.flatMap((part: { type?: string }) => part?.type === 'toolCall' ? [{ part, index }] : []) : []);
  const results = turn.filter(message => message?.role === 'toolResult');
  if (calls.length !== 1 || calls[0].part.name !== name || results.length !== 1 ||
      results[0].toolName !== name || results[0].isError) return;
  if (!requestHash) return results[0];
  const { id, arguments: args } = calls[0].part;
  if (!start || reportHash(messageText(messages[start - 1].content)) !== requestHash ||
      typeof id !== 'string' || !id.trim() || id !== results[0].toolCallId ||
      calls[0].index >= turn.indexOf(results[0])) return;
  if (name === 'pubg_query_stats' && (args?.team !== true || forceTeamScope(args) ||
      (args.operation !== undefined && args.operation !== 'report') || (args.groupBy !== undefined && args.groupBy !== 'player'))) return;
  return results[0];
}

// Unlike the short stats draft, a damage reply already contains the whole card. Only touch prose outside it.
function addressDamageCommentary(
  review: Review,
  messages: unknown, raw: string, projected: string, policy: Policy, readRoster: ReadGroupRoster,
): string | undefined | Promise<string | undefined> {
  if (!policy.damageHash || !policy.teamTarget) return;
  const result = singleToolResult(messages, 'pubg_query_team_damage', policy.damageHash);
  if (!result) return;
  try {
    const { status, displayText, presentation, error } = JSON.parse(messageText(result.content));
    if (status !== 'ok' || error || presentation?.type !== 'pubg_team_damage' || presentation.status !== 'ok' ||
        !Array.isArray(presentation.directions) || typeof displayText !== 'string' || !displayText.trim() ||
        !projected.includes(displayText) || projected.trim() === displayText.trim()) return;
    const wire = JSON.parse(raw);
    const part = wire?.parts?.[0];
    if (wire?.version !== 2 || wire.silent || wire.parts?.length !== 1 || part?.kind !== 'text' || typeof part.text !== 'string') return;
    const parts = part.text.split(displayText);
    if (parts.length !== 2 || /https?:|@/iu.test(parts.join(' '))) return;
    const handles = presentation.directions.flatMap((row: { actor: string; victim: string }) => [row.actor, row.victim]);
    const names = groupNames(readRoster, policy.teamTarget.conversationId, handles);
    if (!names) return;
    return withDecision(review.commentary({draft:parts.join(' '), players:handles.map((h:string) => [h, []]), damage:true}), approved => {
      const addressed = parts.map((text: string) => names.forChat(text, approved === true)).join(displayText);
      if (addressed === part.text) return;
      part.text = addressed;
      return JSON.stringify(wire);
    });
  } catch { return; }
}

export function registerPubgEvidenceGuard(api: OpenClawPluginApi, review: Review = semanticReview): void {
  api.on('before_dispatch', (event, context) => {
    const sessionKey = context.sessionKey ?? event.sessionKey;
    if (!sessionKey) return;
    const body = event.body ?? event.content;
    const messageId = context.messageId ?? event.messageId;
    const senderId = context.senderId ?? event.senderId;
    const native = isWhatsAppGroup(sessionKey) && (event as { amadeusHabitatNative?: Native }).amadeusHabitatNative;
    legacy.delete(sessionKey);
    if (native && (!messageId?.trim() || !senderId?.trim())) return;
    const quoted = [event, context].some(source => source.replyToIsQuote || source.replyToId !== undefined ||
      source.replyToIdFull !== undefined || source.replyToBody !== undefined || source.replyToSender !== undefined);
    const source = native && typeof native.body === 'string' ? native.body : body;
    if (!source || typeof source !== 'string') return;
    return withDecision(review.request(source, sessionKey, messageId), decision => {
      const policy: Policy = native && senderId ? nativePolicy(native, senderId, sessionKey, quoted, decision) :
        { team: decision.scope === 'team' && !decision.count, count: decision.count ?? null, at: Date.now() };
      const accountRecipient = event.isGroup === true && event.channel === 'whatsapp' && context.channelId === 'whatsapp' &&
        context.accountId !== undefined && /^\+[1-9]\d{6,14}$/u.test(context.conversationId ?? '');
      if (policy.teamTarget && ((event.channel !== undefined && event.channel !== 'whatsapp') ||
          (context.channelId !== undefined && context.channelId !== 'whatsapp') ||
          (context.accountId !== undefined && context.accountId !== policy.teamTarget.accountId) ||
          (context.conversationId !== undefined && !accountRecipient && context.conversationId !== policy.teamTarget.conversationId))) {
        policy.teamTarget = undefined;
      }
      if (!isWhatsAppGroup(sessionKey) || messageId === undefined) {
        if (policy.team || policy.count !== null) remember(legacy, sessionKey, policy);
        return;
      }
      if (!messageId?.trim() || !senderId?.trim() || (!policy.team && policy.count === null && !policy.reportHash && !policy.damagePeriod)) return;
      if ((event.sessionKey && event.sessionKey !== sessionKey) || (event.messageId && event.messageId !== messageId) ||
          (event.senderId && event.senderId !== senderId)) return;
      while (groupTurns.length && !fresh(groupTurns[0]!)) groupTurns.shift();
      if (groupTurns.some(t => t.sessionKey === sessionKey && t.messageId === messageId && t.senderId === senderId)) return;
      if (groupTurns.length >= 200) groupTurns.shift();
      groupTurns.push({ sessionKey, messageId, senderId, ...policy });
    });
  });
  api.on('before_prompt_build', (_event, context) => {
    const { sessionKey, runId, senderId } = context;
    const messageId = (context as { amadeusMessageId?: string }).amadeusMessageId;
    if (!sessionKey || !runId?.trim() || !senderId || !messageId || (context.trigger && context.trigger !== 'user')) return;
    const turn = groupTurns.find(t => t.sessionKey === sessionKey && t.messageId === messageId && t.senderId === senderId);
    const bound = groupTurns.find(t => t.sessionKey === sessionKey && t.runId === runId && fresh(t));
    if (bound && bound !== turn) {
      bound.invalid = true;
      return;
    }
    if (!turn || turn.invalid || !fresh(turn) || (turn.runId && turn.runId !== runId)) return;
    turn.runId = runId;
    if (!teamContext(turn, context)) return;
    if (!turn.damagePeriod && typeof deliveryBoundary()?.projectTextDraft !== 'function') return;
    turn.boundMessageId = messageId;
    if (turn.damagePeriod) {
      return { appendSystemContext: `本轮用 pubg_query_team_damage 查全部队员、全部方向和类型。selector 用 relative_period 的 ${turn.damagePeriod}，不指定人或动作。若筛选字段必填，actorPlayer、victimPlayer、source、meleeKind 都填 ALL。调用一次后按返回的 replyGuide 回答，缺失数据不算零。仅有完整非空误伤明细时在卡片前写一段锐评吐槽。${commentaryAddressRule}` };
    }
    return { appendSystemContext: `仅本轮全队查询，operation 为 review 或 analysis 时按证据自由回答。若只调用一次普通战绩 pubg_query_stats（team=true，operation=report，groupBy=player）且取得完整非空的 ok 战报，别复述 displayText。${teamReplyGuide}其他情况按 replyGuide 回答。` };
  });
  api.on('before_tool_call', (event, context) => {
    if (event.toolName === 'pubg_query_team_damage') {
      const turn = policyFor(turnKeys(event, context));
      const requester = context.requester;
      if (!turn?.damagePeriod || !turn.boundMessageId ||
          (context.channelId && context.channelId !== turn.teamTarget?.conversationId) ||
          (requester?.channel && requester.channel !== 'whatsapp') ||
          (requester?.senderId && requester.senderId !== turn.senderId) ||
          (requester?.accountId && requester.accountId !== turn.teamTarget?.accountId)) return;
      return { params: {
        ...event.params,
        selector: { type: 'relative_period', value: turn.damagePeriod }, refresh: true,
        actorPlayer: undefined, victimPlayer: undefined, source: undefined, meleeKind: undefined,
      } };
    }
    if (event.toolName !== 'pubg_query_stats') return;
    let params: Record<string, unknown> | null | undefined = event.params as Record<string, unknown> | undefined;
    let changed = false;
    // recentMatches and selector are mutually exclusive: a recentMatches sent next to a date/period (typically copied from an
    // earlier call of the same turn) would silently turn "昨日" into "最近N场".
    const unconflicted = params ? dropConflictingRecentMatches(params) : null;
    if (unconflicted) {
      api.logger.warn('pubg_query_stats: dropping recentMatches that came with a selector');
      // OpenClaw spreads the override over the original params. Omission would restore the stale value.
      params = { ...unconflicted, recentMatches: undefined };
      changed = true;
    }
    // "近N场战绩" is a count, not a period: a model-chosen date range (today) must not replace it.
    const policy = policyFor(turnKeys(event, context));
    if (policy && policy.count !== null) {
      const enforced = enforceRecentMatches(params, policy.count);
      if (enforced) {
        api.logger.warn(`pubg last-${policy.count}-matches request: replacing the model-chosen selector with recentMatches=${policy.count}`);
        params = { ...enforced, selector: undefined };
        changed = true;
      }
    }
    if (policy?.team) {
      const id = event.toolCallId ?? context.toolCallId;
      const requester = context.requester;
      if (policy.boundMessageId && id?.trim() && (!context.toolCallId || context.toolCallId === id) &&
          (!requester?.channel || requester.channel === 'whatsapp') &&
          (!requester?.senderId || requester.senderId === policy.senderId) &&
          (!requester?.accountId || requester.accountId === policy.teamTarget?.accountId)) {
        policy.statsCallId = id;
      }
      const forced = params ? forceTeamScope(params) : null;
      if (forced) {
        api.logger.warn('pubg bare record request: forcing team=true over a model-chosen person subject');
        params = forced;
        changed = true;
      }
    }
    return changed && params ? { params } : undefined;
  }, { matcher: ['pubg_query_stats', 'pubg_query_team_damage'] });
  api.on('before_agent_finalize', (event, context) => {
    if (context.trigger && context.trigger !== 'user') return; // scheduled prefetch/report has its own contract
    const turn = turnKeys(event, context);
    const { runId, sessionKey, cardKey: key, guardKeys } = turn;
    const raw = event.lastAssistantMessage ?? '';
    const policy = policyFor(turn);
    const current = !policy?.senderId || !context.senderId || context.senderId === policy.senderId;
    const obtained = key ? obtainedReply(key) : undefined;
    const boundary = deliveryBoundary();
    const inspect = key && sessionKey && isWhatsAppGroup(sessionKey)
      ? boundary?.projectTextDraft : undefined;
    const projected = inspect?.(raw, runId);
    const canReplace = current && (!inspect || projected !== undefined);
    const reply = projected ?? raw;
    const empty = isDegenerateReply(reply);
    const fallback = empty ? obtained : undefined;
    const { request, previous } = currentTurn(event.messages);
    const scope = current && policy?.reportHash === reportHash(request) ? policy?.team ? 'team' : policy?.named ? 'named' : undefined : undefined;
    const draft = fallback ?? reply;
    if (!request) {
      if (key) discardObtainedReply(key);
      return;
    }
    if (!draft) return;
    return withDecision(review.claim({ request, previous, draft, scope, runId, raw: fallback ?? raw, messages: event.messages ?? [] }), claim => {
      const unavailable = claim === 'unknown';
      const assessment = assessReport(event.messages, claim, current ? policy : undefined);
      const target = policy?.selfTarget;
      const binding = assessment === 'unbound_self' && key && target && canReplace && context.trigger === 'user' &&
        context.senderId === target.platformUserId && (context.accountId === undefined || context.accountId === target.accountId)
        ? { key, accountId: target.accountId, conversationId: target.conversationId } : undefined;
      const card = assessment === 'verified' ? currentStatsCard(event.messages) : undefined;
      const short = projected !== undefined && /(?:^|\n)全队战绩$/u.test(projected.trim());
      const ready = short && policy?.boundMessageId && teamContext(policy, context) && policy.reportHash && card &&
        singleToolResult(event.messages, 'pubg_query_stats', policy.reportHash) &&
        !droppedReplyFacts(event.messages, card.text).length && card.report;
      const verdict = assessment === 'unbound_self' || (short && !ready) ? 'missing_data' : assessment;
      const blockLink = turn.conflict || !current || verdict === 'missing_data' || verdict === 'wrong_scope' ||
        (verdict === 'not_applicable' && (!!policy?.reportHash || !!currentStatsCard(event.messages)));
      const linkRun = event.runId ?? runId;
      if (linkRun && (blockLink || verdict === 'verified')) boundary?.setReplyLinkBlocked?.(linkRun, blockLink);
      if (key && policy?.reportHash && verdict === 'not_applicable') discardObtainedReply(key);
      const displayText = card?.text;
      const dropped = !ready && verdict === 'verified' ? droppedReplyFacts(event.messages, fallback ?? reply) : [];
      const readRoster = boundary?.pubgGroupNames;
      const damage = key && readRoster && projected && policy?.damagePeriod && policy.boundMessageId &&
        teamContext(policy, context) && !blockLink && !dropped.length &&
        addressDamageCommentary(review, event.messages, raw, projected, policy, readRoster);
      return withDecision(damage, damage => {
        if (key && damage) {
          remember(finalReplies, key, { at: Date.now(), text: damage, markupHash: reportHash(raw), short: policy, delivered: !!finalReplies.get(key)?.delivered });
        } else if (key && ready) {
          const intro = projected.trim().slice(0, -'全队战绩'.length).trim();
          const names = policy.teamTarget && groupNames(readRoster, policy.teamTarget.conversationId, ready.players.keys());
          const checkedDraft = names?.forVerification(intro) ?? intro;
          return withDecision(review.commentary({
            draft: checkedDraft, damage:false,
            ...(card.text.startsWith('🏆 **') ? {card:card.text} : {}),
            players:Array.from(ready.players, ([id,titles]) => [id,titles ? [...titles] : null]),
          }), approved => {
            const excerpt = typeof approved === 'object' && approved?.excerpt;
            const paragraph = excerpt && checkedDraft.includes(excerpt)
              ? teamParagraph(excerpt, ready, true, names)
              : teamParagraph(intro, ready, approved === true, names);
            const text = paragraph ? (card.text.startsWith('🏆 **') ? card.text+'\n\n'+paragraph : paragraph + '\n\n' + card.text) : card.text;
            remember(finalReplies, key, { at: Date.now(), text, markupHash: reportHash(raw), short: policy, delivered: !!finalReplies.get(key)?.delivered });
          });
        } else if (key && projected !== undefined && empty && !binding) {
          const text = fallback && canReplace && fallback === displayText ? displayText : undefined;
          remember(finalReplies, key, { at: Date.now(), markupHash: reportHash(raw), text, delivered: false });
        } else if (key && verdict === 'verified') {
          remember(finalReplies, key, { at: Date.now(), text: canReplace && dropped.length ? displayText : undefined, delivered: false });
        } else if (key) {
          finalReplies.delete(key);
        }
        if (verdict === 'missing_data' || verdict === 'wrong_scope') {
          if (key) discardObtainedReply(key);
          const entry = { at: Date.now(), delivered: false, runs: turn.runs, binding, unavailable, draftHash: reportHash(raw) };
          for (const k of guardKeys) remember(pending, k, entry);
          if (binding || unavailable) return;
        } else if (!turn.conflict) {
          for (const k of guardKeys) pending.delete(k);
        }
        if (runId && dropped.length && !shapeRevised.has(runId)) {
          if (canReplace && context.trigger === 'user' && sessionKey && isWhatsAppGroup(sessionKey) && card?.complete && displayText &&
              singleToolResult(event.messages, 'pubg_query_stats') && !droppedReplyFacts(event.messages, displayText).length) return;
          shapeRevised.add(runId);
          if (shapeRevised.size > 200) shapeRevised.delete(shapeRevised.values().next().value!);
          api.logger.warn(`pubg reply dropped ${dropped.length} fact(s) from the result block; asking for one rewrite`);
          return {
            action: 'revise' as const,
            reason: 'pubg_reply_incomplete',
            retry: {
              instruction: `The draft dropped facts from the PUBG result block: ${dropped.slice(0, 8).join('；')}. Rewrite the whole reply following the result's replyGuide, keeping every card/direction line of displayText with its numbers and titles. Do not call any tool again.`,
              idempotencyKey: `pubg-shape:${runId}`,
              maxAttempts: 1,
            },
          };
        }
        if (verdict !== 'missing_data' && verdict !== 'wrong_scope') return;
        api.logger.warn(`pubg evidence guard will block unsupported outbound claim: ${verdict}`);
        // Ask the pinned harness for one fresh model pass. This gives the Agent a
        // chance to call the native PUBG tool after a stale-context answer. The
        // outbound hook below remains the final fail-closed boundary if the retry
        // still has no verified result.
        return {
          action: 'revise' as const,
          reason: `pubg_${verdict}`,
          retry: {
            instruction: 'The previous draft contains PUBG facts without a successful native PUBG tool result for the current user request. Call the relevant native PUBG tool now, using the current sender/mention identity and a fresh selector, then answer only from that result. Do not use web_fetch or an earlier answer as a substitute.',
            idempotencyKey: runId ? `pubg-evidence:${runId}` : undefined,
            maxAttempts: 1,
          },
        };
      });
    });
  });
  api.on('reply_payload_sending', (event, context) => {
    if (!isFinalReply(event)) return;
    // WhatsApp's inbound delivery runs this hook with the canonical session key.
    // Its legacy message_sending hook may omit that key, so it cannot correlate
    // the current-turn verdict and must not be used for this safety boundary.
    const turn = turnKeys(event, context);
    const card = turn.cardKey ? finalReplies.get(turn.cardKey) : undefined;
    const matched = card && Date.now() - card.at <= 120_000 && (!card.markupHash || card.markupHash === reportHash(event.payload.text ?? ''));
    const { payload } = event;
    const media = payload.mediaUrl || payload.mediaUrls?.length || payload.attachments?.length || payload.audioAsVoice || payload.spokenText;
    if (card?.short) {
      const target = card.short.teamTarget;
      if (!matched || !target || media || policyFor(turn) !== card.short || context.channelId !== 'whatsapp' ||
          (event.channel !== undefined && event.channel !== 'whatsapp') ||
          (context.accountId !== undefined && context.accountId !== target.accountId) ||
          (context.conversationId !== undefined && context.conversationId !== target.conversationId) ||
          (context.senderId !== undefined && context.senderId !== target.platformUserId) ||
          (context.messageId !== undefined && context.messageId !== card.short.boundMessageId)) {
        return { cancel: true, reason: 'pubg_short_report_mismatch' };
      }
    }
    if (matched) {
      if (media) return;
      if (card.text) {
        if (card.delivered) return { cancel: true, reason: 'pubg_canonical_followup_chunk' };
        card.delivered = true;
        return { payload: { ...event.payload, text: card.text, mediaUrl: undefined, mediaUrls: undefined, audioAsVoice: false, spokenText: undefined } };
      }
      if (!card.markupHash) return;
    }
    const guard = pendingGuard(turn);
    if (!guard) return matched ? { cancel: true, reason: 'empty_reply' } : undefined;
    if (!guard.binding && (isDegenerateReply(payload.text) || card?.markupHash && !matched)) return;
    if (!turn.runs.length && guard.draftHash !== reportHash(event.payload.text ?? '') && !media) return;
    const { binding } = guard;
    if (guard.delivered) return { cancel: true, reason: 'pubg_unverified_followup_chunk' };
    guard.delivered = true;
    if (guard.unavailable) return { payload: { text: '这次没能确认回复内容，请稍后再试。' } };
    if (binding) {
      const sameTarget = binding.key === turn.cardKey && context.channelId === 'whatsapp' &&
        (context.accountId === undefined || context.accountId === binding.accountId) &&
        (context.conversationId === undefined || context.conversationId === binding.conversationId);
      return { payload: { text: sameTarget ? BINDING_REPLY : SAFE_REPLY } };
    }
    api.logger.warn('pubg evidence guard replaced unverified outbound match claim');
    return {
      payload: {
        ...event.payload,
        text: SAFE_REPLY,
        mediaUrl: undefined,
        mediaUrls: undefined,
        audioAsVoice: false,
        spokenText: undefined,
      },
    };
  }, { priority: 2 });
}
