import { remember, turnKeys } from './turn-keys.js';
import type { OpenClawPluginApi, PluginHookReplyPayloadSendingEvent } from 'openclaw/plugin-sdk/core';

/**
 * A run that times out or fails over can end with a reply that is only markup (a lone "**" was once delivered to a
 * group after 30 tool calls). Such a payload says nothing, so it is never sent: when a PUBG result was already
 * obtained in the same run its own displayText is sent instead (answering from what is already known), otherwise
 * the empty payload is dropped.
 */
export function isDegenerateReply(text: unknown): boolean {
  if (typeof text !== 'string') return true;
  return !/[\p{L}\p{N}\p{Extended_Pictographic}]/u.test(text);
}

function pubgDisplayText(result: unknown): string | null {
  const candidates: unknown[] = [result];
  if (result && typeof result === 'object') {
    const record = result as { details?: unknown; content?: unknown };
    if ((record.details as { evidenceOnly?: boolean } | undefined)?.evidenceOnly) return null;
    candidates.push(record.details);
    if (Array.isArray(record.content)) {
      for (const block of record.content) {
        const text = (block as { text?: unknown } | null)?.text;
        if (typeof text === 'string') { try { candidates.push(JSON.parse(text)); } catch { /* not JSON */ } }
      }
    }
  }
  for (const candidate of candidates) {
    const value = (candidate as { status?: unknown; displayText?: unknown } | null)?.displayText;
    if (candidate && (candidate as { status?: unknown }).status === 'ok' && typeof value === 'string' && value.trim()) return value;
  }
  return null;
}

// Run/session key -> the last successful PUBG displayText of that run. Module-level for the same reason as evidence-guard.
const obtained = new Map<string, { text: string; at: number }>();
const REMEMBER_MS = 10 * 60_000;

export function obtainedReply(key: string): string | undefined {
  const found = obtained.get(key);
  return found && Date.now() - found.at <= REMEMBER_MS ? found.text : undefined;
}

export function discardObtainedReply(key: string): void {
  obtained.delete(key);
}

export function isFinalReply({ kind, payload }: PluginHookReplyPayloadSendingEvent): boolean {
  return (kind === undefined || kind === 'final') && !payload.isStatusNotice && !payload.isFallbackNotice &&
    !payload.isCompactionNotice && !payload.isError && !payload.channelData?.amadeusDelivery &&
    typeof payload.text === 'string' && payload.text.trim() !== 'NO_REPLY';
}

export function registerEmptyReplyGuard(api: OpenClawPluginApi): void {
  api.on('after_tool_call', (event, context) => {
    if (!event.toolName.startsWith('pubg_')) return;
    const { cardKey: key } = turnKeys(event, context);
    if (!key) return;
    const text = !event.error && pubgDisplayText(event.result);
    if (text) remember(obtained, key, { text, at: Date.now() });
    else obtained.delete(key);
  });
  api.on('reply_payload_sending', (event, context) => {
    const payload = event.payload;
    if (!isFinalReply(event) || payload.mediaUrl || payload.mediaUrls?.length || payload.attachments?.length ||
        payload.audioAsVoice || payload.spokenText || payload.channelData || !isDegenerateReply(payload.text)) return;
    const { cardKey: key } = turnKeys(event, context);
    const text = key && obtainedReply(key);
    if (text) {
      api.logger.warn('empty reply replaced by the PUBG result already obtained in this run');
      return { payload: { ...payload, text } };
    }
    api.logger.warn('empty reply (markup only) not sent');
    return { cancel: true, reason: 'empty_reply' };
  }, { priority: 1 });
}
