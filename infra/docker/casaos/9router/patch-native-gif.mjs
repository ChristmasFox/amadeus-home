import { readFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

// Inject into the pinned image adapters after the edit and quality patches.
export function gifOptions(model, body) {
  if (!/^gpt-image-2\.6-(sunburst|flare)$/.test(model) || body.output_format !== 'gif') return;
  return {
    output_format: 'gif', size: body.size || 'auto', n: body.n ?? 1,
    frame_count: body.frame_count, frame_duration_ms: body.frame_duration_ms,
    output_compression: body.output_compression,
  };
}

export function patch(source) {
  const marker = '/* amadeus-native-gif-0.6.2 */';
  if (source.includes(marker)) return source;
  const insert = (anchor, replacement) => {
    if (source.split(anchor).length !== 2) throw Error('native_gif_anchor_drift: ' + anchor);
    source = source.replace(anchor, () => replacement);
  };
  const gate = 'function t(a,b){return q.has(a)';
  insert(gate, marker + gifOptions.toString() + 'function t(a,b){return !!gifOptions(a,b)||q.has(a)');
  const generate = 'output_format:"png",moderation:"low"};if(v(a,b))';
  insert(generate, 'output_format:"png",moderation:"low",...gifOptions(a,b)};if(v(a,b))');
  const edit = 'background:b.background||"auto"};let c=w(b)';
  // Auto quality routes sticker references through Codex Images edits, bypassing the Responses tool.
  insert(edit, 'background:b.background||"auto",...b.amadeusPurpose==="sticker"?{moderation:b.moderation}:{},...gifOptions(a,b)};let c=w(b)');
  const api = 'if(images.length)k.images=images;';
  insert(api, api + 'Object.assign(k,(' + gifOptions.toString() + ')(a,c));');
  const result = 'm={json:{created:q1.created';
  insert(result, 'if(amadeusRequest.output_format==="gif"&&!q2.every(item=>/^R0lGOD[dl]/.test(item?.b64_json||"")))throw amadeusImageError("image_result_missing",{event:"images_api"});' + result);
  new Function(source);
  return source;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const file = process.argv[2] + '/app/.next-cli-build/server/app/api/v1/images/generations/route.js';
  writeFileSync(file, patch(readFileSync(file, 'utf8')));
}
