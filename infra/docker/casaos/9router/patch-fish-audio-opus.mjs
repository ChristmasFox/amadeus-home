#!/usr/bin/env node
// 9Router 0.6.2 hardcodes Fish Audio TTS to format:"mp3" and drops
// responseFormat before calling generic FORMAT_HANDLERS. Patch the pinned
// bundle so Fish Audio supports opus (64 kbps) / wav / mp3 / pcm end-to-end
// and defaults the generic TTS route to opus. Fail closed on drift.
import { chmod, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

export const MARKER = 'amadeus-9router-fish-audio-opus-v2';
const OPUS_MARKER = 'amadeus-9router-fish-audio-opus-v1';
const VERSION = '0.6.2';
const SIGNATURE = '"fish-audio":async function(';

async function filesUnder(root) {
  const output = [];
  async function walk(dir) {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) await walk(path);
      else if (entry.isFile() && path.endsWith('.js')) output.push(path);
    }
  }
  await walk(root);
  return output;
}

function replaceOnce(source, before, after, errorCode) {
  if (source.split(before).length - 1 !== 1) throw new Error(errorCode);
  return source.replace(before, after);
}

function patchOpus(source) {
  if (source.includes(OPUS_MARKER)) return source;
  if (!source.includes(SIGNATURE)) throw new Error('fish_audio_handler_anchor_missing');

  let result = replaceOnce(
    source,
    '"fish-audio":async function({baseUrl:a,apiKey:b,text:c,modelId:d,voiceId:e}){let f=await fetch(a,{method:"POST",headers:{"Content-Type":"application/json",Authorization:`Bearer ${b}`,model:d||"s2.1-pro-free"},body:JSON.stringify({text:c,format:"mp3",...e?{reference_id:e}:{}})});return f.ok||await i(f),h(f,"mp3")}',
    '"fish-audio":async function({baseUrl:a,apiKey:b,text:c,modelId:d,voiceId:e,responseFormat:g}){let r=["mp3","wav","opus","pcm"].includes(g)?g:"opus",f=await fetch(a,{method:"POST",headers:{"Content-Type":"application/json",Authorization:`Bearer ${b}`,model:d||"s2.1-pro-free"},body:JSON.stringify({text:c,format:r,..."opus"===r?{opus_bitrate:64000}:{},...e?{reference_id:e}:{}})});return f.ok||await i(f),h(f,r)}',
    'fish_audio_body_anchor_drift',
  );

  result = replaceOnce(
    result,
    'async function ak(a,b,d,e,f){',
    'async function ak(a,b,d,e,f,p){',
    'tts_via_config_signature_drift',
  );

  result = replaceOnce(
    result,
    'return i({baseUrl:h.baseUrl,apiKey:k,text:b,modelId:n,voiceId:o})}',
    'return i({baseUrl:h.baseUrl,apiKey:k,text:b,modelId:n,voiceId:o,responseFormat:p})}',
    'tts_via_config_call_drift',
  );

  result = replaceOnce(
    result,
    '"Content-Type":`audio/${b}`',
    '"Content-Type":"opus"===b?"audio/ogg":`audio/${b}`',
    'tts_content_type_anchor_drift',
  );

  result = replaceOnce(
    result,
    'async function an({provider:a,model:b,input:c,credentials:d,responseFormat:g="mp3",language:h,style:i,options:j}){',
    'async function an({provider:a,model:b,input:c,credentials:d,responseFormat:g="opus",language:h,style:i,options:j}){',
    'tts_dispatch_default_format_drift',
  );

  result = replaceOnce(
    result,
    'let l=await ak(a,c.trim(),b,d,j);',
    'let l=await ak(a,c.trim(),b,d,j,g);',
    'tts_dispatch_call_drift',
  );

  return result;
}

// Injected into the pinned server bundle. Keep the original full-body reader
// and format validation. Observe nonempty chunks without cloning the stream.
async function timedFish(response, format, readAudio, start) {
  if (!response.body?.pipeThrough) return readAudio(response, format);
  const elapsed = () => Math.round((performance.now() - start) * 1000) / 1000;
  const headers = elapsed();
  let first, last, end, firstKiB, chunks = 0, bytes = 0;
  const body = response.body.pipeThrough(new TransformStream({
    transform(chunk, controller) {
      if (chunk.byteLength) {
        last = elapsed();
        first ??= last;
        chunks++;
        bytes += chunk.byteLength;
        // The first chunk may contain just the Ogg container headers.
        if (bytes >= 1024) firstKiB ??= last;
      }
      controller.enqueue(chunk);
    },
    flush() { end = elapsed(); },
  }));
  const result = await readAudio(new Response(body, { headers: response.headers }), format);
  if (chunks) result.fishMs = [headers, first, last, end, chunks, firstKiB].filter(v => v !== undefined).join(',');
  return result;
}

// Only the inner Fish response carries the timing vector. Only the outer
// self-hosted response forwards the bridge's random, per-request UUID.
function audioHeaders(result, audio) {
  if (audio.fishMs) result.response.headers.set('x-amadeus-fish-ms', audio.fishMs);
  if (/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(audio.ttsTrace)) {
    result.response.headers.set('x-amadeus-tts-trace', audio.ttsTrace);
  }
  return result;
}

export function patchSource(source) {
  if (source.includes(MARKER)) return source;
  let result = patchOpus(source);
  result = replaceOnce(result, 'includes(g)?g:"opus",f=await fetch(a,',
    'includes(g)?g:"opus",started=performance.now(),f=await fetch(a,', 'fish_fetch_anchor_drift');
  result = replaceOnce(result, 'return f.ok||await i(f),h(f,r)}',
    `return f.ok||await i(f),(${timedFish.toString()})(f,r,h,started)}`, 'fish_reader_anchor_drift');
  result = replaceOnce(result, 'let j=await i.arrayBuffer();return{base64:d.Buffer.from(j).toString("base64"),format:e}',
    'let j=await i.arrayBuffer();return{base64:d.Buffer.from(j).toString("base64"),format:e,ttsTrace:i.headers.get("x-amadeus-tts-trace")}',
    'selfhosted_trace_anchor_drift');
  result = replaceOnce(result, 'function am(a,b,c){',
    `${audioHeaders.toString()}\nfunction am(a,b,c){`, 'tts_response_anchor_drift');
  for (const id of ['a', 'l']) {
    const call = `am(${id}.base64,${id}.format,g)`;
    result = replaceOnce(result, 'return ' + call, `return audioHeaders(${call},${id})`, 'tts_response_call_drift');
  }
  return `/* ${MARKER} package=${VERSION} */\n${result}`;
}

async function main() {
  const root = process.argv[process.argv.indexOf('--root') + 1];
  if (!root) throw new Error('usage: patch-fish-audio-opus.mjs --root PATH');
  const packageJson = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
  if (packageJson.version !== VERSION) throw new Error(`9router_version_mismatch:${packageJson.version}`);
  const candidates = [];
  for (const path of await filesUnder(root)) {
    const source = await readFile(path, 'utf8');
    if (source.includes(MARKER)) { console.log(`9ROUTER_FISH_AUDIO_OPUS=already-patched:${path}`); return; }
    if (source.includes(SIGNATURE) && (source.includes(OPUS_MARKER) || source.includes('async function ak(a,b,d,e,f){'))) candidates.push({ path, source });
  }
  if (candidates.length !== 1) throw new Error(`fish_audio_bundle_count:${candidates.length}`);
  const { path, source } = candidates[0];
  const patched = patchSource(source);
  const mode = (await stat(path)).mode & 0o777;
  await writeFile(path, patched);
  await chmod(path, mode);
  console.log(`9ROUTER_FISH_AUDIO_OPUS=patched:${path}`);
}

if (import.meta.url === `file://${process.argv[1]}`) await main();
