#!/usr/bin/env node
import assert from 'node:assert/strict';
import { patchSource, MARKER } from './patch-fish-audio-opus.mjs';

const sample = [
  'const d={Buffer};async function h(response,format){return{base64:Buffer.from(await response.arrayBuffer()).toString("base64"),format}}',
  'async function i(response){throw Error("upstream_status_"+response.status)}',
  'async function selfhosted(){const e="opus",i=await fetch();let j=await i.arrayBuffer();return{base64:d.Buffer.from(j).toString("base64"),format:e}}',
  'const W={"fish-audio":async function({baseUrl:a,apiKey:b,text:c,modelId:d,voiceId:e}){let f=await fetch(a,{method:"POST",headers:{"Content-Type":"application/json",Authorization:`Bearer ${b}`,model:d||"s2.1-pro-free"},body:JSON.stringify({text:c,format:"mp3",...e?{reference_id:e}:{}})});return f.ok||await i(f),h(f,"mp3")}};',
  'async function ak(a,b,d,e,f){let h={baseUrl:"https://api.fish.audio/v1/tts"},i=W[a],k=e?.apiKey,n="s3-pro-free",o="abc";return i({baseUrl:h.baseUrl,apiKey:k,text:b,modelId:n,voiceId:o})}',
  'function am(a,b,c){return{response:new Response(Buffer.from(a,"base64"),{headers:{"Content-Type":`audio/${b}`}})}}',
  'async function an({provider:a,model:b,input:c,credentials:d,responseFormat:g="mp3",language:h,style:i,options:j}){if(a==="selfhosted-tts"){let a=await selfhosted();return am(a.base64,a.format,g)}let l=await ak(a,c.trim(),b,d,j);return am(l.base64,l.format,g)}',
].join('');

const patched = patchSource(sample);
assert.ok(patched.includes(MARKER));
assert.ok(patched.includes('opus_bitrate:64000'));
assert.ok(patched.includes('responseFormat:g="opus"'));
assert.ok(patched.includes('ak(a,c.trim(),b,d,j,g)'));
assert.ok(patched.includes('"opus"===b?"audio/ogg":`audio/${b}`'));
assert.equal(patchSource(patched), patched);
assert.throws(() => patchSource('unrelated bundle'), /fish_audio_handler_anchor_missing/);
assert.throws(() => patchSource(sample.replace('let j=await', 'let j = await')), /selfhosted_trace_anchor_drift/);

// Execute the injected code against a controllable body. A header or empty
// chunk must not count as audio, and the assembled payload must be identical.
const makeDispatch = new Function('fetch', 'performance', patched + ';return an');
const fish = { provider: 'fish-audio', input: 'fixture', credentials: { apiKey: 'fixture' } };
const trace = '15710022-6e5f-4b52-9011-b5d8777650dd';
const payload = Buffer.alloc(2048, 17);
let fetches = 0;
const dispatch = makeDispatch(async (_url, init) => {
  fetches++;
  assert.deepEqual(JSON.parse(init.body), { text: 'fixture', format: 'opus', opus_bitrate: 64000, reference_id: 'abc' });
  return new Response(new ReadableStream({ start(controller) {
    controller.enqueue(new Uint8Array(0));
    controller.enqueue(payload.subarray(0, 8));
    controller.enqueue(payload.subarray(8));
    controller.close();
  } }));
}, { now: () => times.shift() });
const times = [100, 110, 130, 160, 165];
const { response } = await dispatch(fish);
assert.equal(fetches, 1);
assert.equal(response.headers.get('x-amadeus-fish-ms'), '10,30,60,65,2,60');
assert.equal(response.headers.get('content-type'), 'audio/ogg');
assert.deepEqual(Buffer.from(await response.arrayBuffer()), payload);
const errorDispatch = makeDispatch(async () => new Response(null, { status: 429 }), performance);
await assert.rejects(errorDispatch(fish), /upstream_status_429/);
const broken = makeDispatch(async () => new Response(new ReadableStream({
  start(controller) { controller.error(new Error('fixture_body_interrupted')); },
})), performance);
await assert.rejects(broken(fish), /fixture_body_interrupted/);

for (const value of [trace, 'unexpected_header', undefined]) {
  const through = makeDispatch(async () => new Response(payload, {
    headers: value ? { 'x-amadeus-tts-trace': value } : {},
  }), performance);
  const { response } = await through({ provider: 'selfhosted-tts' });
  assert.equal(response.headers.get('x-amadeus-tts-trace'), value === trace ? trace : null);
  assert.equal(response.headers.has('x-amadeus-fish-ms'), false);
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), payload);
}
console.log('TEST_FISH_AUDIO_OPUS=pass');
