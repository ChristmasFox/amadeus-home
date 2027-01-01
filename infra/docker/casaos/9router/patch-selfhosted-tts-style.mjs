#!/usr/bin/env node
// 9Router 0.6.2 has the stable selfhosted-TTS options hook, but drops
// options.style before calling the OpenAI-compatible endpoint. Keep this
// narrow patch pinned to that compiled bundle shape and fail closed on drift.
import { VERSION, installTtsPatch, isMain, replaceOnce } from './patch-helpers.mjs';

export const MARKER = 'amadeus-9router-selfhosted-tts-style-v1';
const SIGNATURE = '"selfhosted-tts"';

export function patchSource(source) {
  if (source.includes(MARKER)) return source;
  if (!source.includes(SIGNATURE)) throw new Error('selfhosted_tts_provider_anchor_missing');
  const before = 'async synthesize(a,b,c,e="mp3"){';
  const after = 'async synthesize(a,b,c,e="mp3",k={}){';
  let result = replaceOnce(source, before, after, 'selfhosted_tts_signature_drift');
  const bodyBefore = 'input:a,response_format:e})';
  const bodyAfter = 'input:a,response_format:e,...k?.style?{style:k.style}:{} })';
  result = replaceOnce(result, bodyBefore, bodyAfter, 'selfhosted_tts_body_anchor_drift');
  return `/* ${MARKER} package=${VERSION} */\n${result}`;
}

if (isMain(import.meta.url)) {
  await installTtsPatch({
    marker: MARKER,
    matches: source => source.includes(SIGNATURE) && source.includes('input:a,response_format:e})'),
    patch: patchSource,
    label: '9ROUTER_TTS_STYLE',
    countError: 'selfhosted_tts_bundle_count',
  });
}
