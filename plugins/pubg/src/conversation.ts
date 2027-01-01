import type { OpenClawPluginToolContext } from 'openclaw/plugin-sdk/core';
import type { IdentityContext } from '@agent/identity';

type OpenClawConversationSource = Pick<
  OpenClawPluginToolContext,
  | 'sessionId'
  | 'sessionKey'
  | 'messageChannel'
  | 'agentAccountId'
  | 'deliveryContext'
  | 'nativeChannelId'
  | 'requesterSenderId'
>;

function text(value: unknown): string | undefined {
  if (typeof value === 'string' && value.trim()) return value.trim();
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return undefined;
}

function firstText(...values: unknown[]): string | undefined {
  for (const value of values) {
    const normalized = text(value);
    if (normalized) return normalized;
  }
  return undefined;
}

function channelName(value: unknown): string {
  return firstText(value)?.toLowerCase() ?? 'unknown';
}

export function conversationSessionId(source: OpenClawConversationSource, requestedSessionId?: string): string {
  return firstText(source.sessionId, source.sessionKey, requestedSessionId, process.env.PUBG_DEFAULT_SESSION_ID)
    ?? 'openclaw:pubg:default';
}

export function conversationIdentity(source: OpenClawConversationSource): IdentityContext {
  const channel = channelName(source.messageChannel ?? source.deliveryContext?.channel);
  const accountId = firstText(source.deliveryContext?.accountId, source.agentAccountId);
  const conversationId = firstText(source.nativeChannelId, source.deliveryContext?.to, source.deliveryContext?.threadId);
  const senderId = firstText(source.requesterSenderId);
  return {
    channel,
    ...(accountId ? { accountId } : {}),
    ...(conversationId ? { conversationId } : {}),
    ...(senderId ? { senderId } : {}),
  };
}
