import type { AttachmentPart, DeliveryEnvelope, DeliveryEmotion, DeliveryPart, VoicePart } from './delivery-envelope.js';
import type { SpeakerVoiceId } from './speech-profile.js';

export type DeliveryReceipt = Readonly<{ messageId?: string }>;
export type AttachmentPrimitive = 'image' | 'document' | 'video';
type SpeechTiming = {
  tts_trace?: string;
  prepare_ms?: number;
  voice_send_ms?: number;
  voice_sent_at_ms?: number;
  text_send_ms?: number;
  text_sent_at_ms?: number;
};
const elapsedMs = (start: number) => Math.round((performance.now() - start) * 1000) / 1000;
export type DeliveryTelemetry = Readonly<{
  run_id: string; delivery_id: string; channel: string;
  part_kinds: readonly DeliveryPart['kind'][]; attachment_count: number;
  attachment_dispositions: readonly AttachmentPart['disposition'][];
  asset_ids: readonly string[]; asset_byte_sizes: readonly number[]; asset_sha256_present: readonly boolean[];
  provider_primitives: readonly ('text' | 'voice' | AttachmentPrimitive)[];
  final_status: 'silent' | 'sent' | 'duplicate' | 'text_fallback' | 'failed';
  duration_ms?: number; speech_error?: 'timeout' | 'too_long' | 'configuration' | 'synthesis';
  speech_timing?: Readonly<SpeechTiming>;
  failure_stage?: 'text' | 'tts' | 'voice' | 'attachment'; fallback_reason?: string;
}>;
export type DeliverySettlementContext = { settled: Map<string, DeliveryTelemetry>; inFlight: Map<string, Promise<DeliveryTelemetry>> };
export type DeliverySettlementAdapters = Readonly<{
  sendText(part: { kind: 'text'; text: string }): Promise<DeliveryReceipt>;
  synthesize(input: { text: string; emotion: DeliveryEmotion; clipId?: VoicePart['clipId']; deadlineAt: number; speakerVoice?: SpeakerVoiceId }): Promise<{ audio: Buffer; mimeType: string; waveform?: Uint8Array; durationMs?: number | undefined; ttsTrace?: string }>;
  sendVoice(part: VoicePart, audio: { audio: Buffer; mimeType: string; waveform?: Uint8Array }): Promise<DeliveryReceipt>;
  sendAttachment(part: AttachmentPart): Promise<DeliveryReceipt & { providerPrimitive: AttachmentPrimitive }>;
  now?: () => number; deadlineMs?: number; record?: (telemetry: DeliveryTelemetry) => void;
}>;
export function createDeliverySettlementContext(): DeliverySettlementContext { return { settled: new Map(), inFlight: new Map() }; }
/** The one process-owned production settlement ledger, shared by every channel. */
export const deliverySettlementState = createDeliverySettlementContext();
function telemetry(envelope: DeliveryEnvelope, status: DeliveryTelemetry['final_status'], extra: Partial<DeliveryTelemetry> = {}): DeliveryTelemetry {
  const attachments = envelope.parts.filter((part): part is AttachmentPart => part.kind === 'attachment');
  return { run_id: envelope.runId, delivery_id: envelope.deliveryId, channel: envelope.channel,
    part_kinds: envelope.parts.map((part) => part.kind), attachment_count: attachments.length,
    attachment_dispositions: attachments.map((part) => part.disposition), asset_ids: attachments.map((part) => part.assetId),
    asset_byte_sizes: attachments.flatMap((part) => part.byteSize === undefined ? [] : [part.byteSize]),
    asset_sha256_present: attachments.map((part) => part.sha256 !== undefined), provider_primitives: [], final_status: status, ...extra };
}
export async function settleDelivery(envelope: DeliveryEnvelope, adapters: DeliverySettlementAdapters, context: DeliverySettlementContext): Promise<DeliveryTelemetry> {
  if (context.settled.has(envelope.deliveryId)) return telemetry(envelope, 'duplicate');
  const existing = context.inFlight.get(envelope.deliveryId);
  if (existing) { await existing; return telemetry(envelope, 'duplicate'); }
  // Reserve before calling an adapter, including synchronous/reentrant callbacks.
  const operation = Promise.resolve().then(() => settleOnce(envelope, adapters));
  context.inFlight.set(envelope.deliveryId, operation);
  try {
    const result = await operation;
    context.settled.set(envelope.deliveryId, result);
    if (context.settled.size > 4096) context.settled.delete(context.settled.keys().next().value!);
    adapters.record?.(result);
    return result;
  } finally { context.inFlight.delete(envelope.deliveryId); }
}
async function settleOnce(envelope: DeliveryEnvelope, adapters: DeliverySettlementAdapters): Promise<DeliveryTelemetry> {
  if (envelope.silent) return telemetry(envelope, 'silent');
  const primitives: Array<'text' | 'voice' | AttachmentPrimitive> = [];
  const now = adapters.now ?? Date.now;
  const timing: SpeechTiming | undefined = envelope.channel === 'whatsapp' && envelope.parts[0]?.kind === 'voice' ? {} : undefined;
  const speech: { duration_ms?: number; speech_error?: NonNullable<DeliveryTelemetry['speech_error']>; speech_timing?: SpeechTiming } =
    timing ? { speech_timing: timing } : {};
  for (const part of envelope.parts) {
    if (part.kind === 'voice') {
      const preparing = performance.now();
      let audio: Awaited<ReturnType<DeliverySettlementAdapters['synthesize']>>;
      try { audio = await adapters.synthesize({ text: part.speechText, emotion: part.emotion, ...(part.clipId ? { clipId: part.clipId } : {}), deadlineAt: now() + (adapters.deadlineMs ?? 110_000) }); }
      catch (error) {
        const message = error instanceof Error ? error.message : '';
        speech.speech_error = message === 'speech_text_limit' ? 'too_long'
          : message === 'speech_deadline_exceeded' || (error instanceof Error && error.name === 'TimeoutError') ? 'timeout'
          : ['speech_route_invalid','speech_credential_unavailable'].includes(message) ? 'configuration' : 'synthesis';
        continue;
      } finally {
        if (timing) timing.prepare_ms = elapsedMs(preparing);
      }
      if (typeof audio.durationMs === 'number' && Number.isFinite(audio.durationMs) && audio.durationMs > 0) speech.duration_ms = audio.durationMs;
      const { ttsTrace, ...media } = audio;
      if (timing && ttsTrace) timing.tts_trace = ttsTrace;
      const sending = performance.now();
      try {
        await adapters.sendVoice(part, media);
        if (timing) timing.voice_sent_at_ms = Date.now();
        primitives.push('voice');
      }
      catch { return telemetry(envelope, 'failed', { ...speech, provider_primitives: primitives, failure_stage: 'voice', fallback_reason: 'voice_send_failed' }); }
      finally { if (timing) timing.voice_send_ms = elapsedMs(sending); }
    } else {
      try {
        if (part.kind === 'text') {
          const sending = performance.now();
          try {
            const outbound = speech.speech_error && part.fallbackText ? { kind: 'text' as const, text: part.fallbackText } : part;
            await adapters.sendText(outbound);
            if (timing) timing.text_sent_at_ms = Date.now();
            primitives.push('text');
          } finally {
            if (timing) timing.text_send_ms = (timing.text_send_ms ?? 0) + elapsedMs(sending);
          }
        }
        else { const result = await adapters.sendAttachment(part); primitives.push(result.providerPrimitive); }
      } catch {
        return telemetry(envelope, 'failed', { ...speech, provider_primitives: primitives, failure_stage: part.kind, fallback_reason: `${part.kind}_delivery_failed` });
      }
    }
  }
  // TTS fallback can use only the explicitly ordered text parts, never speech/protocol.
  return telemetry(envelope, speech.speech_error ? (primitives.includes('text') ? 'text_fallback' : 'failed') : 'sent', {
    ...speech, provider_primitives: primitives, ...(speech.speech_error ? { failure_stage: 'tts' as const, fallback_reason: 'tts_failed' } : {}) });
}
