import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

// Embedded into two separate webpack modules. Keep this helper self-contained.
// Accept the same ordered strings as the Codex adapter without mutating the
// original payload, which is reused if the next provider takes over.
export function editReferences(body) {
  const refs = body.images ?? [];
  if (!Array.isArray(refs)) throw Error('invalid_image_references');
  const ordered = body.image == null ? refs : [...refs, body.image];
  return ordered.map(value => {
    if (typeof value !== 'string' || !value.trim()) throw Error('invalid_image_reference');
    if (/^https?:\/\//i.test(value)) {
      if (!URL.canParse(value)) throw Error('invalid_image_url');
      return { image_url: value };
    }
    const prefix = /^data:image\/(?:png|jpeg|webp);base64,/i.exec(value)?.[0] ?? '';
    const bytes = value.slice(prefix.length);
    const header = Buffer.from(bytes.slice(0, 16), 'base64');
    const mime = header.toString('hex').startsWith('89504e470d0a1a0a') ? 'png'
      : header.toString('hex').startsWith('ffd8ff') ? 'jpeg'
      : header.toString('ascii', 0, 4) === 'RIFF' && header.toString('ascii', 8, 12) === 'WEBP' ? 'webp' : '';
    const expected = 'data:image/' + mime + ';base64,';
    const unpadded = bytes.endsWith('==') ? bytes.slice(0, -2) : bytes.endsWith('=') ? bytes.slice(0, -1) : bytes;
    if (!mime || (prefix && prefix.toLowerCase() !== expected) ||
        unpadded.length % 4 === 1 || /[^A-Za-z0-9+/]/.test(unpadded) ||
        (bytes.endsWith('=') && bytes.length % 4 !== 0)) throw Error('invalid_image_data');
    return { image_url: prefix ? value : expected + bytes };
  });
}

// Apply before buildUrl and buildBody: Codex selects its transport by quality.
// Keep the original non-enumerable trace fields on the shared request.
export function applyImagePolicy(provider, model, body) {
  if ((provider === 'openai' || provider === 'codex') &&
      (model === 'gpt-image-2.6-sunburst' || model === 'gpt-image-2.6-flare')) {
    const sticker = body.amadeusPurpose === 'sticker' && model === 'gpt-image-2.6-flare';
    const preferred = body.amadeusQuality;
    body.quality = ['auto', 'low', 'medium', 'high', 'xhigh', 'max'].includes(preferred)
      ? preferred : body.output_format === 'gif' || sticker ? 'auto' : 'max';
    body.moderation = 'low';
  }
}

const dispatch = 'r=y.buildUrl(x,c,a),t=await y.buildBody(x,a)';
const policyMarker = '/* amadeus-image-2.6-max-0.6.2 */';
const marker = '/* amadeus-openai-edits-0.6.2 */';
const factory = 'function f(a){let b=e(a),amadeusImageProvider=a;';
const url = 'buildUrl:()=>e(a).baseUrl,';
const payload = 'k.complexity=c.complexity);';
const validate = 'if(!b.prompt)return(0,k.yj)(l.gx.BAD_REQUEST,"Missing required field: prompt");';

export function patch(source) {
  if (!source.includes(policyMarker)) {
    if (source.split(dispatch).length !== 2) throw Error('openai_edits_anchor_drift: image dispatch');
    source = source.replace(dispatch, () => policyMarker + '(' + applyImagePolicy.toString() + ')(w,x,a);' + dispatch);
  }
  if (source.includes(marker)) return source;
  for (const anchor of [factory, url, payload, validate, dispatch]) {
    if (source.split(anchor).length !== 2) throw Error('openai_edits_anchor_drift: ' + anchor);
  }
  // Validate before Combo dispatch so malformed references cannot be silently
  // dropped by a fallback adapter. No local downloads of client URLs.
  return source
    .replace(validate, () => validate + marker + `
      if(m==="amadeus-image"||String(m).startsWith("openai/")){
        try { (${editReferences.toString()})(b) }
        catch { return (0,k.yj)(l.gx.BAD_REQUEST,"Invalid image reference") }
      }`)
    .replace(factory, match => match + editReferences.toString())
    .replace(url, () => `buildUrl:(_model,_credentials,body={})=>{
      const base=e(a).baseUrl;
      if(a!=="openai" || !(body.image!=null || body.images?.length)) return base;
      if(!base.endsWith("/images/generations")) throw Error("unexpected_images_endpoint");
      return base.slice(0,-"generations".length)+"edits";
    },`)
    .replace(payload, payload + `
      if(amadeusImageProvider==="openai"){
        const images=editReferences(c);
        if(images.length)k.images=images;
      }`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const root = process.argv[2];
  if (JSON.parse(readFileSync(join(root, 'package.json'))).version !== '0.6.2') throw Error('unexpected_version');
  const file = join(root, 'app/.next-cli-build/server/app/api/v1/images/generations/route.js');
  const patched = patch(readFileSync(file, 'utf8'));
  new Function(patched);
  writeFileSync(file, patched);
}
