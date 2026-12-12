#!/usr/bin/env node
import assert from 'node:assert/strict';
import { patchSource, MARKER } from './patch-fish-audio-opus.mjs';

const sample = [
  'const W={"fish-audio":async function({baseUrl:a,apiKey:b,text:c,modelId:d,voiceId:e}){let f=await fetch(a,{method:"POST",headers:{"Content-Type":"application/json",Authorization:`Bearer ${b}`,model:d||"s2.1-pro-free"},body:JSON.stringify({text:c,format:"mp3",...e?{reference_id:e}:{}})});return f.ok||await i(f),h(f,"mp3")}};',
  'async function ak(a,b,d,e,f){let h={baseUrl:"https://api.fish.audio/v1/tts"},k=e?.apiKey,n="s3-pro-free",o="abc";return i({baseUrl:h.baseUrl,apiKey:k,text:b,modelId:n,voiceId:o})}',
  'function am(a,b,c){return{headers:{"Content-Type":`audio/${b}`}}}',
  'async function an({provider:a,model:b,input:c,credentials:d,responseFormat:g="mp3",language:h,style:i,options:j}){let l=await ak(a,c.trim(),b,d,j);return am(l.base64,l.format,g)}',
].join('');

const patched = patchSource(sample);
assert.ok(patched.includes(MARKER));
assert.ok(patched.includes('opus_bitrate:64000'));
assert.ok(patched.includes('responseFormat:g="opus"'));
assert.ok(patched.includes('ak(a,c.trim(),b,d,j,g)'));
assert.ok(patched.includes('"opus"===b?"audio/ogg":`audio/${b}`'));
assert.equal(patchSource(patched), patched);
assert.throws(() => patchSource('unrelated bundle'), /fish_audio_handler_anchor_missing/);
console.log('TEST_FISH_AUDIO_OPUS=pass');
