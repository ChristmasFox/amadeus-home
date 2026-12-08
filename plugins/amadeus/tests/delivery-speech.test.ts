import test from 'node:test';
import assert from 'node:assert/strict';
import { createDeliverySpeech, normalizeSpeechTextForTts } from '../src/delivery-speech.js';
import { SPEAKER_VOICE_IDS } from '../src/speech-profile.js';

test('normalizeSpeechTextForTts converts frequent Chinese/English terms into Japanese kana', () => {
  assert.equal(
    normalizeSpeechTextForTts('Arthurと打工戦士と打工战士、凶真、猴、それにLabmem001。'),
    'アーサーとバイト戦士とバイト戦士、きょうま、さる、それにラボメンナンバーぜろぜろいち。',
  );
});

test('Okabe speech requests select the amadeus-tts-okabe model route while Kurisu keeps amadeus-tts', async () => {
  const originalFetch = globalThis.fetch;
  const requests: Array<{ model: string; voice: string }> = [];
  globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
    const parsed = JSON.parse(String(init?.body ?? '{}')) as { model: string; voice: string };
    requests.push({ model: parsed.model, voice: parsed.voice });
    return new Response(new Uint8Array(64).fill(1), {
      status: 200,
      headers: { 'content-type': 'audio/ogg' },
    });
  }) as typeof fetch;
  try {
    const api = {
      config: {
        tts: {
          providers: {
            openai: {
              baseUrl: 'http://9router:20128/v1',
              model: 'amadeus-tts',
              speakerVoice: SPEAKER_VOICE_IDS.kurisu,
              apiKey: 'test-key-1234567890',
            },
          },
        },
      },
    } as never;
    const speech = createDeliverySpeech(api);
    await speech({ text: '了解したわ。', emotion: 'default', deadlineAt: Date.now() + 10_000, speakerVoice: SPEAKER_VOICE_IDS.kurisu });
    await speech({ text: 'エル・プサイ・コングルゥ。', emotion: 'default', deadlineAt: Date.now() + 10_000, speakerVoice: SPEAKER_VOICE_IDS.okabe });
    await speech({ text: 'トゥットゥルー♪', emotion: 'default', deadlineAt: Date.now() + 10_000, speakerVoice: SPEAKER_VOICE_IDS.mayuri });
    assert.deepEqual(requests, [
      { model: 'amadeus-tts', voice: 'kurisu-v1' },
      { model: 'amadeus-tts-okabe', voice: 'Okabe-v1' },
      { model: 'amadeus-tts-mayuri', voice: 'Mayuri-v1' },
    ]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
