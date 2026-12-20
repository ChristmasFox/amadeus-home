import type { OpenClawPluginApi } from 'openclaw/plugin-sdk/core';
import { configuredSessionWorkspaces } from './dm-digest.js';
import { gameQuery } from './group-game.js';

type Native = {
  body?: string; unchanged?: boolean; audio?: boolean; transcript?: unknown; provenance?: string;
  transport?: { groupJid?: string; senderJid?: string; senderE164?: string; plainText?: boolean; forwarded?: boolean; fromMe?: boolean; batched?: boolean; selfMention?: boolean };
};
type Agent = {
  sessionKey?: string; workspaceDir?: string; agentId?: string; trigger?: string; runId?: string;
  channelId?: string; chatId?: string;
  accountId?: string; senderId?: string; sessionId?: string; channel?: string; messageProvider?: string; amadeusMessageId?: string;
  inputProvenance?: { kind: string; sourceTool?: string; sourceSessionKey?: string; originSessionId?: string; sourceChannel?: string };
};
type Turn = {
  workspaceDir: string; sessionKey: string; messageId: string; accountId: string; senderId: string;
  at: number; body: string; query: ReturnType<typeof gameQuery>;
  state: 'pending' | 'reading' | 'closed';
};

// The two hooks can run in separate plugin registries. Retain consumed ids until the replay window closes.
const key = Symbol.for('amadeus.group-game.v1');
const turns = (globalThis as typeof globalThis & { [key]?: Set<Turn> })[key] ??= new Set<Turn>();
const lifetime = 5 * 60_000;
const group = /^agent:main:whatsapp:group:(\d+(?:-\d+)?@g\.us)(?::thread:whatsapp-account-([a-z0-9_-]+))?$/u;
const e164 = (value: unknown): value is string => typeof value === 'string' && /^\+[1-9]\d{6,14}$/u.test(value);
const id = (value: unknown): value is string => typeof value === 'string' && /^[a-zA-Z0-9][\w.-]{0,127}$/u.test(value);
function quoted(value: { replyToId?: string; replyToIdFull?: string; replyToBody?: string; replyToSender?: string; replyToIsQuote?: boolean }) {
  return value.replyToId !== undefined || value.replyToIdFull !== undefined || value.replyToBody !== undefined ||
    value.replyToSender !== undefined || (value.replyToIsQuote !== undefined && value.replyToIsQuote !== false);
}

export function registerGroupTurns(api: OpenClawPluginApi, now: () => number) {
  const fresh = (at: number) => {
    const age = now() - at;
    return Number.isSafeInteger(at) && age >= -999 && age < lifetime;
  };
  api.on('before_dispatch', (event, ctx) => {
    const { sessionKey, messageId, senderId, accountId } = ctx;
    const route = sessionKey && group.exec(sessionKey);
    if (!route || !sessionKey || route[2] === 'default') return;
    let replay = false;
    for (const turn of turns) {
      if (!fresh(turn.at)) turns.delete(turn);
      else if (turn.sessionKey === sessionKey) {
        turn.state = 'closed';
        replay ||= turn.messageId === messageId || turn.at > (event.timestamp ?? 0);
      }
    }
    if (replay || turns.size >= 256 || !id(messageId) || messageId !== event.messageId ||
        !senderId || senderId !== event.senderId || accountId !== (route[2] ?? 'default') ||
        (ctx.conversationId !== route[1] && !e164(ctx.conversationId)) ||
        sessionKey !== event.sessionKey || ctx.channelId !== 'whatsapp' || event.channel !== 'whatsapp' || event.isGroup !== true ||
        !event.timestamp || !fresh(event.timestamp) || quoted(event) || quoted(ctx)) return;
    const native = (event as { amadeusHabitatNative?: Native }).amadeusHabitatNative;
    const transport = native?.transport;
    const sameSender = transport?.senderJid !== undefined
      ? transport.senderJid === senderId && /^[1-9]\d{5,19}@(lid|s\.whatsapp\.net)$/u.test(senderId)
      : transport?.senderE164 === senderId && e164(senderId);
    if (!native || native.unchanged !== true || typeof native.body !== 'string' || (native.audio !== undefined && native.audio !== false) || native.transcript !== undefined ||
        (native.provenance !== undefined && native.provenance !== 'external_user') || transport?.plainText !== true ||
        !sameSender || transport.groupJid !== route[1] ||
        transport.forwarded !== false || transport.batched !== false || transport.fromMe !== false) return;
    if (native.body.trimStart().startsWith('@') && transport.selfMention !== true) return;
    const query = gameQuery(native.body, event.timestamp);
    if (!query && (native.body.length > 120 || native.body.trim().length < 3)) return;
    const [workspaceDir] = configuredSessionWorkspaces(api, sessionKey);
    if (!workspaceDir) return;
    const turn: Turn = { workspaceDir, sessionKey, messageId, senderId, accountId, at: event.timestamp, body: native.body, query, state: 'pending' };
    turns.add(turn);
    setTimeout(() => turns.delete(turn), lifetime + 1000).unref();
  });

  return (ctx: Agent) => {
    const route = ctx.sessionKey && group.exec(ctx.sessionKey);
    if (!route) return;
    const turn = [...turns].find(t => t.sessionKey === ctx.sessionKey && t.workspaceDir === ctx.workspaceDir &&
      t.messageId === ctx.amadeusMessageId && t.state !== 'closed');
    if (!turn) return;
    const origin = ctx.inputProvenance;
    const pending = turn.state === 'pending';
    turn.state = 'closed';
    if (!pending || !fresh(turn.at) || ctx.accountId !== turn.accountId ||
        (ctx.chatId !== undefined && ctx.chatId !== route[1]) ||
        (ctx.channelId !== undefined && ctx.channelId !== turn.sessionKey.slice('agent:main:whatsapp:group:'.length)) ||
        ctx.senderId !== turn.senderId || ctx.agentId !== 'main' || ctx.trigger !== 'user' || !id(ctx.runId) || !id(ctx.sessionId) ||
        ctx.channel !== 'whatsapp' || (ctx.messageProvider !== undefined && ctx.messageProvider !== 'whatsapp') ||
        (origin !== undefined && (origin?.kind !== 'external_user' || origin.sourceTool !== undefined || origin.sourceSessionKey !== undefined ||
          origin.originSessionId !== undefined || (origin.sourceChannel !== undefined && origin.sourceChannel !== 'whatsapp'))) ||
        configuredSessionWorkspaces(api, ctx.sessionKey)[0] !== turn.workspaceDir) return;
    turn.state = 'reading';
    return { body: turn.body, sessionId: ctx.sessionId, accountId: turn.accountId, query: turn.query, sentAt: turn.at, workspaceDir: turn.workspaceDir, current: () => turn.state === 'reading' && fresh(turn.at) };
  };
}
