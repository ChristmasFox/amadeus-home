#!/usr/bin/env node
// 9Router 0.6.1 hardcodes Fish Audio TTS to format:"mp3" and drops
// responseFormat before calling generic FORMAT_HANDLERS. Patch the pinned
// bundle so Fish Audio supports opus (64 kbps) / wav / mp3 / pcm end-to-end
// and defaults the generic TTS route to opus. Fail closed on drift.
import { chmod, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

export const MARKER = 'amadeus-9router-fish-audio-opus-v1';
const VERSION = '0.6.1';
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

export function patchSource(source) {
  if (source.includes(MARKER)) return source;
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
    if (source.includes(SIGNATURE) && source.includes('async function ak(a,b,d,e,f){')) candidates.push({ path, source });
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
