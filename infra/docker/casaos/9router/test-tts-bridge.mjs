import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createTtsServer, buildCloudRequest, convertAudio, applyOpusHeaderGain, CLOUD_GAIN_DB, CLOUD_MODELS, FREE_CLOUD_BUDGET_MS, PAID_CLOUD_BUDGET_MS, FREE_CLOUD_COOLDOWN_MS, LOCAL_PROVIDER } from './tts-bridge.mjs';

const key = 'k'.repeat(40), voice = 'a'.repeat(32);
assert.equal(buildCloudRequest({ text: 'ティーナって言うな。', voiceId: voice, format: 'mp3', emotion: 'angry' }).input, '[composed, proud, slightly indignant, clear articulation, firm ending, conversational volume, no shouting] ティーナって言うな。');
assert.equal(buildCloudRequest({ text: '[angry] 違う！[tsk]', voiceId: voice, format: 'mp3', emotion: 'angry' }).input, '[composed, proud, slightly indignant, clear articulation, firm ending, conversational volume, no shouting] 違う！');
assert.equal(buildCloudRequest({ text: '[excited] やった！', voiceId: voice, format: 'mp3', emotion: 'default' }).input, '[excited] やった！');
assert.equal(buildCloudRequest({ text: '[embarrassed] 模倣です。[flustered cough] [shouting] バカ岡部！', voiceId: voice, format: 'mp3', emotion: 'embarrassed' }).input, '[embarrassed] 模倣です。[flustered cough] [flustered, indignant, conversational volume] バカ岡部！');
assert.equal(buildCloudRequest({ text: '[shouting] やった！', voiceId: voice, format: 'mp3', emotion: 'default' }).input, '[emphatic, conversational volume] やった！');
assert.equal(buildCloudRequest({ text: '[loud screaming] ちょっと待って！', voiceId: voice, format: 'mp3', emotion: 'irritated' }).input, '[emphatic, conversational volume] ちょっと待って！');
assert.equal(buildCloudRequest({ text: '勝率は40％よ。', voiceId: voice, format: 'mp3', emotion: 'default' }).input, '勝率は40パーセントよ。');
const audio = Buffer.concat([Buffer.from('ID3'), Buffer.alloc(100)]);
assert.equal(CLOUD_GAIN_DB, -3);
// A real PCM WAV verifies the transform instead of assuming ffmpeg received a flag.
const pcm = Buffer.alloc(3200); for (let i = 0; i < pcm.length; i += 2) pcm.writeInt16LE(10000, i);
const wav = Buffer.alloc(44 + pcm.length); wav.write('RIFF'); wav.writeUInt32LE(wav.length - 8, 4); wav.write('WAVEfmt ', 8); wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22); wav.writeUInt32LE(16000, 24); wav.writeUInt32LE(32000, 28); wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34); wav.write('data', 36); wav.writeUInt32LE(pcm.length, 40); pcm.copy(wav, 44);
const adjusted = await convertAudio(wav, 'wav', 'wav', Date.now() + 10000, undefined, CLOUD_GAIN_DB);
const dataOffset = adjusted.indexOf(Buffer.from('data')) + 8;
assert.ok(dataOffset >= 8); assert.ok(Math.abs(adjusted.readInt16LE(dataOffset + 100) - 7079) < 10);
const requests = [];
const metrics = [];
const capture = entry => metrics.push(entry);
let cloudStatus = 200;
let cloudStatuses = null;
const mockFetch = async (url, options) => {
  const body = JSON.parse(options.body);
  requests.push({ url: String(url), body });
  if (String(url).includes(':20128/')) {
    const status = cloudStatuses ? (cloudStatuses.shift() ?? cloudStatus) : cloudStatus;
    return new Response(status === 200 ? audio : '', { status, headers: { 'content-type': 'audio/mpeg' } });
  }
  return new Response(audio, { status: 200, headers: { 'content-type': 'audio/mpeg' } });
};
const server = createTtsServer({ bridgeKey: key, cloudKey: key, cloudVoiceId: voice, localKey: key, fetchFn: mockFetch, cloudGainDb: 0, writeMetric: capture, paidCloudEnabled: true, localFallbackEnabled: true, freeCloudCooldownMs: 0 });
server.listen(0, '127.0.0.1'); await once(server, 'listening');
const base = `http://127.0.0.1:${server.address().port}`;
const request = (model = 'amadeus-tts') => fetch(base + '/v1/audio/speech', { method: 'POST', headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' }, body: JSON.stringify({ model, voice: 'kurisu-v1', input: '短いテストです。', style: 'soft', response_format: 'mp3' }) });
try {
  let health = await (await fetch(base + '/healthz')).json();
  assert.deepEqual(health.fallbackOrder, [...CLOUD_MODELS, LOCAL_PROVIDER]);
  assert.equal(health.freeCloudBudgetMs, 40_000);
  assert.equal(health.paidCloudBudgetMs, 15_000);
  assert.equal(FREE_CLOUD_BUDGET_MS, 40_000);
  assert.equal(PAID_CLOUD_BUDGET_MS, 15_000);
  assert.equal(FREE_CLOUD_COOLDOWN_MS, 180_000);
  let result = await request(); assert.equal(result.status, 200); assert.equal(result.headers.get('x-amadeus-tts-provider'), CLOUD_MODELS[0]);
  assert.equal(metrics.length, 1);
  assert.equal(metrics[0].tts_trace, result.headers.get('x-amadeus-tts-trace'));
  assert.equal(metrics[0].attempts[0].audio_path, 'passthrough');
  assert.equal(metrics[0].attempts[0].upstream, undefined);
  assert.equal(requests.length, 1); assert.equal(requests[0].body.model, `fish-audio/s3-pro-free/${voice}`); assert.equal(requests[0].body.input, '[slightly slower, softer clear voice, natural pause, earnest, no whisper, no overly sweet tone] 短いテストです。');
  requests.length = 0;
  result = await request('amadeus-paid');
  assert.equal(result.headers.get('x-amadeus-tts-provider'), CLOUD_MODELS[1]);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].body.model, `fish-audio/s3-pro/${voice}`);
  requests.length = 0;
  result = await request('amadeus-local');
  assert.equal(requests.length, 1);
  assert.equal(requests[0].body.model, 'amadeus-tts');
  assert.equal(requests[0].body.voice, 'kurisu-v1');
  assert.equal(result.headers.get('x-amadeus-tts-provider'), LOCAL_PROVIDER);
  assert.ok(metrics.at(-1).local_queue_ms >= 0);
  assert.ok(metrics.at(-1).attempts[0].upstream.first_byte_ms >= 0);
  assert.notEqual(metrics[0].tts_trace, metrics.at(-1).tts_trace);
  assert.equal(result.headers.has('x-amadeus-tts-fallback'), false);
  requests.length = 0; const expressive = await fetch(base + '/v1/audio/speech', { method: 'POST', headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' }, body: JSON.stringify({model:'amadeus-tts',voice:'kurisu-v1',input:'[delighted] こんにちは。',response_format:'mp3',style:'default'}) }); assert.equal(expressive.status, 200); assert.equal(requests[0].body.input, '[delighted] こんにちは。');
  requests.length = 0; cloudStatuses = [429, 200]; result = await request();
  assert.equal(result.status, 200); assert.equal(result.headers.get('x-amadeus-tts-provider'), CLOUD_MODELS[1]); assert.equal(result.headers.get('x-amadeus-tts-fallback'), 'cloud');
  assert.equal(requests.length, 2); assert.equal(requests[0].body.model, `fish-audio/s3-pro-free/${voice}`); assert.equal(requests[1].body.model, `fish-audio/s3-pro/${voice}`);
  cloudStatuses = null;
  requests.length = 0; cloudStatus = 402; result = await request();
  assert.equal(result.status, 200); assert.equal(result.headers.get('x-amadeus-tts-provider'), LOCAL_PROVIDER); assert.equal(result.headers.get('x-amadeus-tts-fallback'), 'local');
  assert.equal(requests.length, 3); assert.equal(requests[2].body.style, 'soft');
  requests.length = 0; cloudStatus = 429; result = await request(); assert.equal(result.headers.get('x-amadeus-tts-provider'), LOCAL_PROVIDER); assert.equal(requests.length, 3);
  requests.length = 0; cloudStatus = 401; result = await request(); assert.equal(result.status, 502); assert.equal(requests.length, 1);
  assert.equal(metrics.at(-1).ok, false);
  assert.equal(metrics.at(-1).model, undefined);
  assert.equal(metrics.at(-1).attempts[0].failure, 'cloud_request_failed');
  assert.ok(metrics.at(-1).bridge_ms >= metrics.at(-1).attempts[0].elapsed_ms);
  assert.ok(!JSON.stringify(metrics).includes(voice) && !JSON.stringify(metrics).includes(key));
  assert.ok(!JSON.stringify(metrics).includes('短いテスト'));
  console.log('TTS routing checks passed');
} finally { server.close(); }

const realGainServer = createTtsServer({ bridgeKey: key, cloudKey: key, cloudVoiceId: voice, localKey: key,
  writeMetric: capture,
  fetchFn: async () => new Response(wav, { status: 200, headers: { 'content-type': 'audio/wav', 'x-amadeus-fish-ms': '3,2,1,4,1' } }) });
realGainServer.listen(0, '127.0.0.1'); await once(realGainServer, 'listening');
try {
  const response = await fetch(`http://127.0.0.1:${realGainServer.address().port}/v1/audio/speech`, {
    method: 'POST', headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'amadeus-tts', voice: 'kurisu-v1', input: 'こんにちは。', response_format: 'wav' }),
  });
  assert.equal(response.status, 200);
  const result = Buffer.from(await response.arrayBuffer()); const offset = result.indexOf(Buffer.from('data')) + 8;
  assert.equal(metrics.at(-1).attempts[0].audio_path, 'ffmpeg');
  assert.ok(metrics.at(-1).attempts[0].processing_ms > 0);
  assert.equal(metrics.at(-1).attempts[0].upstream, undefined);
  assert.ok(offset >= 8); assert.ok(Math.abs(result.readInt16LE(offset + 100) - 7079) < 10);
} finally { realGainServer.close(); }

// Concurrency control: cloud caps at 2, local caps at 1, excess queues return 503 busy.
let cloudInFlight = 0, maxCloudInFlight = 0, localInFlight = 0, maxLocalInFlight = 0;
const concurrentMetrics = [];
const concServer = createTtsServer({
  writeMetric: metric => concurrentMetrics.push(metric),
  bridgeKey: key, cloudKey: key, cloudVoiceId: voice, localKey: key, cloudGainDb: 0,
  paidCloudEnabled: true, localFallbackEnabled: true,
  cloudConcurrency: 2, localConcurrency: 1, maxQueued: 1,
  fetchFn: async (url) => {
    if (String(url).includes(':20128/')) {
      cloudInFlight += 1; maxCloudInFlight = Math.max(maxCloudInFlight, cloudInFlight);
      await new Promise((r) => setTimeout(r, 40));
      cloudInFlight -= 1;
      return new Response('', { status: 429 });
    }
    localInFlight += 1; maxLocalInFlight = Math.max(maxLocalInFlight, localInFlight);
    await new Promise((r) => setTimeout(r, 80));
    localInFlight -= 1;
    return new Response(audio, { status: 200, headers: { 'content-type': 'audio/mpeg' } });
  },
});
concServer.listen(0, '127.0.0.1'); await once(concServer, 'listening');
try {
  const concBase = `http://127.0.0.1:${concServer.address().port}`;
  const reqs = Array.from({ length: 6 }, () => fetch(`${concBase}/v1/audio/speech`, {
    method: 'POST', headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'amadeus-tts', voice: 'kurisu-v1', input: 'テスト。', response_format: 'mp3' }),
  }));
  const results = await Promise.all(reqs);
  assert.equal(maxCloudInFlight, 2);
  assert.equal(maxLocalInFlight, 1);
  assert.ok(results.some((r) => r.status === 200));
  assert.ok(results.some((r) => r.status === 503));
  assert.equal(concurrentMetrics.length, results.length);
  assert.equal(new Set(concurrentMetrics.map(row => row.tts_trace)).size, results.length);
  assert.ok(concurrentMetrics.every(row => row.cloud_queue_ms >= 0 && row.local_queue_ms >= 0));
  assert.equal(concurrentMetrics.filter(row => !row.ok).length, results.filter(r => r.status === 503).length);
  console.log('TTS concurrency checks passed');
} finally { concServer.close(); }

const mayuriModels = [];
const mayuriServer = createTtsServer({
  bridgeKey: key,
  cloudKey: 'cloud-router-key-123456',
  cloudVoiceId: 'b56c50230c67421d8fd2d317c86f9ead',
  mayuriCloudVoiceId: '11111111111111111111111111111111',
  mayuriV2CloudVoiceId: '22222222222222222222222222222222',
  localKey: key,
  cloudGainDb: 0,
  cloudUrl: 'http://127.0.0.1:20128/v1/audio/speech',
  fetchFn: async (_url, init) => {
    const body = JSON.parse(init.body);
    mayuriModels.push(body);
    return new Response(audio, { status: 200, headers: { 'content-type': 'audio/mpeg' } });
  },
});
mayuriServer.listen(0, '127.0.0.1'); await once(mayuriServer, 'listening');
try {
  const mBase = `http://127.0.0.1:${mayuriServer.address().port}`;
  for (const voice of ['Mayuri-v1', 'Mayuri-v2']) {
    const r = await fetch(`${mBase}/v1/audio/speech`, {
      method: 'POST', headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'amadeus-tts', voice, style: 'soft', input: '[soft] トゥットゥルー♪', response_format: 'mp3' }),
    });
    assert.equal(r.status, 200);
  }
  const primaryCalls = mayuriModels.filter((m) => m.model.startsWith(`${CLOUD_MODELS[0]}/`));
  assert.equal(primaryCalls.length, 2);
  assert.equal(primaryCalls[0].model, `${CLOUD_MODELS[0]}/11111111111111111111111111111111`);
  assert.equal(primaryCalls[1].model, `${CLOUD_MODELS[0]}/22222222222222222222222222222222`);
  assert.match(primaryCalls[0].input, /^\[gentle bright Japanese anime acting/);
  assert.match(primaryCalls[1].input, /^\[gentle bright Japanese anime acting/);
  console.log('Mayuri V1/V2 voice routing checks passed');
} finally { mayuriServer.close(); }

// Lossless Ogg Opus header gain: opus -> opus applies -3 dB without invoking ffmpeg re-encode,
// and omitting response_format defaults to opus end-to-end.
const opusSample = await convertAudio(wav, 'wav', 'opus', Date.now() + 10000);
assert.equal(opusSample.subarray(0, 4).toString(), 'OggS');
let spawnCalled = false;
const gainAdjustedOpus = await convertAudio(opusSample, 'opus', 'opus', Date.now() + 10000, () => {
  spawnCalled = true;
  throw new Error('should_not_reencode_opus');
}, CLOUD_GAIN_DB);
assert.equal(spawnCalled, false);
assert.equal(gainAdjustedOpus.subarray(0, 4).toString(), 'OggS');
assert.notEqual(Buffer.compare(opusSample, gainAdjustedOpus), 0);
const opusHeadIdx = gainAdjustedOpus.indexOf(Buffer.from('OpusHead'));
assert.ok(opusHeadIdx > 0);
assert.equal(gainAdjustedOpus.readInt16LE(opusHeadIdx + 16), Math.round(CLOUD_GAIN_DB * 256));
assert.equal(applyOpusHeaderGain(Buffer.from('not-ogg'), -3), null);

const opusDefaultReqs = [];
const opusDefaultServer = createTtsServer({
  bridgeKey: key, cloudKey: key, cloudVoiceId: voice, localKey: key,
  writeMetric: entry => { capture(entry); throw new Error('unwritable metrics'); },
  fetchFn: async (_url, init) => {
    opusDefaultReqs.push(JSON.parse(init.body));
    return new Response(opusSample, { status: 200, headers: { 'content-type': 'audio/ogg', 'x-amadeus-fish-ms': '12.1,13,30,31,5,20' } });
  },
  spawnFn: () => { throw new Error('should_not_reencode_opus_default'); },
});
opusDefaultServer.listen(0, '127.0.0.1'); await once(opusDefaultServer, 'listening');
try {
  const res = await fetch(`http://127.0.0.1:${opusDefaultServer.address().port}/v1/audio/speech`, {
    method: 'POST', headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'amadeus-tts', voice: 'kurisu-v1', input: 'こんにちは。' }),
  });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'audio/ogg');
  assert.equal(opusDefaultReqs[0].response_format, 'opus');
  const out = Buffer.from(await res.arrayBuffer());
  assert.deepEqual(out, gainAdjustedOpus);
  const measurement = metrics.at(-1);
  assert.equal(measurement.tts_trace, res.headers.get('x-amadeus-tts-trace'));
  assert.equal(measurement.attempts.length, 1);
  assert.equal(measurement.attempts[0].audio_path, 'opus_gain');
  assert.ok(measurement.attempts[0].processing_ms >= 0);
  assert.ok(measurement.cloud_queue_ms >= 0);
  assert.deepEqual(measurement.attempts[0].upstream, { headers_ms: 12.1, first_byte_ms: 13, last_byte_ms: 30, end_ms: 31, chunks: 5, first_kib_ms: 20 });
  assert.equal(out.subarray(0, 4).toString(), 'OggS');
  console.log('Opus lossless gain and default format checks passed');
} finally { opusDefaultServer.close(); }

// Free-tier cooldown circuit breaker:
// 1) A primary timeout with paid fallback immediately opens cooldown (5m -> 10m -> 15m cap).
// 2) While cooldown is open, requests skip s3-pro-free and go straight to s3-pro.
// 3) After cooldown expires, one half-open probe tests s3-pro-free while concurrent calls skip it.
// 4) When the probe succeeds, normal free-first routing resumes cleanly.
let clock = 1_000_000;
const cbCalls = [];
let cbMode = 'timeout_free';
let releaseSlowProbe;
const cbServer = createTtsServer({
  writeMetric: capture,
  bridgeKey: key, cloudKey: key, cloudVoiceId: voice, localKey: key, cloudGainDb: 0,
  paidCloudEnabled: true, localFallbackEnabled: true,
  cloudTimeoutMs: 60, nowFn: () => clock, freeCloudCooldownMs: 300_000, freeCloudMaxCooldownMs: 900_000,
  fetchFn: async (_url, init) => {
    const body = JSON.parse(init.body);
    cbCalls.push(body.model);
    const isFree = body.model.startsWith(`${CLOUD_MODELS[0]}/`);
    if (isFree && cbMode === 'timeout_free') {
      await new Promise((_resolve, reject) => {
        init.signal?.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
      });
    }
    if (isFree && cbMode === 'fail_502') {
      return new Response('<html>502</html>', { status: 502 });
    }
    if (isFree && cbMode === 'slow_probe_ok') {
      await new Promise((resolve) => { releaseSlowProbe = resolve; });
      return new Response(audio, { status: 200, headers: { 'content-type': 'audio/mpeg' } });
    }
    return new Response(audio, { status: 200, headers: { 'content-type': 'audio/mpeg' } });
  },
});
cbServer.listen(0, '127.0.0.1'); await once(cbServer, 'listening');
const cbBase = `http://127.0.0.1:${cbServer.address().port}`;
const cbReq = () => fetch(`${cbBase}/v1/audio/speech`, {
  method: 'POST', headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
  body: JSON.stringify({ model: 'amadeus-tts', voice: 'kurisu-v1', input: 'テスト。', response_format: 'mp3' }),
});
try {
  // 1st request: free times out -> paid succeeds -> 5m cooldown opens immediately.
  let r = await cbReq();
  assert.equal(r.status, 200);
  assert.equal(r.headers.get('x-amadeus-tts-provider'), CLOUD_MODELS[1]);
  assert.deepEqual(cbCalls, [`${CLOUD_MODELS[0]}/${voice}`, `${CLOUD_MODELS[1]}/${voice}`]);
  const timeout = metrics.at(-1);
  assert.equal(timeout.attempts.length, 2);
  assert.equal(timeout.attempts[0].failure, 'provider_timeout');
  assert.equal(timeout.attempts[1].model, CLOUD_MODELS[1]);
  assert.ok(timeout.bridge_ms >= timeout.attempts[0].elapsed_ms);
  assert.ok(timeout.attempts[0].elapsed_ms > 0);
  let health = await (await fetch(`${cbBase}/healthz`)).json();
  assert.equal(health.freeCloudCircuit.open, true);
  assert.equal(health.freeCloudCircuit.cooldownRemainingMs, 300_000);
  assert.equal(health.freeCloudCircuit.cooldownStep, 1);

  // During cooldown: request skips free entirely and hits paid directly.
  cbCalls.length = 0;
  clock += 60_000;
  r = await cbReq();
  assert.equal(r.status, 200);
  assert.equal(r.headers.get('x-amadeus-tts-provider'), CLOUD_MODELS[1]);
  assert.equal(r.headers.get('x-amadeus-tts-fallback'), 'cloud');
  assert.deepEqual(cbCalls, [`${CLOUD_MODELS[1]}/${voice}`]);
  assert.equal(metrics.at(-1).attempts.length, 1);
  assert.equal(metrics.at(-1).fallback_reason, 'primary_cooldown');

  // After 5m expires: half-open probe fails with 502 -> backs off to 10m (600s).
  cbCalls.length = 0;
  clock += 240_001;
  cbMode = 'fail_502';
  r = await cbReq();
  assert.equal(r.status, 200);
  assert.equal(r.headers.get('x-amadeus-tts-provider'), CLOUD_MODELS[1]);
  assert.deepEqual(cbCalls, [`${CLOUD_MODELS[0]}/${voice}`, `${CLOUD_MODELS[1]}/${voice}`]);
  health = await (await fetch(`${cbBase}/healthz`)).json();
  assert.equal(health.freeCloudCircuit.open, true);
  assert.equal(health.freeCloudCircuit.cooldownRemainingMs, 600_000);
  assert.equal(health.freeCloudCircuit.cooldownStep, 2);

  // After 10m expires: only ONE concurrent request probes free; the sibling skips straight to paid.
  cbCalls.length = 0;
  clock += 600_001;
  cbMode = 'slow_probe_ok';
  const p1 = cbReq();
  while (!releaseSlowProbe) await new Promise((resolve) => setTimeout(resolve, 5));
  const p2 = cbReq();
  const r2 = await p2;
  assert.equal(r2.status, 200);
  assert.equal(r2.headers.get('x-amadeus-tts-provider'), CLOUD_MODELS[1]);
  releaseSlowProbe();
  const r1 = await p1;
  assert.equal(r1.status, 200);
  assert.equal(r1.headers.get('x-amadeus-tts-provider'), CLOUD_MODELS[0]);
  assert.equal(r1.headers.get('x-amadeus-tts-fallback'), null);

  // After successful probe, circuit resets and subsequent requests use free first again.
  cbCalls.length = 0;
  cbMode = 'ok';
  r = await cbReq();
  assert.equal(r.status, 200);
  assert.equal(r.headers.get('x-amadeus-tts-provider'), CLOUD_MODELS[0]);
  assert.deepEqual(cbCalls, [`${CLOUD_MODELS[0]}/${voice}`]);
  health = await (await fetch(`${cbBase}/healthz`)).json();
  assert.equal(health.freeCloudCircuit.open, false);
  assert.equal(health.freeCloudCircuit.cooldownStep, 0);
  assert.equal(health.freeCloudCircuit.consecutiveFailures, 0);
  console.log('TTS free-cloud cooldown circuit breaker checks passed');
} finally { cbServer.close(); }

// Split cloud budgets: free tier gets a longer window than paid tier.
const budgetServer = createTtsServer({
  writeMetric: capture,
  bridgeKey: key, cloudKey: key, cloudVoiceId: voice, localKey: key, cloudGainDb: 0,
  paidCloudEnabled: true, localFallbackEnabled: true,
  freeCloudTimeoutMs: 140, paidCloudTimeoutMs: 40,
  fetchFn: async (url, init) => {
    if (!String(url).includes(':20128/')) {
      return new Response(audio, { status: 200, headers: { 'content-type': 'audio/mpeg' } });
    }
    await new Promise((resolve, reject) => {
      const timer = setTimeout(resolve, 80);
      init.signal?.addEventListener('abort', () => {
        clearTimeout(timer);
        reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
      });
    });
    return new Response(audio, { status: 200, headers: { 'content-type': 'audio/mpeg' } });
  },
});
budgetServer.listen(0, '127.0.0.1'); await once(budgetServer, 'listening');
const budgetBase = `http://127.0.0.1:${budgetServer.address().port}`;
try {
  const freeOk = await fetch(`${budgetBase}/v1/audio/speech`, {
    method: 'POST', headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'amadeus-tts', voice: 'kurisu-v1', input: 'テスト。', response_format: 'mp3' }),
  });
  assert.equal(freeOk.status, 200);
  assert.equal(freeOk.headers.get('x-amadeus-tts-provider'), CLOUD_MODELS[0]);

  const paidTimeout = await fetch(`${budgetBase}/v1/audio/speech`, {
    method: 'POST', headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'amadeus-paid', voice: 'kurisu-v1', input: 'テスト。', response_format: 'mp3' }),
  });
  assert.equal(paidTimeout.status, 200);
  assert.equal(paidTimeout.headers.get('x-amadeus-tts-provider'), LOCAL_PROVIDER);
  assert.equal(metrics.at(-1).attempts[0].model, CLOUD_MODELS[1]);
  assert.equal(metrics.at(-1).attempts[0].failure, 'provider_timeout');
  console.log('TTS split cloud budget checks passed');
} finally { budgetServer.close(); }

// Default mode: free-only (skip paid s3-pro and local MLX fallback) + 3-minute circuit breaker.
let defaultClock = 5_000_000;
const defaultCalls = [];
let defaultMode = 'timeout';
const defaultServer = createTtsServer({
  writeMetric: capture,
  bridgeKey: key, cloudKey: key, cloudVoiceId: voice, localKey: key, cloudGainDb: 0,
  cloudTimeoutMs: 50, nowFn: () => defaultClock,
  fetchFn: async (url, init) => {
    const body = JSON.parse(init.body);
    defaultCalls.push({ url: String(url), model: body.model });
    if (defaultMode === 'timeout') {
      await new Promise((_resolve, reject) => {
        init.signal?.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
      });
    }
    return new Response(audio, { status: 200, headers: { 'content-type': 'audio/mpeg' } });
  },
});
defaultServer.listen(0, '127.0.0.1'); await once(defaultServer, 'listening');
const defaultBase = `http://127.0.0.1:${defaultServer.address().port}`;
const defaultReq = () => fetch(`${defaultBase}/v1/audio/speech`, {
  method: 'POST', headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
  body: JSON.stringify({ model: 'amadeus-tts', voice: 'kurisu-v1', input: 'テスト。', response_format: 'mp3' }),
});
try {
  let health = await (await fetch(`${defaultBase}/healthz`)).json();
  assert.deepEqual(health.fallbackOrder, [CLOUD_MODELS[0]]);
  assert.equal(health.paidCloudEnabled, false);
  assert.equal(health.localFallbackEnabled, false);
  assert.equal(health.freeCloudCooldownMs, 180_000);

  // 1st timeout: returns 504 directly without calling paid or local; circuit still closed.
  let r = await defaultReq();
  assert.equal(r.status, 504);
  assert.deepEqual(defaultCalls.map(c => c.model), [`${CLOUD_MODELS[0]}/${voice}`]);
  health = await (await fetch(`${defaultBase}/healthz`)).json();
  assert.equal(health.freeCloudCircuit.open, false);
  assert.equal(health.freeCloudCircuit.consecutiveFailures, 1);

  // 2nd consecutive timeout: returns 504 and opens 3-minute circuit.
  defaultCalls.length = 0;
  r = await defaultReq();
  assert.equal(r.status, 504);
  assert.deepEqual(defaultCalls.map(c => c.model), [`${CLOUD_MODELS[0]}/${voice}`]);
  health = await (await fetch(`${defaultBase}/healthz`)).json();
  assert.equal(health.freeCloudCircuit.open, true);
  assert.equal(health.freeCloudCircuit.cooldownRemainingMs, 180_000);

  // During 3-minute cooldown: fails fast (503 primary_cooldown) with zero upstream calls.
  defaultCalls.length = 0;
  defaultClock += 60_000;
  r = await defaultReq();
  assert.equal(r.status, 503);
  assert.equal((await r.json()).error.type, 'primary_cooldown');
  assert.equal(defaultCalls.length, 0);

  // After 3 minutes: half-open probe runs and recovers cleanly when upstream succeeds.
  defaultClock += 120_001;
  defaultMode = 'ok';
  r = await defaultReq();
  assert.equal(r.status, 200);
  assert.equal(r.headers.get('x-amadeus-tts-provider'), CLOUD_MODELS[0]);
  assert.deepEqual(defaultCalls.map(c => c.model), [`${CLOUD_MODELS[0]}/${voice}`]);
  health = await (await fetch(`${defaultBase}/healthz`)).json();
  assert.equal(health.freeCloudCircuit.open, false);
  assert.equal(health.freeCloudCircuit.consecutiveFailures, 0);
  console.log('TTS default free-only + 3-minute circuit breaker checks passed');
} finally { defaultServer.close(); }

const paidCalls = [];
const paidServer = createTtsServer({
  bridgeKey: key, cloudKey: key, cloudVoiceId: voice, localKey: key,
  paidOnly: true, localFallbackEnabled: true, writeMetric: capture,
  fetchFn: async (_, options) => {
    paidCalls.push(JSON.parse(options.body).model);
    return new Response(null, { status: 429 });
  },
});
paidServer.listen(0, '127.0.0.1');
await once(paidServer, 'listening');
try {
  const base = 'http://127.0.0.1:' + paidServer.address().port;
  const health = await (await fetch(base + '/healthz')).json();
  assert.deepEqual(health.fallbackOrder, ['fish-audio/s3-pro']);
  assert.equal(health.localFallbackEnabled, false);
  for (const model of ['amadeus-tts', 'qwen3-tts-1.7b', 'amadeus-local']) {
    const response = await fetch(base + '/v1/audio/speech', {
      method: 'POST', headers: { authorization: 'Bearer ' + key, 'content-type': 'application/json' },
      body: JSON.stringify({ model, voice: 'kurisu-v1', input: 'テスト。', response_format: 'mp3' }),
    });
    assert.equal(response.ok, false);
  }
  assert.deepEqual(paidCalls, Array(2).fill('fish-audio/s3-pro/' + voice));
} finally { paidServer.close(); }
