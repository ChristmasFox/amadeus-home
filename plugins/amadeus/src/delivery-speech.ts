import { appendFile, readFile } from 'node:fs/promises';
import type { OpenClawPluginApi } from 'openclaw/plugin-sdk/core';
import type { DeliveryEmotion } from './delivery-envelope.js';
import { opusWaveform } from './delivery-waveform.js';
import { SPEAKER_VOICE_IDS, type SpeakerVoiceId } from './speech-profile.js';

export const SPEECH_METRICS_PATH = '/data/speech-metrics.jsonl';

/** Parse exact Ogg Opus playback duration in ms from the last OggS page granule position (48 kHz). */
export function oggOpusDurationMs(audio: Buffer): number | undefined {
  const idx = audio.lastIndexOf('OggS');
  if (idx < 0 || idx + 14 > audio.length) return undefined;
  const granule = audio.readBigInt64LE(idx + 6);
  if (granule <= 0n) return undefined;
  return Math.round(Number(granule) / 48);
}

async function recordSpeechMetric(entry: { ts: number; model: string; voice: string; ok: boolean; audio_ms?: number; synth_ms: number; waveform_ms?: number; tts_trace?: string }): Promise<void> {
  try {
    await appendFile(SPEECH_METRICS_PATH, `${JSON.stringify(entry)}\n`, 'utf8');
  } catch { /* best-effort metric logging must never block speech delivery */ }
}

/** Deterministic pre-TTS normalization for terms the LLM occasionally leaves in Chinese/English. */
export function normalizeSpeechTextForTts(text: string): string {
  return text
    .replace(/打工[战戦]士/gu, 'バイト戦士')
    .replace(/凶真/gu, 'きょうま')
    .replace(/猴/gu, 'さる')
    .replace(/\bLab\s*Mem\s*0*1\b/giu, 'ラボメンナンバーぜろぜろいち')
    .replace(/\bArthur\b/giu, 'アーサー');
}

function speechRoute(api: OpenClawPluginApi, speakerVoice?: SpeakerVoiceId) {
  const config = api.config?.tts?.providers?.openai as Record<string, unknown> | undefined;
  const voice = speakerVoice ?? config?.speakerVoice;
  const supportedVoices = new Set<string>(Object.values(SPEAKER_VOICE_IDS));
  if (!config || typeof config.baseUrl !== 'string' || config.model !== 'amadeus-tts' || typeof voice !== 'string' || !supportedVoices.has(voice)) throw new Error('speech_route_invalid');
  const credential = config.apiKey;
  const key = typeof credential === 'string' ? credential : credential && typeof credential === 'object' && (credential as Record<string, unknown>).source === 'env'
    ? process.env[String((credential as Record<string, unknown>).id)] : undefined;
  if (!key) throw new Error('speech_credential_unavailable');
  return { config: { baseUrl: config.baseUrl, model: config.model }, voice, key };
}

export function hasSpeechRoute(api: OpenClawPluginApi, voice: SpeakerVoiceId): boolean {
  try { speechRoute(api, voice); return true; } catch { return false; }
}

/** One logical speech route: existing authenticated 9Router bridge owns fallback. */
export function createDeliverySpeech(api: OpenClawPluginApi) {
  return async ({ text, emotion, clipId, deadlineAt, speakerVoice }: { text: string; emotion: DeliveryEmotion; clipId?: 'tuturu-v1' | undefined; deadlineAt: number; speakerVoice?: SpeakerVoiceId }) => {
    if (!text || text.length > 1200) throw new Error('speech_text_limit');
    if (clipId === 'tuturu-v1') {
      if (speakerVoice === SPEAKER_VOICE_IDS.okabe) throw new Error('voice_clip_agent_mismatch');
      try {
        const audio = await readFile('/data/voice-clips/tuturu-v1.ogg');
        if (audio.length >= 64 && audio.length <= 1024 * 1024 && audio.subarray(0, 4).toString() === 'OggS') {
          const waveform = await opusWaveform(audio);
          return { audio, durationMs: oggOpusDurationMs(audio), mimeType: 'audio/ogg; codecs=opus', ...(waveform ? { waveform } : {}) };
        }
      } catch { /* The ordinary TTS route remains available when the optional clip is absent. */ }
    }
    const { config, voice, key } = speechRoute(api, speakerVoice);
    const timeout = Math.min(110_000, deadlineAt - Date.now());
    if (timeout <= 0) throw new Error('speech_deadline_exceeded');
    const model = voice === SPEAKER_VOICE_IDS.okabe
      ? 'amadeus-tts-okabe'
      : voice === SPEAKER_VOICE_IDS.mayuri
        ? 'amadeus-tts-mayuri'
        : config.model;
    const synthStart = Date.now();
    let response: Response;
    try {
      response = await fetch(`${config.baseUrl.replace(/\/$/u, '')}/audio/speech`, {
        method: 'POST', signal: AbortSignal.timeout(timeout),
        headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ model, voice, input: normalizeSpeechTextForTts(text), response_format: 'opus', style: emotion }),
      });
    } catch (err) {
      void recordSpeechMetric({ ts: Date.now(), model, voice, ok: false, synth_ms: Date.now() - synthStart });
      throw err;
    }
    if (!response.ok || !response.headers.get('content-type')?.startsWith('audio/')) {
      void recordSpeechMetric({ ts: Date.now(), model, voice, ok: false, synth_ms: Date.now() - synthStart });
      throw new Error('speech_provider_failed');
    }
    const reader = response.body?.getReader();
    if (!reader) throw new Error('speech_body_missing');
    const chunks: Uint8Array[] = []; let size = 0;
    try { for (;;) { const { done, value } = await reader.read(); if (done) break; size += value.length; if (size > 25 * 1024 * 1024) throw new Error('speech_audio_limit'); chunks.push(value); } }
    finally { await reader.cancel(); }
    const audio = Buffer.concat(chunks);
    if (audio.length < 32) {
      void recordSpeechMetric({ ts: Date.now(), model, voice, ok: false, synth_ms: Date.now() - synthStart });
      throw new Error('speech_audio_invalid');
    }
    const synthMs = Date.now() - synthStart;
    const trace = response.headers.get('x-amadeus-tts-trace');
    const ttsTrace = trace && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u.test(trace) ? trace : undefined;
    const providerModel = response.headers.get('x-amadeus-tts-provider')?.trim() || model;
    const audioMs = oggOpusDurationMs(audio);
    const waveformStart = performance.now();
    const waveform = await opusWaveform(audio);
    const metric = { model: providerModel, voice, ...(audioMs !== undefined ? { audio_ms: audioMs } : {}), synth_ms: synthMs,
      waveform_ms: Math.round((performance.now() - waveformStart) * 1000) / 1000, ...(ttsTrace ? { tts_trace: ttsTrace } : {}) };
    void recordSpeechMetric({ ts: Date.now(), ok: true, ...metric });
    api.logger?.info?.(`amadeus speech ${JSON.stringify({ ...metric, emotion, audio_bytes: audio.length })}`);
    return { audio, durationMs: audioMs, mimeType: 'audio/ogg; codecs=opus', ...(waveform ? { waveform } : {}), ...(ttsTrace ? { ttsTrace } : {}) };
  };
}
