import type { OpenClawPluginApi } from 'openclaw/plugin-sdk/core';
import type { DeliveryEnvelope } from './delivery-envelope.js';
import type { DeliveryTelemetry } from './delivery-settlement.js';
import { hasSpeechRoute } from './delivery-speech.js';
import { speakerVoiceForSessionKey } from './speech-profile.js';

const retentionMs = 6 * 60 * 60_000;
const recentMs = 5 * 60_000;
type Receipt = {
  at: number;
  requested: 'voice' | 'text' | 'fallback';
  sent: 'voice+text' | 'voice' | 'text' | 'none';
  failureStage?: DeliveryTelemetry['failure_stage'];
  failure?: DeliveryTelemetry['speech_error'] | DeliveryTelemetry['failure_stage'];
  fallback?: DeliveryEnvelope['fallbackReason'];
  durationMs?: number;
};

// A process-local cache. A reset invalidates outstanding writes as well as prior receipts.
export class SpeechFeedback {
  private readonly sessions = new Map<string, { last?: Receipt; lastVoice?: Receipt; recent?: Receipt[] }>();
  constructor(private readonly now = Date.now) {}

  reset(key: string) { this.sessions.delete(key); }

  recorder(envelope: DeliveryEnvelope) {
    const key = envelope.sessionKey;
    if (envelope.channel !== 'whatsapp' || !['external_user','inbound_voice'].includes(envelope.origin)
      || !['agent_structured_output','inbound_voice_policy'].includes(envelope.source)
      || envelope.silent || envelope.parts.some(p => p.kind === 'attachment')) return;
    const session = this.sessions.get(key) ?? {};
    this.sessions.delete(key);
    this.sessions.set(key, session);
    if (this.sessions.size > 512) this.sessions.delete(this.sessions.keys().next().value!);
    return (result: DeliveryTelemetry) => {
      if (this.sessions.get(key) !== session || result.delivery_id !== envelope.deliveryId
          || result.final_status === 'duplicate' || result.final_status === 'silent') return;
      const voice = result.provider_primitives.includes('voice');
      const text = result.provider_primitives.includes('text');
      const receipt: Receipt = {
        at: this.now(),
        requested: envelope.fallbackReason ? 'fallback' : result.part_kinds.includes('voice') ? 'voice' : 'text',
        sent: voice ? (text ? 'voice+text' : 'voice') : text ? 'text' : 'none',
        ...(result.failure_stage ? { failure: result.speech_error ?? result.failure_stage, failureStage: result.failure_stage } : {}),
        ...(envelope.fallbackReason ? { fallback: envelope.fallbackReason } : {}),
        ...(voice && result.duration_ms ? { durationMs: result.duration_ms } : {}),
      };
      if (key.includes(':whatsapp:group:') && result.final_status === 'sent' && (voice || text)) {
        session.recent = [...(session.recent ?? []), receipt].slice(-10);
      }
      session.last = receipt;
      if (receipt.requested === 'voice') session.lastVoice = receipt;
    };
  }

  snapshot(api: OpenClawPluginApi, key: string) {
    const session = this.sessions.get(key);
    const now = this.now();
    const fresh = (r?: Receipt) => r && now >= r.at && now - r.at < retentionMs ? r : undefined;
    const last = fresh(session?.last);
    const lastVoice = fresh(session?.lastVoice);
    const recent = session?.recent?.filter(fresh) ?? [];
    const text = recent.filter(r => r.sent === 'text').length;
    let configured = false;
    try { configured = hasSpeechRoute(api, speakerVoiceForSessionKey(key)); } catch { /* unknown agent */ }
    const recentSuccess = lastVoice && now - lastVoice.at < recentMs && lastVoice.sent.startsWith('voice');
    return {
      configured,
      available: configured ? (recentSuccess ? true : 'unknown') : false,
      last: last ?? null,
      ...(recent.length ? { recentGroup: { voice: recent.length - text, text } } : {}),
      ...(lastVoice && lastVoice !== last ? { lastVoice } : {}),
    };
  }
}
