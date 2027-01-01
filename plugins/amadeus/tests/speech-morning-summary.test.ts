import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { renderSpeechMorningSummary } from '../src/capabilities/homelab/register.js';

test('renderSpeechMorningSummary resolves underlying provider models from tts-metrics.jsonl', () => {
  const dir = mkdtempSync(join(tmpdir(), 'speech-summary-'));
  try {
    const now = 1_796_529_000_000;
    const speechPath = join(dir, 'speech-metrics.jsonl');
    const ttsPath = join(dir, 'tts-metrics.jsonl');
    writeFileSync(speechPath, [
      JSON.stringify({ ts: now - 5_000, model: 'amadeus-tts-mayuri', voice: 'Mayuri-v1', ok: true, audio_ms: 10_000, synth_ms: 6_700 }),
      JSON.stringify({ ts: now - 4_000, model: 'amadeus-tts', voice: 'kurisu-v1', ok: true, audio_ms: 12_000, synth_ms: 11_400 }),
      JSON.stringify({ ts: now - 3_000, model: 'amadeus-tts-okabe', voice: 'Okabe-v1', ok: true, audio_ms: 8_000, synth_ms: 15_000 }),
    ].join('\n'), 'utf8');
    writeFileSync(ttsPath, [
      JSON.stringify({ ts: now - 5_080, model: 'fish-audio/s3-pro-free', voice: 'Mayuri-v1', ok: true, synth_ms: 6_690 }),
      JSON.stringify({ ts: now - 4_070, model: 'fish-audio/s3-pro-free', voice: 'kurisu-v1', ok: true, synth_ms: 11_350 }),
      JSON.stringify({ ts: now - 3_060, model: 'fish-s2-pro-mlx', voice: 'Okabe-v1', ok: true, synth_ms: 14_950 }),
    ].join('\n'), 'utf8');

    const text = renderSpeechMorningSummary(now, speechPath, ttsPath);
    assert.match(text, /平均耗时：云端 9\.1s · 本地 15\.0s/u);
    assert.match(text, /• fish-audio\/s3-pro-free：2 次（成功 2 \/ 失败 0 · 100\.0% · 语音 22 秒）/u);
    assert.match(text, /• fish-s2-pro-mlx：1 次（成功 1 \/ 失败 0 · 100\.0% · 语音 8 秒）/u);
    assert.doesNotMatch(text, /amadeus-tts/u);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
