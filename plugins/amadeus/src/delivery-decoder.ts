import { normalizeReactEmoji } from './whatsapp-react.js';
import { rejectedSpeechDraft, expandSpeechPlan, SPEECH_FACT_FALLBACK } from './speech-plan.js';
import { createDeliveryEnvelope, createTextDelivery, createSilentDelivery, type DeliveryContext, type DeliveryEnvelope, type DeliveryPart } from './delivery-envelope.js';

export type AgentReplyDecode = Readonly<{ envelope: DeliveryEnvelope; status: 'structured' | 'silent' | 'malformed' }>;

/** Bounded user-facing fallback for malformed model protocol output. */
export const INVALID_STRUCTURED_OUTPUT_MESSAGE = '回复格式异常，已记录，请稍后重试。';
export const TRUNCATED_OUTPUT_MESSAGE = '回复内容仍不完整，请稍后重试。';

/**
 * Some model responses contain literal control characters inside a JSON string
 * value (most commonly a newline in the text part). JSON requires those
 * characters to be escaped, but repairing only this syntax defect is safe:
 * the result still goes through JSON parsing and the strict envelope validator.
 * We never repair quotes, braces, fields, or arbitrary prose.
 */
function escapeControlCharactersInStrings(raw: string): string | undefined {
  let inString = false;
  let escaped = false;
  let changed = false;
  const output: string[] = [];

  for (const character of raw) {
    if (!inString) {
      output.push(character);
      if (character === '"') inString = true;
      continue;
    }
    if (escaped) {
      output.push(character);
      escaped = false;
      continue;
    }
    if (character === '\\') {
      output.push(character);
      escaped = true;
      continue;
    }
    if (character === '"') {
      output.push(character);
      inString = false;
      continue;
    }
    const code = character.charCodeAt(0);
    if (code <= 0x1f) {
      changed = true;
      output.push(code === 0x08 ? '\\b'
        : code === 0x09 ? '\\t'
          : code === 0x0a ? '\\n'
            : code === 0x0c ? '\\f'
              : code === 0x0d ? '\\r'
                : `\\u${code.toString(16).padStart(4, '0')}`);
      continue;
    }
    output.push(character);
  }

  return changed ? output.join('') : undefined;
}

/**
 * Models occasionally drop the key of a text part and write
 * `{"kind":"text":"..."}`. Insert only that missing `,"text"` key; the result
 * is still parsed and checked by the strict envelope validator.
 */
function restoreMissingTextKey(raw: string): string | undefined {
  const repaired = raw.replace(/("kind"\s*:\s*"text")\s*:\s*(?=")/gu, '$1,"text":');
  return repaired === raw ? undefined : repaired;
}


/**
 * A model can append redundant closing braces after a complete envelope.
 * Repair only those punctuation-only leftovers; never silently discard prose,
 * additional parts or another JSON value. The result still goes through the
 * strict envelope validator.
 */
function leadingJsonValue(raw: string, allowContent = false): string | undefined { // amadeus-leading-json-value-20261120
  const text = raw.trim();
  if (!text.startsWith('{') && !text.startsWith('[')) return undefined;
  let inString = false;
  let escaped = false;
  let depth = 0;
  for (let i = 0; i < text.length; i += 1) {
    const character = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (character === '\\') escaped = true;
      else if (character === '"') inString = false;
      continue;
    }
    if (character === '"') { inString = true; continue; }
    if (character === '{' || character === '[') { depth += 1; continue; }
    if (character === '}' || character === ']') {
      depth -= 1;
      if (depth < 0) return undefined;
      if (depth === 0) {
        const trailing = text.slice(i + 1);
        if (!trailing.trim() || (!allowContent && !/^[\s\]}]+$/u.test(trailing))) return undefined;
        return text.slice(0, i + 1);
      }
    }
  }
  return undefined;
}

function parseWire(raw: string): unknown {
  const attempts: Array<(value: string) => string | undefined> = [(value) => value, escapeControlCharactersInStrings, restoreMissingTextKey, leadingJsonValue];
  for (const attempt of attempts) {
    const candidate = attempt(raw);
    if (candidate === undefined) continue;
    try { return JSON.parse(candidate) as unknown; } catch { /* try the next narrow repair */ }
  }
  const stacked = restoreMissingTextKey(raw);
  const escaped = stacked === undefined ? undefined : escapeControlCharactersInStrings(stacked);
  if (escaped !== undefined) {
    try { return JSON.parse(escaped) as unknown; } catch { /* fall through */ }
  }
  const leading = leadingJsonValue(raw);
  const leadingEscaped = leading === undefined ? undefined : escapeControlCharactersInStrings(leading);
  if (leadingEscaped !== undefined) {
    try { return JSON.parse(leadingEscaped) as unknown; } catch { /* fall through */ }
  }
  throw new Error('invalid_agent_json');
}

/**
 * Older image turns sometimes prepend the native media path before the v2
 * envelope. The path is not an authority and must be discarded; the durable
 * asset attachment is already owned by the run. Accept only a following JSON
 * object so ordinary user text beginning with `MEDIA:` stays fail-closed.
 */
function legacyMediaPrefixedWire(raw: string): string | undefined {
  const match = /^\s*MEDIA:[^\r\n]*\r?\n([\s\S]*)$/u.exec(raw);
  const candidate = match?.[1]?.trimStart();
  return candidate?.startsWith('{') ? candidate : undefined;
}

// A model can accidentally prepend a control token to a native silent
// sentinel. Treat that shape as protocol silence before it reaches the
// malformed-output fallback or a channel adapter. The sentinel is deliberately
// recognized by shape so the decoder does not depend on a retired marker name.
const CONTROL_SENTINEL = /^(?:\s*\[\[[^\]\r\n]+\]\]\s*)+[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)*\s*$/u;
// A message that is only a snake_case protocol token (the native silent sentinel) is never chat text.
const BARE_PROTOCOL_TOKEN = /^[a-z][a-z0-9]*(?:_[a-z0-9]+)+$/iu;
function isControlSentinel(value: unknown): value is string {
  return typeof value === 'string' && CONTROL_SENTINEL.test(value);
}

/** Fail-closed shape check shared by plain-text recovery and truncated-envelope salvage. */
function looksLikeProtocolText(text: string): boolean {
  return BARE_PROTOCOL_TOKEN.test(text) || /^(?:\s*[\[{`])/u.test(text)
    || /(?:^|\n)\s*\[\[[^\]\r\n]+\]\]/u.test(text)
    || /(?:^|\n)\s*MEDIA\s*:/iu.test(text)
    || /(?:["']?(?:version|silent|parts|deliveryId|assetId|filePath|mimeType|disposition)["']?\s*[:=])/iu.test(text);
}

/**
 * A normal external turn can occasionally arrive as plain assistant text when
 * the model ignores the JSON-only instruction. Recover that text as a typed
 * part, but keep protocol-looking output fail-closed so serialized objects,
 * paths, and fenced payloads never become user-visible text.
 */
function recoverablePlainText(context: DeliveryContext, raw: string): AgentReplyDecode | undefined {
  if (context.origin !== 'external_user') return undefined;
  const text = raw.trim();
  if (!text || looksLikeProtocolText(text)) return undefined;
  try {
    return { envelope: createTextDelivery(context, text), status: 'structured' };
  } catch {
    return undefined;
  }
}

/** A final retry was also truncated; never mislabel that run as invalid JSON. */
export function truncatedReply(context: DeliveryContext): AgentReplyDecode {
  return {
    envelope: createTextDelivery(context, TRUNCATED_OUTPUT_MESSAGE, { source: 'agent_structured_output', fallbackReason: 'truncated_output' }),
    status: 'malformed',
  };
}

/** Ensure user-visible Japanese subtitles are deterministically derived from `speechText` so they never mismatch. */
function normalizeVoiceSubtitles(context: DeliveryContext, envelope: DeliveryEnvelope): { envelope: DeliveryEnvelope; fallback?: AgentReplyDecode } {
  const voice = envelope.parts.find((part) => part.kind === 'voice');
  if (!voice) return { envelope };
  const visible = envelope.parts.filter((part) => part.kind === 'text').map((part) => part.text).join('\n\n');
  const spoken = voice.speechText.replace(/\[[^\[\]\r\n]{1,160}\]/gu, '').trim();
  const chinese = /(?:^|\n)[ \t]*中文[ \t]*[:：][ \t]*([^\n]+)/u.exec(visible)?.[1]?.trim();
  if (!spoken || !chinese) {
    const chineseOnly = chinese || visible
      .replace(/\[react:[^\]\r\n]+\]/gu, '')
      .replace(/(?:^|\n)[ \t]*日本語[ \t]*[:：][^\n]*/gu, '')
      .replace(/(?:^|\n)[ \t]*中文[ \t]*[:：][ \t]*/gu, '$1')
      .trim();
    return {
      envelope,
      fallback: {
        envelope: createTextDelivery(context, chineseOnly || visible.replace(/\[react:[^\]\r\n]+\]/gu, '').trim(), {
          source: 'agent_structured_output',
          fallbackReason: 'invalid_structured_output',
        }),
        status: 'malformed',
      },
    };
  }
  const actions = /\[\s*(?:react|sticker)\s*[:：][^\]\r\n]*\]/giu;
  const tags = visible.match(actions)?.join('') ?? '';
  const withoutTags = visible.replace(actions, '').trim();
  const fallbackText = chinese.replace(actions, '').trim();
  const japaneseLine = `日本語：${spoken}`;
  const normalizedText = /(?:^|\n)[ \t]*日本語[ \t]*[:：][^\n]*/u.test(withoutTags)
    ? withoutTags.replace(/(^|\n)[ \t]*日本語[ \t]*[:：][^\n]*/u, (_m, before: string) => `${before}${japaneseLine}`) + tags
    : `${withoutTags}\n\n${japaneseLine}${tags}`;
  const parts = Object.freeze([
    ...envelope.parts.filter((part) => part.kind !== 'text'),
    Object.freeze({ kind: 'text' as const, text: normalizedText, ...(fallbackText ? { fallbackText } : {}) }),
  ]);
  return { envelope: Object.freeze({ ...envelope, parts }) };
}

export function assistantHistoryParts(raw: string, sessionKey: string): string[] {
  const reply = decodeAgentReply({ runId: 'digest', sessionKey, channel: 'history', origin: 'external_user' }, raw);
  if (reply.status !== 'structured') return [];
  return reply.envelope.parts.flatMap((part) =>
    part.kind === 'text' && !BARE_PROTOCOL_TOKEN.test(part.text.trim()) ? [part.text] : []);
}

/** Sole Agent protocol decoder. The wire object cannot supply asset ids/paths. */
export function decodeAgentReply(context: DeliveryContext, raw: unknown): AgentReplyDecode {
  const decoded = decodeWire(context, raw);
  if (context.channel === 'whatsapp' && ['external_user','inbound_voice'].includes(context.origin)
      && rejectedSpeechDraft(context.runId, raw)) {
    return { status: 'malformed', envelope: createTextDelivery(context, SPEECH_FACT_FALLBACK,
      { source: 'agent_structured_output', fallbackReason: 'planner_invalid' }) };
  }
  const unsafe = /MEDIA\s*[:：]\s*\S|\/\.openclaw\/media\/|\/var\/lib\/amadeus\/image-assets\//iu;
  if (decoded.envelope.parts.some(part => Object.values(part).some(value => typeof value === 'string' && unsafe.test(value)))) {
    return {
      envelope: createTextDelivery(context, '这条消息没有附上作品，请引用原请求再确认一下。', {
        source: 'agent_structured_output', fallbackReason: 'invalid_structured_output',
      }),
      status: 'malformed',
    };
  }
  return decoded;
}

function decodeWire(context: DeliveryContext, raw: unknown): AgentReplyDecode {
  // External turns must receive a typed response even when the model violates
  // the wire contract. Keep the message bounded and deterministic; never echo
  // or stringify the malformed model output. Trusted internal turns are
  // handled above and remain silent.
  const fail = (): AgentReplyDecode => ({
    envelope: createTextDelivery(context, INVALID_STRUCTURED_OUTPUT_MESSAGE, {
      source: 'agent_structured_output',
      fallbackReason: 'invalid_structured_output',
    }),
    status: 'malformed',
  });
  if (['heartbeat', 'cron', 'internal_handoff', 'system'].includes(context.origin)) return { envelope: createSilentDelivery(context), status: 'silent' };
  if (typeof raw !== 'string') return fail();
  if (isControlSentinel(raw)) return { envelope: createSilentDelivery(context), status: 'silent' };
  const legacyWire = legacyMediaPrefixedWire(raw);
  if (legacyWire === undefined) {
    const recovered = recoverablePlainText(context, raw);
    if (recovered) return recovered;
  }
  const wireRaw: string = legacyWire ?? raw;
  let value: unknown;
  let voicePreface: string | undefined;
  try {
    // Some clients put the reaction immediately after the draft. Nothing else may trail it.
    const suffix = /\}\s*\[react:([^\]\r\n]{1,16})\]\s*$/u.exec(wireRaw);
    const emoji = suffix && normalizeReactEmoji(suffix[1]!);
    if (suffix && emoji && ['whatsapp','history'].includes(context.channel)) {
      const plan = JSON.parse(wireRaw.slice(0, suffix.index + 1));
      if (!plan?.mode || typeof plan.zh !== 'string' || !plan.zh.trim() || plan.zh.includes('[react:')) return fail();
      value = { ...plan, zh: plan.zh + '[react:' + emoji + ']' };
    } else value = parseWire(wireRaw);
  } catch {
    // If a complete validated reply is followed by ordinary prose, retry first;
    // if it persists, preserve both pieces in a text-only fallback. Never show
    // the serialized envelope or recover another protocol object as prose.
    const head = leadingJsonValue(wireRaw, true);
    const trailing = head ? wireRaw.trim().slice(head.length).trim() : '';
    if (head && trailing && trailing.length <= 4000 && !looksLikeProtocolText(trailing)
      && ['external_user', 'inbound_voice'].includes(context.origin)) {
      const decoded = decodeAgentReply(context, head);
      if (decoded.status === 'structured' && !decoded.envelope.silent) {
        const visible = decoded.envelope.parts.filter((part) => part.kind === 'text').map((part) => part.text).join('\n\n');
        if (visible) return { envelope: createTextDelivery(context, `回复格式未完全对齐，本次先以文字呈现：\n\n${visible}\n\n${trailing}`, { source: 'agent_structured_output', fallbackReason: 'invalid_structured_output' }), status: 'malformed' };
      }
    }
    // Recover a normal explanatory paragraph followed by a complete voice
    // envelope. Never recover protocol-shaped prose, attachments or silence.
    const match = /^(.*?)\n\s*(\{[\s\S]*\})\s*$/su.exec(wireRaw);
    const prefix = match?.[1]?.trim();
    if (!prefix || prefix.length > 1200 || looksLikeProtocolText(prefix) || !['external_user', 'inbound_voice'].includes(context.origin)) return fail();
    try {
      const candidate = match![2]!;
      try { value = JSON.parse(candidate); }
      catch { const escaped = escapeControlCharactersInStrings(candidate); if (!escaped) return fail(); value = JSON.parse(escaped); }
      const object = value as Record<string, unknown>;
      if (!object || object.silent !== false || !Array.isArray(object.parts) || object.parts.length !== 2
        || object.parts[0]?.kind !== 'voice' || object.parts[1]?.kind !== 'text') return fail();
      voicePreface = prefix;
    } catch { return fail(); }
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return fail();
  if ('mode' in value) {
    value = expandSpeechPlan(context, value as Record<string, unknown>);
    if (!value) return fail();
  }
  const wire = value as Record<string, unknown>;
  if (Object.keys(wire).some((key) => !['version', 'silent', 'parts'].includes(key))
    || wire.version !== 2 || typeof wire.silent !== 'boolean' || !Array.isArray(wire.parts)
    || wire.parts.some((part) => !part || typeof part !== 'object' || Array.isArray(part))) return fail();
  if (wire.parts.some((part: Record<string, unknown>) => part.kind === 'text'
    ? Object.keys(part).some((key) => !['kind', 'text'].includes(key))
    : part.kind === 'voice'
      ? Object.keys(part).some((key) => !['kind', 'speechText', 'emotion', 'clipId'].includes(key))
      : true)) return fail();
  if (wire.parts.length === 1) {
    const part = wire.parts[0] as Record<string, unknown>;
    const text = part.kind === 'text' ? part.text : part.kind === 'voice' ? part.speechText : undefined;
    if (isControlSentinel(text)) return { envelope: createSilentDelivery(context), status: 'silent' };
  }
  // Accept common expressive aliases without widening the typed emotion contract.
  // Preserve the acting cue for Fish; `delight` is also supported by local S2.
  const emotionAliases: Record<string, string> = { delighted: 'delight', happy: 'delight', excited: 'excited' };
  const parts = wire.parts.map((part: Record<string, unknown>) => {
    if (voicePreface && part.kind === 'text' && typeof part.text === 'string') return { ...part, text: `${voicePreface}\n\n${part.text}` };
    const cue = part.kind === 'voice' && typeof part.emotion === 'string' && Object.hasOwn(emotionAliases, part.emotion) ? emotionAliases[part.emotion] : undefined;
    if (!cue || typeof part.speechText !== 'string' || part.clipId !== undefined) return part;
    const speechText = /^\s*\[[^\]\r\n]+\]/u.test(part.speechText) ? part.speechText : `[${cue}] ${part.speechText}`;
    return { ...part, speechText, emotion: 'default' };
  });
  try {
    const envelope = createDeliveryEnvelope({
      ...context, deliveryId: context.deliveryId ?? `${context.runId}:delivery`,
      silent: wire.silent, parts: parts as DeliveryPart[],
      source: wire.silent ? 'system_silent' : context.origin === 'inbound_voice' ? 'inbound_voice_policy' : 'agent_structured_output',
    });
    if (context.origin === 'inbound_voice' && !envelope.silent && !envelope.parts.some((part) => part.kind === 'voice')) return fail();
    const normalized = normalizeVoiceSubtitles(context, envelope);
    if (normalized.fallback) return normalized.fallback;
    // Only typed parts escape this function; `raw`/`wire` are not retained.
    return { envelope: normalized.envelope, status: normalized.envelope.silent ? 'silent' : 'structured' };
  } catch { return fail(); }
}
