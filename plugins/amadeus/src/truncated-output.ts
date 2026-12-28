import { rejectSpeechDraft } from './speech-plan.js';
import { reviewSpeechDependency } from './intent/draft.js';
import type { OpenClawPluginApi } from 'openclaw/plugin-sdk/core';
import { onceLogger } from './dm-digest.js';
import { chatKind } from './remember.js';
import { decodeAgentReply } from './delivery-decoder.js';

/** Retry incomplete final output once before it reaches the delivery decoder. */
export const RETRY_INSTRUCTION = '你上一次的结构化回复没有完整输出。请重新回答用户最后那条消息，并完整输出 DeliveryEnvelope v2 JSON。';
export const FORMAT_RETRY_INSTRUCTION = '你上一次的回复不符合格式要求。请重新回答用户最后一条消息，仅输出有效的 DeliveryEnvelope v2 JSON。若本次需要语音，输出语音部分及对应的中文和日文文字；日本語一行须与去掉表演标签后的语音原文一致。否则输出文字部分。不要添加额外字段、代码块或 JSON 之外的文字。';
const MAX_FRAGMENT_CHARS = 3;
const MARKED_MAX = 512;

/** Runs whose final answer was a truncated fragment (bounded; entries age out oldest first). */
const degenerateRuns = new Set<string>();

export function markDegenerateRun(runId: string): void {
  degenerateRuns.delete(runId);
  degenerateRuns.add(runId);
  while (degenerateRuns.size > MARKED_MAX) degenerateRuns.delete(degenerateRuns.values().next().value!);
}

export const isDegenerateRun = (runId: string): boolean => degenerateRuns.has(runId);

/**
 * True for a 1-3 character cut-off answer. Whitespace and the trailing reaction tag do not count.
 * Short JSON/protocol openers such as `{"` are included: providers sometimes stop after opening the
 * envelope, leaving nothing recoverable for the decoder, so the finalize guard should retry once.
 */
export function isFragmentText(text: unknown): boolean {
  if (typeof text !== 'string') return false;
  const trimmed = text.replace(/\[react:[^\]\r\n]*\]/gu, '').trim();
  if (trimmed.length === 0 || [...trimmed].length > MAX_FRAGMENT_CHARS) return false;
  // Anything else in this length band (plain chars or `{`/`[`/`\`` stubs) counts as a fragment.
  return true;
}

/**
 * Detect an incomplete JSON object without trying to repair it. DeliveryEnvelope
 * is an object, so an unfinished object/string is a retry candidate even when
 * the provider reports output usage for reasoning tokens.
 */
export function isIncompleteJsonText(text: unknown): boolean {
  if (typeof text !== 'string') return false;
  const value = text.trim();
  if (!value.startsWith('{')) return false;

  const stack: string[] = [];
  let inString = false;
  let escaped = false;
  for (const character of value) {
    if (inString) {
      if (escaped) escaped = false;
      else if (character === '\\') escaped = true;
      else if (character === '"') inString = false;
      continue;
    }
    if (character === '"') inString = true;
    else if (character === '{' || character === '[') stack.push(character);
    else if (character === '}' || character === ']') {
      const open = stack.pop();
      if (open !== (character === '}' ? '{' : '[')) return false;
    }
  }
  return inString || escaped || stack.length > 0;
}

/** The usage the provider reported for the last assistant message in the history, when it is there. */
function lastAssistantUsageOutput(messages: unknown): number | undefined {
  if (!Array.isArray(messages)) return undefined;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index] as { role?: unknown; usage?: { output?: unknown } } | null;
    if (message && typeof message === 'object' && message.role === 'assistant') {
      return typeof message.usage?.output === 'number' ? message.usage.output : undefined;
    }
  }
  return undefined;
}

export interface FinalizeEventLike {
  // Optional with explicit undefined: hook events and contexts both may omit them.
  runId?: string | undefined;
  sessionKey?: string | undefined;
  lastAssistantMessage?: string | undefined;
  messages?: unknown[] | undefined;
  trigger?: string | undefined;
}

export type FinalizeDecision = { action: 'revise'; reason: string; retry: { instruction: string; maxAttempts: number } } | { action: 'continue' };

/**
 * Incomplete JSON always retries once, regardless of provider usage. Other
 * 1-3 character replies retry only when usage is absent or zero, preserving
 * deliberate short answers that the provider reports as complete.
 */
export function decideFinalize(event: FinalizeEventLike, attempts: Map<string, number>): FinalizeDecision {
  const incompleteJson = isIncompleteJsonText(event.lastAssistantMessage);
  const kind = chatKind(event.sessionKey);
  if (kind === 'other') return { action: 'continue' };
  const channel = event.sessionKey?.includes(':whatsapp:') ? 'whatsapp' : 'other';
  const candidate = (kind === 'group' || kind === 'direct') && !['cron', 'heartbeat', 'internal'].includes(event.trigger ?? '')
    && typeof event.lastAssistantMessage === 'string' && event.lastAssistantMessage.trim().length > 0
    ? decodeAgentReply({ runId: event.runId ?? 'format-check', sessionKey: event.sessionKey!, channel, origin: 'external_user' }, event.lastAssistantMessage) : undefined;
  const malformedReply = candidate?.status === 'malformed';
  const factError = channel === 'whatsapp' && candidate?.envelope.fallbackReason === 'planner_invalid';
  if (!incompleteJson && !isFragmentText(event.lastAssistantMessage) && !malformedReply) return { action: 'continue' };
  const output = lastAssistantUsageOutput(event.messages);
  if (!incompleteJson && !malformedReply && output !== undefined && output > 0) return { action: 'continue' };
  const key = event.runId ?? event.sessionKey!;
  const seen = attempts.get(key) ?? 0;
  if (event.runId && (incompleteJson || isFragmentText(event.lastAssistantMessage))) markDegenerateRun(event.runId);
  if (seen >= 1) return { action: 'continue' };
  attempts.set(key, seen + 1);
  if (attempts.size > MARKED_MAX) attempts.delete(attempts.keys().next().value!);
  if (factError) return { action: 'revise', reason: 'speech_dependency_claim', retry: {
    instruction: '请核对刚才的说法。Lab 的朗读由独立服务执行，用户无需安装插件。没有回执时不要推测故障原因。按用户原意自主选择文字或台词，重新提交完整 JSON 草稿，不重复执行工具。',
    maxAttempts: 1,
  } };
  return { action: 'revise', reason: malformedReply && !incompleteJson ? 'invalid_structured_answer' : 'truncated_final_answer', retry: { instruction: malformedReply && !incompleteJson ? FORMAT_RETRY_INSTRUCTION : RETRY_INSTRUCTION, maxAttempts: 1 } };
}

export function registerTruncatedOutputGuard(api: OpenClawPluginApi): void {
  const attempts = new Map<string, number>();
  const logOnce = onceLogger(api);
  api.on('before_agent_finalize', (event, context) => {
    if (!event || !context) return;
    const run = event.runId ?? context.runId;
    const session = event.sessionKey ?? context.sessionKey;
    const raw = event.lastAssistantMessage;
    if (run && raw && session?.includes(':whatsapp:') && context.trigger === 'user' && event.messages?.length) {
      return reviewSpeechDependency(api, run, raw, event.messages).then(result => {
        if (result.speech === 'invalid') rejectSpeechDraft(run, raw);
        return finalize();
      });
    }
    return finalize();
    function finalize() {
      try {
        const decision = decideFinalize({
          runId: event.runId ?? context.runId,
          sessionKey: event.sessionKey ?? context.sessionKey,
          lastAssistantMessage: event.lastAssistantMessage,
          messages: event.messages,
          trigger: context.trigger,
        }, attempts);
        if (decision.action === 'revise') {
          api.logger.warn(`amadeus ${decision.reason} detected; requesting one more model pass`);
          return decision;
        }
        if (event.runId && isDegenerateRun(event.runId)) logOnce('amadeus truncated final answer persisted after retry; it will not be posted');
        return undefined;
      } catch {
        return undefined;
      }
    }
  });
}
