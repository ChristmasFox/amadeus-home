import { isMain, patchServerFile } from './patch-helpers.mjs';

// OpenAI accepts JSON. Forcing SSE when its executor sends JSON runs the
// stream finalizer on an ordinary response and corrupts the JSON document.
const original = 'aR=o.xq[ax]?.forceStream===!0,aS=!!aR||!1!==a.stream';
const replacement = 'aR="openai"!==ax&&o.xq[ax]?.forceStream===!0,aS="openai"===ax?aQ:!!aR||!1!==a.stream';

export function patch(source) {
  const before = source.split(original).length - 1;
  const after = source.split(replacement).length - 1;
  if (before + after !== 1 || !source.includes('aQ=!0===a.stream||') || !source.includes('if(!aS){')) {
    throw Error('openai_stream_anchor_drift');
  }
  return source.replace(original, replacement);
}

if (isMain(import.meta.url)) {
  await patchServerFile(process.argv[2], 'chunks/8895.js', patch);
}
