import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createTtsServer, buildCloudRequest, CLOUD_MODELS, LOCAL_PROVIDER } from './tts-bridge.mjs';

const key = 'k'.repeat(40), voice = 'a'.repeat(32);
assert.equal(buildCloudRequest({ text: 'ティーナって言うな。', voiceId: voice, format: 'mp3', emotion: 'angry' }).input, '[tsundere, slightly flustered and indignant, conversational volume] ティーナって言うな。');
assert.equal(buildCloudRequest({ text: '[angry] 違う！[tsk]', voiceId: voice, format: 'mp3', emotion: 'angry' }).input, '[tsundere, slightly flustered and indignant, conversational volume] 違う！');
assert.equal(buildCloudRequest({ text: '[excited] やった！', voiceId: voice, format: 'mp3', emotion: 'default' }).input, '[excited] やった！');
const audio = Buffer.concat([Buffer.from('ID3'), Buffer.alloc(100)]);
const requests = [];
let cloudStatus = 200;
const mockFetch = async (url, options) => {
  const body = JSON.parse(options.body);
  requests.push({ url: String(url), body });
  if (String(url).includes(':20128/')) return new Response(cloudStatus === 200 ? audio : '', { status: cloudStatus, headers: { 'content-type': 'audio/mpeg' } });
  return new Response(audio, { status: 200, headers: { 'content-type': 'audio/mpeg' } });
};
const server = createTtsServer({ bridgeKey: key, cloudKey: key, cloudVoiceId: voice, localKey: key, fetchFn: mockFetch });
server.listen(0, '127.0.0.1'); await once(server, 'listening');
const base = `http://127.0.0.1:${server.address().port}`;
const request = () => fetch(base + '/v1/audio/speech', { method: 'POST', headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' }, body: JSON.stringify({ model: 'amadeus-tts', voice: 'kurisu-v1', input: '短いテストです。', style: 'soft', response_format: 'mp3' }) });
try {
  let health = await (await fetch(base + '/healthz')).json();
  assert.deepEqual(health.fallbackOrder, [...CLOUD_MODELS, LOCAL_PROVIDER]);
  let result = await request(); assert.equal(result.status, 200); assert.equal(result.headers.get('x-amadeus-tts-provider'), CLOUD_MODELS[0]);
  assert.equal(requests.length, 1); assert.equal(requests[0].body.model, `fish-audio/s3-pro/${voice}`); assert.equal(requests[0].body.input, '[gentle] 短いテストです。');
  requests.length = 0; const expressive = await fetch(base + '/v1/audio/speech', { method: 'POST', headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' }, body: JSON.stringify({model:'amadeus-tts',voice:'kurisu-v1',input:'[delighted] こんにちは。',response_format:'mp3',style:'default'}) }); assert.equal(expressive.status, 200); assert.equal(requests[0].body.input, '[delighted] こんにちは。');
  requests.length = 0; cloudStatus = 402; result = await request();
  assert.equal(result.status, 200); assert.equal(result.headers.get('x-amadeus-tts-provider'), LOCAL_PROVIDER);
  assert.equal(requests.length, 2); assert.equal(requests[1].body.style, 'soft');
  requests.length = 0; cloudStatus = 429; result = await request(); assert.equal(result.headers.get('x-amadeus-tts-provider'), LOCAL_PROVIDER); assert.equal(requests.length, 2);
  requests.length = 0; cloudStatus = 401; result = await request(); assert.equal(result.status, 502); assert.equal(requests.length, 1);
  console.log('TTS routing checks passed');
} finally { server.close(); }
