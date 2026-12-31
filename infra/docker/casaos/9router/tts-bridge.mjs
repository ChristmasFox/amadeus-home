#!/usr/bin/env node
/**
 * One-deadline TTS adapter for the logical Amadeus voice.
 *
 * The bridge receives typed speech text from DeliveryEnvelope v2. It never parses or
 * rewrites a reply envelope and never returns text as a delivery fallback.
 */
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { appendFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { randomUUID, timingSafeEqual } from 'node:crypto';
import { Readable } from 'node:stream';

export const CLOUD_MODELS = Object.freeze(['fish-audio/s3-pro-free', 'fish-audio/s3-pro']);
export const CLOUD_MODEL = CLOUD_MODELS[0];
export const CLOUD_GAIN_DB = -3;

export const LOCAL_MODEL = 'Fish-Audio-S2-Pro-8bit';
export const LOCAL_PROVIDER = 'fish-s2-pro-mlx';
export const MODEL_ALIASES = new Set(['amadeus-tts', 'qwen3-tts-1.7b', 'amadeus-paid', 'amadeus-local']);
export const VOICE_ID = 'kurisu-v1';
export const OKABE_VOICE_ID = 'Okabe-v1';
export const MAYURI_VOICE_ID = 'Mayuri-v1';
export const MAYURI_V2_VOICE_ID = 'Mayuri-v2';
export const VOICE_IDS = Object.freeze([VOICE_ID, OKABE_VOICE_ID, MAYURI_VOICE_ID, MAYURI_V2_VOICE_ID]);
export const MAX_TEXT = 1200;
export const MAX_BODY = 8192;
export const MAX_AUDIO = 12 * 1024 * 1024;
export const MAX_CLOUD_RESPONSE_BODY = Math.ceil(MAX_AUDIO * 4 / 3) + 64 * 1024;
export const DEFAULT_PORT = 20130;
export const DEFAULT_DEADLINE_MS = 110_000;
export const RESERVE_MS = 5_000;
export const FREE_CLOUD_BUDGET_MS = 40_000;
export const PAID_CLOUD_BUDGET_MS = 15_000;
export const CLOUD_BUDGET_MS = FREE_CLOUD_BUDGET_MS;
export const LOCAL_BUDGET_MS = 55_000;
export const DEFAULT_CLOUD_TIMEOUT_MS = CLOUD_BUDGET_MS;
export const DEFAULT_LOCAL_TIMEOUT_MS = LOCAL_BUDGET_MS;
export const CLOUD_CONCURRENCY = 2;
export const LOCAL_CONCURRENCY = 1;
export const MAX_TTS_QUEUE = 6;
export const FREE_CLOUD_COOLDOWN_MS = 3 * 60_000;
export const FREE_CLOUD_MAX_COOLDOWN_MS = 3 * 60_000;
export const FREE_CLOUD_FAILURE_THRESHOLD = 2;
const FREE_CLOUD_COOLDOWN_CATEGORIES = new Set(['provider_timeout', 'provider_unavailable', 'quota_or_rate_limit', 'deadline_exceeded']);

export function createFreeCloudCircuit({
  nowFn = () => Date.now(),
  cooldownMs = FREE_CLOUD_COOLDOWN_MS,
  maxCooldownMs = FREE_CLOUD_MAX_COOLDOWN_MS,
  failureThreshold = FREE_CLOUD_FAILURE_THRESHOLD,
} = {}) {
  let consecutiveFailures = 0;
  let cooldownUntil = 0;
  let cooldownStep = 0;
  let probeInFlight = false;

  const beginAttempt = (model) => {
    if (model !== CLOUD_MODEL || cooldownMs <= 0) return { allowed: true, isProbe: false };
    const now = nowFn();
    if (now < cooldownUntil) return { allowed: false, isProbe: false, reason: 'primary_cooldown' };
    if (cooldownUntil > 0) {
      if (probeInFlight) return { allowed: false, isProbe: false, reason: 'primary_cooldown' };
      probeInFlight = true;
      return { allowed: true, isProbe: true };
    }
    return { allowed: true, isProbe: false };
  };

  const recordSuccess = (model) => {
    if (model !== CLOUD_MODEL) return;
    consecutiveFailures = 0;
    cooldownUntil = 0;
    cooldownStep = 0;
    probeInFlight = false;
  };

  const recordPrimaryFailure = ({ category, wasProbe }) => {
    if (wasProbe) probeInFlight = false;
    if (cooldownMs <= 0 || !FREE_CLOUD_COOLDOWN_CATEGORIES.has(category)) return;
    consecutiveFailures += 1;
    if (wasProbe || consecutiveFailures >= failureThreshold) {
      const duration = Math.min(maxCooldownMs, cooldownMs * (2 ** cooldownStep));
      cooldownUntil = nowFn() + duration;
      cooldownStep += 1;
    }
  };

  const recordFallbackSucceeded = ({ primaryCategory, wasProbe }) => {
    if (wasProbe) probeInFlight = false;
    if (cooldownMs <= 0 || !FREE_CLOUD_COOLDOWN_CATEGORIES.has(primaryCategory)) return;
    if (nowFn() < cooldownUntil) return;
    if (primaryCategory === 'provider_timeout') {
      const duration = Math.min(maxCooldownMs, cooldownMs * (2 ** cooldownStep));
      cooldownUntil = nowFn() + duration;
      cooldownStep += 1;
    }
  };

  const releaseProbe = (wasProbe) => {
    if (wasProbe) probeInFlight = false;
  };

  const status = () => {
    const remaining = Math.max(0, cooldownUntil - nowFn());
    return {
      open: remaining > 0,
      cooldownRemainingMs: remaining,
      consecutiveFailures,
      cooldownStep,
      probeInFlight,
    };
  };

  return { beginAttempt, recordSuccess, recordPrimaryFailure, recordFallbackSucceeded, releaseProbe, status };
}

function createDeadlineSemaphore(concurrency, maxQueued) {
  let active = 0;
  const queue = [];
  const release = () => {
    const next = queue.shift();
    if (next) {
      if (next.timer) clearTimeout(next.timer);
      next.resolve(release);
      return;
    }
    active = Math.max(0, active - 1);
  };
  const acquire = (deadlineAt) => {
    if (active < concurrency) {
      active += 1;
      return Promise.resolve(release);
    }
    if (queue.length >= maxQueued) {
      return Promise.reject(Object.assign(new Error('busy'), { category: 'busy' }));
    }
    const waitMs = remainingMs(deadlineAt);
    if (waitMs <= 0) {
      return Promise.reject(Object.assign(new Error('deadline_exceeded'), { category: 'deadline_exceeded' }));
    }
    return new Promise((resolve, reject) => {
      const entry = { resolve, reject, timer: null };
      entry.timer = setTimeout(() => {
        const index = queue.indexOf(entry);
        if (index !== -1) queue.splice(index, 1);
        reject(Object.assign(new Error('deadline_exceeded'), { category: 'deadline_exceeded' }));
      }, waitMs);
      queue.push(entry);
    });
  };
  return { acquire };
}

const EMOTIONS = new Set(['default', 'irritated', 'embarrassed', 'angry', 'sarcastic', 'soft', 'sad']);
const MIME_BY_FORMAT = { wav: 'audio/wav', mp3: 'audio/mpeg', opus: 'audio/ogg' };
const CLOUD_FORMATS = new Set(['wav', 'mp3', 'opus']);
const FALLBACK_HTTP = new Set([408, 429, 500, 502, 503, 504]);
const DEFAULT_STYLE = {
  cloudPersona: '牧瀬紅莉栖のような知的な若い女性。日本語を自然なアニメ演技で話す。明瞭で芯があり、叫ばず、機械的な棒読みや過度に成熟した低い声にしない。',
  emotions: {
    default: '明るく知的で、少し素っ気なくきびきび話す。重要な言葉を明瞭に強調し、文末は軽く切る。',
    irritated: '明らかに苛立っているが理性を保つ。少し速く話し、叱責の言葉を鋭く強調する。',
    embarrassed: '強がって否定するが本当は照れている。最初は鋭く、後半は少し早口で語尾を弱くほどく。',
    angry: 'はっきり怒っている。声のエネルギーと子音の鋭さを上げ、重要語を強く発音する。',
    sarcastic: '乾いた皮肉と軽い見下しを込める。皮肉の核心語を強調し、その前後に短い間を置く。',
    soft: '本気で相手を心配している。声のエネルギーと音高を少し下げ、わずかにゆっくり柔らかく話す。',
    sad: '強がっているが寂しさを隠せない。音高と声のエネルギーを少し落とし、ゆっくり息混じりに始める。',
  },
};

function readProtected(path, name, { min = 1, max = 4096 } = {}) {
  if (!path) throw new Error(`${name}_file_required`);
  const value = readFileSync(path, 'utf8').trim();
  if (!value || value.length < min || value.length > max) throw new Error(`${name}_invalid`);
  return value;
}

function failure(status, type, extra = {}) {
  return { status, body: { error: { type, message: type, ...extra } } };
}

function authMatches(actual, expected) {
  const a = Buffer.from(actual || '');
  const b = Buffer.from(`Bearer ${expected}`);
  return a.length === b.length && timingSafeEqual(a, b);
}

function inputBucket(text) { return text.length <= 40 ? '<=40' : text.length <= 80 ? '<=80' : text.length <= 160 ? '<=160' : text.length <= 320 ? '<=320' : '>320'; }
function byteBucket(size) { return size <= 1024 * 1024 ? '<=1MiB' : size <= 3 * 1024 * 1024 ? '1-3MiB' : size <= 6 * 1024 * 1024 ? '3-6MiB' : '>6MiB'; }

function validCloudEndpoint(raw) {
  const url = new URL(raw || 'http://127.0.0.1:20128/v1/audio/speech');
  if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || url.port !== '20128' || url.pathname !== '/v1/audio/speech') throw new Error('invalid_cloud_endpoint');
  return url;
}

function validAudio(audio, format) {
  if (!Buffer.isBuffer(audio) || audio.length < 64 || audio.length > MAX_AUDIO) return false;
  if (format === 'wav') return audio.subarray(0, 4).toString() === 'RIFF' && audio.subarray(8, 12).toString() === 'WAVE';
  if (format === 'opus') return audio.subarray(0, 4).toString() === 'OggS';
  return audio.subarray(0, 3).toString() === 'ID3' || (audio[0] === 0xff && (audio[1] & 0xe0) === 0xe0);
}

function detectAudioFormat(audio) {
  if (!Buffer.isBuffer(audio)) return null;
  if (audio.subarray(0, 4).toString() === 'RIFF' && audio.subarray(8, 12).toString() === 'WAVE') return 'wav';
  if (audio.subarray(0, 4).toString() === 'OggS') return 'opus';
  if (audio.subarray(0, 3).toString() === 'ID3' || (audio[0] === 0xff && (audio[1] & 0xe0) === 0xe0)) return 'mp3';
  return null;
}

function remainingMs(deadlineAt) { return Math.max(0, deadlineAt - Date.now()); }

const elapsedMs = start => Math.round((performance.now() - start) * 1000) / 1000;

// Monotonic offsets from the start of the successful Fish fetch. An older
// router or an invalid timing header must not invalidate usable audio.
function fishTiming(header) {
  if (!header || header.length > 96 || !/^(?:\d+(?:\.\d{1,3})?,){4}\d+(?:,\d+(?:\.\d{1,3})?)?$/.test(header)) return;
  const [headers_ms, first_byte_ms, last_byte_ms, end_ms, chunks, first_kib_ms] = header.split(',').map(Number);
  if (!(headers_ms <= first_byte_ms && first_byte_ms <= last_byte_ms && last_byte_ms <= end_ms &&
    end_ms <= DEFAULT_DEADLINE_MS && chunks >= 1 && chunks <= MAX_AUDIO)) return;
  if (first_kib_ms !== undefined && !(first_byte_ms <= first_kib_ms && first_kib_ms <= last_byte_ms)) return;
  return { headers_ms, first_byte_ms, last_byte_ms, end_ms, chunks, first_kib_ms };
}

function readBounded(stream, limit, deadlineAt = Number.POSITIVE_INFINITY, onChunk) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    const timer = Number.isFinite(deadlineAt) ? setTimeout(() => { stream.destroy(); reject(Object.assign(new Error('deadline_exceeded'), { category: 'deadline_exceeded' })); }, remainingMs(deadlineAt)) : null;
    stream.on('data', (chunk) => {
      if (chunk.length) onChunk?.();
      total += chunk.length;
      if (total > limit) { stream.destroy(); reject(Object.assign(new Error('audio_invalid'), { category: 'audio_invalid' })); }
      else chunks.push(chunk);
    });
    stream.on('end', () => { if (timer) clearTimeout(timer); resolve(Buffer.concat(chunks)); });
    stream.on('error', (error) => { if (timer) clearTimeout(timer); reject(error); });
  });
}

async function fetchWithDeadline(fetchFn, url, options, deadlineAt) {
  const timeoutMs = remainingMs(deadlineAt);
  if (timeoutMs <= 0) throw Object.assign(new Error('deadline_exceeded'), { category: 'deadline_exceeded' });
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try { return await fetchFn(url, { ...options, signal: controller.signal }); }
  catch (error) {
    if (controller.signal.aborted) throw Object.assign(new Error('provider_timeout'), { category: 'provider_timeout', cause: error });
    throw error;
  } finally { clearTimeout(timer); }
}

const OGG_CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let r = i << 24;
    for (let j = 0; j < 8; j += 1) r = (r & 0x80000000) ? ((r << 1) ^ 0x04c11db7) : (r << 1);
    table[i] = r >>> 0;
  }
  return table;
})();

function oggPageCrc(page) {
  let crc = 0;
  for (let i = 0; i < page.length; i += 1) {
    crc = ((crc << 8) ^ OGG_CRC_TABLE[((crc >>> 24) ^ page[i]) & 0xff]) >>> 0;
  }
  return crc >>> 0;
}

/**
 * Apply dB gain losslessly via RFC 7845 OpusHead output gain (Q7.8 dB)
 * without decoding or re-encoding Opus audio frames.
 */
export function applyOpusHeaderGain(audio, gainDb) {
  if (!Buffer.isBuffer(audio) || audio.length < 47 || audio.subarray(0, 4).toString() !== 'OggS') return null;
  const segments = audio[26];
  const headerLen = 27 + segments;
  if (audio.length < headerLen + 19) return null;
  let bodyLen = 0;
  for (let i = 0; i < segments; i += 1) bodyLen += audio[27 + i];
  const pageEnd = headerLen + bodyLen;
  if (pageEnd > audio.length) return null;
  if (audio.subarray(headerLen, headerLen + 8).toString() !== 'OpusHead') return null;
  const out = Buffer.from(audio);
  const currentGain = out.readInt16LE(headerLen + 16);
  const nextGain = Math.max(-32768, Math.min(32767, currentGain + Math.round(gainDb * 256)));
  out.writeInt16LE(nextGain, headerLen + 16);
  out.writeUInt32LE(0, 22);
  out.writeUInt32LE(oggPageCrc(out.subarray(0, pageEnd)), 22);
  return out;
}

export async function convertAudio(audio, inputFormat, outputFormat, deadlineAt, spawnFn = spawn, gainDb = 0, timing = {}) {
  if (inputFormat === outputFormat && gainDb === 0 && validAudio(audio, outputFormat)) {
    timing.audio_path = 'passthrough';
    return audio;
  }
  if (inputFormat === 'opus' && outputFormat === 'opus' && validAudio(audio, 'opus')) {
    const adjusted = applyOpusHeaderGain(audio, gainDb);
    if (adjusted) {
      timing.audio_path = 'opus_gain';
      return adjusted;
    }
  }
  if (remainingMs(deadlineAt) <= 0) throw Object.assign(new Error('deadline_exceeded'), { category: 'deadline_exceeded' });
  timing.audio_path = 'ffmpeg';
  const args = ['-hide_banner', '-loglevel', 'error', '-nostdin', '-f', inputFormat === 'opus' ? 'ogg' : inputFormat, '-i', 'pipe:0', '-ac', '1'];
  if (gainDb !== 0) args.push('-af', `volume=${gainDb}dB`);
  if (outputFormat === 'wav') args.push('-ar', '24000', '-f', 'wav', 'pipe:1');
  else if (outputFormat === 'opus') args.push('-ar', '48000', '-c:a', 'libopus', '-b:a', '64k', '-f', 'ogg', 'pipe:1');
  else args.push('-c:a', 'libmp3lame', '-b:a', '96k', '-f', 'mp3', 'pipe:1');
  return await new Promise((resolve, reject) => {
    const child = spawnFn('ffmpeg', args, { stdio: ['pipe', 'pipe', 'ignore'] });
    const chunks = []; let total = 0;
    const timer = setTimeout(() => { child.kill('SIGKILL'); reject(Object.assign(new Error('deadline_exceeded'), { category: 'deadline_exceeded' })); }, remainingMs(deadlineAt));
    child.stdout.on('data', (chunk) => { total += chunk.length; if (total <= MAX_AUDIO) chunks.push(chunk); });
    child.on('error', (error) => { clearTimeout(timer); reject(error); });
    child.on('close', (code) => { clearTimeout(timer); const output = Buffer.concat(chunks); if (code !== 0 || total > MAX_AUDIO || !validAudio(output, outputFormat)) reject(Object.assign(new Error('audio_invalid'), { category: 'audio_invalid' })); else resolve(output); });
    child.stdin.on('error', () => {}); child.stdin.end(audio);
  });
}

// Local Fish reads bracket tags as delivery directions; the cloud voice would read them out loud.
export function stripInlineTags(text) {
  return String(text).replace(/<\|[^|]*\|>/gu, '').replace(/\[[^\[\]\r\n]{1,40}\]/gu, '').replace(/[\[\]]/gu, '').replace(/[ \t]{2,}/gu, ' ').trim();
}

function cloudInstruction(style, emotion) {
  if (!EMOTIONS.has(emotion)) throw new Error('invalid_style');
  const persona = typeof style?.cloudPersona === 'string' && style.cloudPersona.trim() ? style.cloudPersona.trim() : DEFAULT_STYLE.cloudPersona;
  const delta = typeof style?.emotions?.[emotion]?.cloudInstruction === 'string' ? style.emotions[emotion].cloudInstruction.trim() : typeof style?.emotions?.[emotion] === 'string' ? style.emotions[emotion].trim() : DEFAULT_STYLE.emotions[emotion];
  if (!delta || delta.length > 1000 || persona.length > 1500) throw new Error('cloud_style_unavailable');
  return `${persona}${delta}`;
}

function validateCloudStyle(style) {
  if (!style || typeof style !== 'object' || typeof style.cloudPersona !== 'string' || !style.cloudPersona.trim() || style.cloudPersona.length > 1500 || !style.emotions || typeof style.emotions !== 'object') throw new Error('cloud_style_unavailable');
  for (const emotion of EMOTIONS) { const entry = style.emotions[emotion]; const instruction = typeof entry === 'string' ? entry : entry?.cloudInstruction; if (typeof instruction !== 'string' || !instruction.trim() || instruction.length > 1000) throw new Error('cloud_style_unavailable'); }
  return style;
}

async function normalizeCloudAudio(payload, format, fetchFn, deadlineAt, spawnFn) {
  const audio = payload?.output?.audio;
  if (!audio || typeof audio !== 'object') throw Object.assign(new Error('audio_invalid'), { category: 'audio_invalid' });
  if (typeof audio.data === 'string' && audio.data) {
    const decoded = Buffer.from(audio.data, 'base64');
    if (validAudio(decoded, format)) return decoded;
    const detected = detectAudioFormat(decoded);
    if (!detected) throw Object.assign(new Error('audio_invalid'), { category: 'audio_invalid' });
    return convertAudio(decoded, detected, format, deadlineAt, spawnFn);
  }
  if (typeof audio.url !== 'string' || !/^(?:https?:)\/\/[A-Za-z0-9.-]+\//.test(audio.url)) throw Object.assign(new Error('audio_invalid'), { category: 'audio_invalid' });
  const url = new URL(audio.url); const host = url.hostname.toLowerCase();
  if (!(host.endsWith('.aliyuncs.com') || host.endsWith('.alicdn.com'))) throw Object.assign(new Error('audio_invalid'), { category: 'audio_invalid' });
  if (url.protocol === 'http:') url.protocol = 'https:';
  const response = await fetchWithDeadline(fetchFn, url, { method: 'GET', redirect: 'error' }, deadlineAt);
  if (!response.ok || !response.body) throw Object.assign(new Error('audio_invalid'), { category: 'audio_invalid' });
  const raw = await readBounded(response.body && typeof response.body.getReader === 'function' ? Readable.fromWeb(response.body) : response.body, MAX_AUDIO, deadlineAt);
  if (validAudio(raw, format)) return raw;
  const detected = detectAudioFormat(raw);
  if (!detected) throw Object.assign(new Error('audio_invalid'), { category: 'audio_invalid' });
  return convertAudio(raw, detected, format, deadlineAt, spawnFn);
}

function cloudError(status) {
  if (FALLBACK_HTTP.has(status)) return { fallback: true, category: 'provider_unavailable' };
  if (status === 401 || status === 403) return { fallback: false, result: failure(502, 'provider_unavailable') };
  if (status === 400) return { fallback: false, result: failure(400, 'audio_invalid') };
  return { fallback: false, result: failure(502, 'provider_unavailable') };
}

export function buildCloudRequest({ text, voiceId, format, emotion = 'default', model = CLOUD_MODEL, speakerVoice = VOICE_ID }) {
  if (!/^[a-f0-9]{32}$/u.test(voiceId)) throw new Error('cloud_voice_id_invalid');
  if (!CLOUD_FORMATS.has(format)) throw new Error('unsupported_format');
  if (!VOICE_IDS.includes(speakerVoice)) throw new Error('unknown_voice');
  const directions = {
    default: '',
    irritated: 'mildly exasperated, brief pause before a restrained retort, conversational volume, no long sigh',
    embarrassed: 'hesitant start, slightly faster defensive retort, softer short ending, conversational volume, no exaggerated stammer',
    angry: 'composed, proud, slightly indignant, clear articulation, firm ending, conversational volume, no shouting',
    sarcastic: 'dry intelligent sarcasm, steady tone, subtle pause before punchline, light contrast stress, no forced laugh',
    soft: 'slightly slower, softer clear voice, natural pause, earnest, no whisper, no overly sweet tone',
    sad: 'slightly slower, longer pauses, narrow pitch range, calm restrained sadness, gentle ending, no sobbing',
  };
  if (!(emotion in directions)) throw new Error('invalid_style');
  const direction = directions[emotion];
  const noShout = (value, replacement) => value.replace(/\[[^\]\r\n]*\b(?:shouting|shout|screaming|scream|yelling|yell|shrieking|shriek)\b[^\]\r\n]*\]/giu, replacement);
  const normalizeSpokenSymbols = (value) => value.replace(/(\[[^\]\r\n]+\])|([0-9０-９]+(?:\.[0-9０-９]+)?)\s*[%％]/gu, (_, tag, num) => (tag ? tag : `${num}パーセント`));
  const input = normalizeSpokenSymbols(emotion === 'angry'
    ? noShout(text, `[${directions.angry}]`)
      .replace(/\[angry\]/giu, `[${directions.angry}]`)
      .replace(/\[tsk\]/giu, '')
      .trim()
    : emotion === 'embarrassed'
      ? noShout(text, '[flustered, indignant, conversational volume]').trim()
      : noShout(text, '[emphatic, conversational volume]').trim());
  const promptedInput = speakerVoice === OKABE_VOICE_ID
    ? input.replace(/^\s*\[([^\]\r\n]+)\]\s*/u, '[confident theatrical Japanese anime acting, deliberate pauses, clear emphasis, playful mad-scientist flair, conversational volume, sincere and steady for serious lines, no shouting; $1] ')
    : speakerVoice === MAYURI_VOICE_ID || speakerVoice === MAYURI_V2_VOICE_ID
      ? input.replace(/^\s*\[([^\]\r\n]+)\]\s*/u, '[gentle bright Japanese anime acting, warm, unhurried, cheerful and soft, conversational volume, no shouting; $1] ')
      : direction && !/^\s*\[[^\]\r\n]+\]/u.test(input) ? `[${direction}] ${input}` : input;
  return { model: `${model}/${voiceId}`, input: promptedInput, response_format: format };
}

export function classifyCloudFailure(error) {
  if (error?.category) return { fallback: true, category: error.category };
  const code = error?.code || error?.cause?.code;
  if (error?.name === 'AbortError' || error?.name === 'TimeoutError' || code === 'UND_ERR_CONNECT_TIMEOUT' || code === 'EAI_AGAIN' || code === 'ETIMEDOUT' || code === 'ENOTFOUND' || code === 'ECONNRESET' || code === 'ECONNREFUSED' || code === 'CERT_HAS_EXPIRED') return { fallback: true, category: 'provider_timeout' };
  return { fallback: true, category: 'provider_unavailable' };
}

export function classifyLocalFailure(error) {
  if (['provider_timeout', 'deadline_exceeded', 'busy', 'audio_invalid', 'provider_unavailable', 'rate_limited'].includes(error?.category)) {
    return { fallback: true, category: error.category };
  }
  const code = error?.code || error?.cause?.code;
  if (error?.name === 'AbortError' || error?.name === 'TimeoutError' ||
      ['UND_ERR_CONNECT_TIMEOUT', 'EAI_AGAIN', 'ETIMEDOUT', 'ENOTFOUND', 'ECONNRESET', 'ECONNREFUSED', 'EHOSTUNREACH', 'ENETUNREACH', 'EPIPE'].includes(code)) {
    return { fallback: true, category: 'provider_timeout' };
  }
  return { fallback: false, result: failure(502, 'provider_unavailable') };
}

const metricFailures = new Set(['provider_timeout', 'provider_unavailable', 'deadline_exceeded', 'busy',
  'quota_or_rate_limit', 'primary_cooldown', 'audio_invalid', 'rate_limited', 'cloud_request_failed']);
const metricFailure = reason => metricFailures.has(reason) ? reason : 'unknown';

function appendTtsMetric(metric) {
  return appendFile('/app/data/tts-metrics.jsonl', JSON.stringify(metric) + '\n', 'utf8');
}

export function createTtsServer({ bridgeKey, cloudKey, cloudVoiceId, okabeCloudVoiceId, mayuriCloudVoiceId, mayuriV2CloudVoiceId, localKey, cloudUrl, localUrl = 'http://host.docker.internal:18794/v1/audio/speech', style = DEFAULT_STYLE, emotionsEnabled = true, paidOnly = false, paidCloudEnabled = false, localFallbackEnabled = false, fetchFn = fetch, spawnFn = spawn, writeMetric = appendTtsMetric, cloudTimeoutMs = undefined, freeCloudTimeoutMs = cloudTimeoutMs ?? FREE_CLOUD_BUDGET_MS, paidCloudTimeoutMs = cloudTimeoutMs ?? PAID_CLOUD_BUDGET_MS, localTimeoutMs = LOCAL_BUDGET_MS, cloudGainDb = CLOUD_GAIN_DB, cloudConcurrency = CLOUD_CONCURRENCY, localConcurrency = LOCAL_CONCURRENCY, maxQueued = MAX_TTS_QUEUE, nowFn = () => Date.now(), freeCloudCooldownMs = FREE_CLOUD_COOLDOWN_MS, freeCloudMaxCooldownMs = FREE_CLOUD_MAX_COOLDOWN_MS, freeCloudFailureThreshold = FREE_CLOUD_FAILURE_THRESHOLD }) {
  if (!bridgeKey || bridgeKey.length < 32 || !cloudKey || cloudKey.length < 20 || !/^[a-f0-9]{32}$/u.test(cloudVoiceId || '') || (okabeCloudVoiceId !== undefined && !/^[a-f0-9]{32}$/u.test(okabeCloudVoiceId)) || (mayuriCloudVoiceId !== undefined && !/^[a-f0-9]{32}$/u.test(mayuriCloudVoiceId)) || (mayuriV2CloudVoiceId !== undefined && !/^[a-f0-9]{32}$/u.test(mayuriV2CloudVoiceId)) || !localKey || localKey.length < 32) throw new Error('protected_tts_keys_required');
  validateCloudStyle(style); const endpoint = validCloudEndpoint(cloudUrl); const localEndpoint = new URL(localUrl);
  if (localEndpoint.protocol !== 'http:' || localEndpoint.port !== '18794' || localEndpoint.pathname !== '/v1/audio/speech') throw new Error('invalid_local_tts_endpoint');
  const cloudSemaphore = createDeadlineSemaphore(cloudConcurrency, maxQueued);
  const localSemaphore = createDeadlineSemaphore(localConcurrency, maxQueued);
  const freeCloudCircuit = createFreeCloudCircuit({ nowFn, cooldownMs: freeCloudCooldownMs, maxCooldownMs: freeCloudMaxCooldownMs, failureThreshold: freeCloudFailureThreshold });
  if (paidOnly) {
    paidCloudEnabled = true;
    localFallbackEnabled = false;
  }
  const defaultCloudModels = paidOnly ? CLOUD_MODELS.slice(1) : paidCloudEnabled ? CLOUD_MODELS : [CLOUD_MODEL];
  const fallbackOrder = [...defaultCloudModels, ...(localFallbackEnabled ? [LOCAL_PROVIDER] : [])];
  return createServer(async (req, res) => {
    const started = Date.now();
    const bridgeStart = performance.now();
    const runId = String(req.headers['x-amadeus-run-id'] || 'unknown').replace(/[^A-Za-z0-9._:-]/g, '').slice(0, 96) || 'unknown';
    const sendJson = (status, body) => { const payload = Buffer.from(JSON.stringify(body)); res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': payload.length }); res.end(payload); };
    if (req.url === '/healthz' && req.method === 'GET') return sendJson(200, { status: 'ready', model: 'amadeus-tts', localModel: LOCAL_MODEL, localProvider: LOCAL_PROVIDER, fallbackOrder, paidCloudEnabled, localFallbackEnabled, emotionControlsEnabled: emotionsEnabled, voice: VOICE_ID, supportedVoices: VOICE_IDS, deadlineMs: DEFAULT_DEADLINE_MS, freeCloudBudgetMs: FREE_CLOUD_BUDGET_MS, paidCloudBudgetMs: PAID_CLOUD_BUDGET_MS, freeCloudCooldownMs, cloudConcurrency, localConcurrency, maxQueued, freeCloudCircuit: freeCloudCircuit.status() });
    if (req.url !== '/v1/audio/speech' || req.method !== 'POST') return sendJson(404, failure(404, 'provider_unavailable').body);
    if (!authMatches(req.headers.authorization, bridgeKey)) return sendJson(401, failure(401, 'provider_unavailable').body);
    const size = Number(req.headers['content-length'] || 0);
    if (!Number.isInteger(size) || size < 1 || size > MAX_BODY || !String(req.headers['content-type'] || '').includes('application/json')) return sendJson(413, failure(413, 'audio_invalid').body);
    let data; try { data = JSON.parse((await readBounded(req, MAX_BODY)).toString('utf8')); } catch { return sendJson(400, failure(400, 'audio_invalid').body); }
    if (!data || typeof data !== 'object' || !MODEL_ALIASES.has(data.model) || (paidOnly && data.model === 'amadeus-local')) return sendJson(400, failure(400, 'audio_invalid').body);
    if (!VOICE_IDS.includes(data.voice)) return sendJson(400, failure(400, 'audio_invalid').body);
    if (typeof data.input !== 'string' || !data.input.trim() || data.input.length > MAX_TEXT) return sendJson(400, failure(400, 'audio_invalid').body);
    const format = data.response_format || 'opus'; if (!CLOUD_FORMATS.has(format)) return sendJson(400, failure(400, 'audio_invalid').body);
    const requestedEmotion = data.style === undefined || data.style === '' ? 'default' : data.style; if (typeof requestedEmotion !== 'string' || !EMOTIONS.has(requestedEmotion)) return sendJson(400, failure(400, 'audio_invalid').body);
    // Emotion controls are live (2026-10-30): Fish applies the emotion tag, the cloud fallback
    // gets it as an instruction. AMADEUS_TTS_EMOTIONS_ENABLED=false restores the old default-only policy.
    const emotion = emotionsEnabled ? requestedEmotion : 'default';
    if (data.language !== undefined && data.language !== 'ja') return sendJson(400, failure(400, 'audio_invalid').body);
    const requested = Number(req.headers['x-amadeus-deadline-ms']); const deadlineMs = Number.isFinite(requested) && requested > 0 ? Math.min(DEFAULT_DEADLINE_MS, requested) : DEFAULT_DEADLINE_MS; const deadlineAt = started + deadlineMs;
    let lastReason = 'provider_unavailable';
    const tts_trace = randomUUID();
    const attempts = [];
    const timing = { tts_trace, attempts };
    const sendAudio = (audio, format, provider, fallback) => {
      res.writeHead(200, { 'Content-Type': MIME_BY_FORMAT[format], 'Content-Length': audio.length,
        'X-Amadeus-TTS-Provider': provider, 'X-Amadeus-TTS-Trace': tts_trace,
        ...(fallback ? { 'X-Amadeus-TTS-Fallback': fallback } : {}) });
      res.end(audio);
    };
    const recordTtsMetric = (entry) => {
      const metric = { ...entry, ...timing, bridge_ms: elapsedMs(bridgeStart) };
      void Promise.resolve().then(() => writeMetric(metric)).catch(() => {});
    };
    // No top-level model on terminal errors. The morning report only matches
    // successful provider rows to synthesized clips.
    const recordFailure = reason => recordTtsMetric({ ts: Date.now(), ok: false, failure: metricFailure(reason) });
    // Each agent has its own cloud clone id. Without Okabe's id, keep his
    // request local-only so it can never fall back to Kurisu's voice.
    const cloudVoiceIdForRequest = data.voice === VOICE_ID ? cloudVoiceId
      : data.voice === OKABE_VOICE_ID ? okabeCloudVoiceId
      : data.voice === MAYURI_VOICE_ID ? mayuriCloudVoiceId
      : data.voice === MAYURI_V2_VOICE_ID ? mayuriV2CloudVoiceId
      : undefined;
    const kurisu = data.voice === VOICE_ID;
    const localOnly = kurisu && data.model === 'amadeus-local';
    const cloudModels = !cloudVoiceIdForRequest || localOnly ? []
      : kurisu && data.model === 'amadeus-paid' ? CLOUD_MODELS.slice(1) : defaultCloudModels;
    if (cloudModels.length > 0) {
      let releaseCloud;
      let primaryAttempted = false;
      let primaryFailedCategory = null;
      let primaryWasProbe = false;
      const queued = performance.now();
      try {
        releaseCloud = await cloudSemaphore.acquire(deadlineAt - RESERVE_MS);
        timing.cloud_queue_ms = elapsedMs(queued);
        for (let index = 0; index < cloudModels.length; index += 1) {
          const cloudModel = cloudModels[index];
          const gate = freeCloudCircuit.beginAttempt(cloudModel);
          if (!gate.allowed) {
            lastReason = gate.reason;
            continue;
          }
          if (cloudModel === CLOUD_MODEL) {
            primaryAttempted = true;
            primaryWasProbe = gate.isProbe;
          }
          const cloudStarted = Date.now();
          const modelBudgetMs = cloudModel === CLOUD_MODEL
            ? Math.min(freeCloudTimeoutMs, FREE_CLOUD_BUDGET_MS)
            : Math.min(paidCloudTimeoutMs, PAID_CLOUD_BUDGET_MS);
          const cloudDeadline = Math.min(deadlineAt - RESERVE_MS, cloudStarted + modelBudgetMs);
          if (cloudDeadline <= cloudStarted) {
            lastReason = 'deadline_exceeded';
            break;
          }
          const attempt = { model: cloudModel };
          attempts.push(attempt);
          const active = performance.now();
          try {
            const response = await fetchWithDeadline(fetchFn, endpoint, { method: 'POST', redirect: 'error', headers: { Authorization: `Bearer ${cloudKey}`, 'Content-Type': 'application/json' }, body: JSON.stringify(buildCloudRequest({ text: data.input, voiceId: cloudVoiceIdForRequest, format, emotion, model: cloudModel, speakerVoice: data.voice })) }, cloudDeadline);
            if (!response.ok) {
              if (![402, 408, 429, 500, 502, 503, 504].includes(response.status)) {
                attempt.elapsed_ms = elapsedMs(active);
                attempt.failure = 'cloud_request_failed';
                recordFailure(attempt.failure);
                return sendJson(502, failure(502, 'cloud_request_failed').body);
              }
              lastReason = response.status === 402 || response.status === 429 ? 'quota_or_rate_limit' : 'provider_unavailable';
              if (cloudModel === CLOUD_MODEL) primaryFailedCategory = lastReason;
            } else {
              const raw = await readBounded(response.body && typeof response.body.getReader === 'function' ? Readable.fromWeb(response.body) : response.body, MAX_AUDIO, cloudDeadline);
              attempt.request_ms = elapsedMs(active);
              attempt.upstream = fishTiming(response.headers?.get?.('x-amadeus-fish-ms'));
              const detected = detectAudioFormat(raw);
              if (!detected) throw Object.assign(new Error('audio_invalid'), { category: 'audio_invalid' });
              const processing = performance.now();
              const audio = await convertAudio(raw, detected, format, cloudDeadline, spawnFn, cloudGainDb, attempt);
              attempt.processing_ms = elapsedMs(processing);
              attempt.elapsed_ms = elapsedMs(active);
              if (cloudModel === CLOUD_MODEL) {
                freeCloudCircuit.recordSuccess(cloudModel);
                primaryWasProbe = false;
              } else if (primaryAttempted && primaryFailedCategory) {
                freeCloudCircuit.recordFallbackSucceeded({ primaryCategory: primaryFailedCategory, wasProbe: primaryWasProbe });
                primaryWasProbe = false;
              }
              sendAudio(audio, format, cloudModel, index > 0 ? 'cloud' : false);
              const fallback = index > 0 ? { fallback_reason: metricFailure(lastReason) } : {};
              recordTtsMetric({ ts: Date.now(), model: cloudModel, voice: data.voice, ok: true, synth_ms: Date.now() - cloudStarted, ...fallback });
              console.info(JSON.stringify({ run_id: runId, tts_trace, tts_provider: cloudModel, provider_ms: Date.now() - cloudStarted, ...fallback, final_status: 'success' }));
              return;
            }
          } catch (error) {
            lastReason = classifyCloudFailure(error).category;
            if (cloudModel === CLOUD_MODEL) primaryFailedCategory = lastReason;
          }
          attempt.elapsed_ms = elapsedMs(active);
          attempt.failure = metricFailure(lastReason);
          if (cloudModel === CLOUD_MODEL && primaryFailedCategory) {
            freeCloudCircuit.recordPrimaryFailure({ category: primaryFailedCategory, wasProbe: primaryWasProbe });
            primaryWasProbe = false;
          }
        }
      } catch (error) {
        lastReason = error?.category || 'busy';
      } finally {
        timing.cloud_queue_ms ??= elapsedMs(queued);
        freeCloudCircuit.releaseProbe(primaryWasProbe);
        if (releaseCloud) releaseCloud();
      }
    }
    if (localOnly || localFallbackEnabled) {
      const localStarted = Date.now();
      const localQueued = performance.now();
      let releaseLocal, localActive;
      try {
        releaseLocal = await localSemaphore.acquire(deadlineAt - RESERVE_MS);
        timing.local_queue_ms = elapsedMs(localQueued);
        const localActiveAt = Date.now();
        const localDeadline = Math.min(deadlineAt - RESERVE_MS, localActiveAt + Math.min(localTimeoutMs, LOCAL_BUDGET_MS));
        const active = localActive = performance.now();
        const upstream = { chunks: 0 };
        const attempt = { model: LOCAL_PROVIDER, upstream, audio_path: 'passthrough' };
        attempts.push(attempt);
        const response = await fetchWithDeadline(fetchFn, localEndpoint, { method: 'POST', redirect: 'error', headers: { Authorization: `Bearer ${localKey}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ model: 'amadeus-tts', voice: data.voice, input: data.input, response_format: format, style: emotion }) }, localDeadline);
        if (!response.ok || !response.body) throw Object.assign(new Error('provider_unavailable'), { category: 'provider_unavailable' });
        upstream.headers_ms = elapsedMs(active);
        const audio = await readBounded(typeof response.body.getReader === 'function' ? Readable.fromWeb(response.body) : response.body, MAX_AUDIO, localDeadline, () => {
          upstream.last_byte_ms = elapsedMs(active);
          upstream.first_byte_ms ??= upstream.last_byte_ms;
          upstream.chunks++;
        });
        upstream.end_ms = attempt.elapsed_ms = attempt.request_ms = elapsedMs(active);
        if (!validAudio(audio, format)) throw Object.assign(new Error('audio_invalid'), { category: 'audio_invalid' });
        sendAudio(audio, format, LOCAL_PROVIDER, localOnly ? false : 'local');
        const fallback = localOnly ? {} : { fallback_reason: metricFailure(lastReason) };
        recordTtsMetric({ ts: Date.now(), model: LOCAL_PROVIDER, voice: data.voice, ok: true, synth_ms: Date.now() - localStarted, ...fallback });
        console.info(JSON.stringify({ run_id: runId, tts_trace, tts_provider: LOCAL_PROVIDER, provider_ms: Date.now() - localStarted, ...fallback, final_status: 'success' }));
        return;
      } catch (error) {
        lastReason = error?.category === 'busy' ? 'busy' : (classifyLocalFailure(error).category || 'provider_unavailable');
        if (localActive !== undefined) {
          const attempt = attempts.at(-1);
          attempt.elapsed_ms = elapsedMs(localActive);
          attempt.failure = metricFailure(lastReason);
        }
      } finally {
        timing.local_queue_ms ??= elapsedMs(localQueued);
        if (releaseLocal) releaseLocal();
      }
    }
    recordFailure(lastReason);
    const status = lastReason === 'deadline_exceeded' || lastReason === 'provider_timeout' ? 504 : 503;
    sendJson(status, failure(status, lastReason).body); console.info(JSON.stringify({ run_id: runId, delivery_id: req.headers['x-amadeus-delivery-id'] || 'unknown', origin: req.headers['x-amadeus-origin'] || 'unknown', modality: 'voice', source: 'reply_envelope', tts_requested: true, deadline_ms: deadlineMs, final_status: 'failed', fallback_reason: lastReason }));
  });
}

if (process.argv[1]?.endsWith('/tts-bridge.mjs')) {
  const fs = await import('node:fs');
  const read = (key, name, options) => { const path = process.env[key]; if (!path) throw new Error(`${name}_file_required`); const stat = fs.lstatSync(path); if (!stat.isFile() || stat.isSymbolicLink() || (stat.mode & 0o077)) throw new Error(`${name}_file_unprotected`); return readProtected(path, name, options); };
  const stylePath = process.env.AMADEUS_TTS_STYLE_FILE; const style = stylePath ? JSON.parse(fs.readFileSync(stylePath, 'utf8')) : DEFAULT_STYLE;
  const okabeCloudVoiceId = process.env.AMADEUS_TTS_OKABE_FISH_VOICE_ID?.trim() || undefined;
  const mayuriCloudVoiceId = process.env.AMADEUS_TTS_MAYURI_FISH_VOICE_ID?.trim() || undefined;
  const mayuriV2CloudVoiceId = process.env.AMADEUS_TTS_MAYURI_V2_FISH_VOICE_ID?.trim() || undefined;
  const server = createTtsServer({ bridgeKey: read('AMADEUS_TTS_BRIDGE_KEY_FILE', 'tts_bridge_key', { min: 32 }), cloudKey: read('AMADEUS_TTS_ROUTER_API_KEY_FILE', 'tts_router_api_key', { min: 20 }), cloudVoiceId: read('AMADEUS_TTS_FISH_VOICE_ID_FILE', 'tts_fish_voice_id', { min: 32, max: 32 }), okabeCloudVoiceId, mayuriCloudVoiceId, mayuriV2CloudVoiceId, localKey: read('AMADEUS_TTS_LOCAL_KEY_FILE', 'tts_local_key', { min: 32 }), cloudUrl: process.env.AMADEUS_TTS_CLOUD_URL, localUrl: process.env.AMADEUS_TTS_LOCAL_URL || 'http://host.docker.internal:18794/v1/audio/speech', style, emotionsEnabled: process.env.AMADEUS_TTS_EMOTIONS_ENABLED !== 'false', paidOnly: true });
  const port = Number(process.env.AMADEUS_TTS_BRIDGE_PORT || DEFAULT_PORT); server.listen(port, '127.0.0.1', () => console.info(`tts bridge listening on container loopback port=${port}`));
}
