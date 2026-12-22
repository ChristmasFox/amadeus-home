#!/usr/bin/env node
// Keep image safety refusals terminal in the pinned 9Router 0.6.2 Combo.
// This patch is shape guarded and emits bounded metadata only: no prompts,
// response bodies, credentials, or image bytes are added to logs.
import { chmod, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

export const MARKER = 'amadeus-image-combo-safety-model-id-0.6.2';
export const DIAGNOSTIC_MARKER = 'amadeus-image-upstream-diagnostics-0.6.2';
const VERSION = '0.6.2';
const SAFETY_PATTERN = String.raw`(?:safety|moderation|content\s+policy|policy\s+(?:violation|refusal)|prompt\s+(?:blocked|rejected)|unsafe|disallowed|prohibited|responsible\s+ai|violat\w*\s+(?:guideline|policy)|copyright\s+restriction|amadeus_image_safety_refusal)`;

const SHAPES = [
  {
    name: 'cli',
    comboStart: 'async function H({body:a,models:b,handleSingleModel:c,log:i,comboName:j,comboStrategy:k,comboStickyLimit:l=1,autoSwitch:m=!0,sessionId:n=null,smartPolicy:o="smart",sessionSticky:p=!0,confidenceThreshold:q=.8,resolveSmartChoice:r=null}){',
    anchor: 'let{provider:o}=(0,h.Xh)(f),p="claude"===o?(0,e.h_)(g.status,l,g.headers):null,{shouldFallback:q,cooldownMs:r,requestScoped:y}=p?{shouldFallback:!p.requestScoped,cooldownMs:p.cooldownMs||0,requestScoped:!0===p.requestScoped}:(0,d.hk)(g.status,l,0,o);',
    peek: 'a=await x(g,i)',
    peekReplaced: 'a=amadeusImageCombo?null:await x(g,i)',
    errorParse: 'let l=g.statusText||"",m=null;try{let a=await g.clone().json();l=a?.error?.message||a?.error||a?.message||l,m=a?.retryAfter||null}catch{}if(m&&(!z||new Date(m)<new Date(z))&&(z=m),"string"!=typeof l)try{l=JSON.stringify(l)}catch{l=String(l)}',
    safetyCodeCapture: 'let l=g.statusText||"",m=null,amadeusSafetyCode="";try{let a=await g.clone().json();l=a?.error?.message||a?.error||a?.message||l,amadeusSafetyCode=String(a?.error?.code||a?.error?.type||a?.code||""),m=a?.retryAfter||null}catch{}if(m&&(!z||new Date(m)<new Date(z))&&(z=m),"string"!=typeof l)try{l=JSON.stringify(l)}catch{l=String(l)}',
    noFallback: 'if(!q&&!y)return i.warn("COMBO",`Model ${f} failed (no fallback)`,{status:g.status}),g;',
    noFallbackReplaced: 'if(amadeusImageCombo)amadeusImageAttemptLog(f,amadeusAttempts.length+1,g.status,l,amadeusCategory,"none",amadeusImageDiagnostic);if(!q&&!y)return i.warn("COMBO",`Model ${f} failed (no fallback)`,{status:g.status,category:amadeusCategory,cooldownDecision:"none"}),g;',
    throwAnchor: 'v=a.message||String(a),A||(A=500),i.warn("COMBO",`Model ${f} threw error, trying next`,{error:v})}',
    throwReplaced: 'v=amadeusImageCombo?amadeusImageSafeFailure(502,a?.message):a.message||String(a),A||(A=500),amadeusImageCombo&&amadeusImageAttemptLog(f,amadeusAttempts.length+1,500,v,"provider_unavailable","none"),i.warn("COMBO",`Model ${f} threw error, trying next`,{category:"provider_unavailable",cooldownDecision:"none"})}',
    terminalAnchor: 'let D=v&&v.toLowerCase().includes("no credentials")?503:A||503,F=v||"All combo models unavailable";',
    cooldownVar: 'r',
    terminalStatusVar: 'D',
    terminalErrorVar: 'F',
  },
  {
    name: 'app',
    comboStart: 'async function F({body:a,models:b,handleSingleModel:c,log:i,comboName:j,comboStrategy:k,comboStickyLimit:l=1,autoSwitch:m=!0,sessionId:n=null,smartPolicy:p="smart",sessionSticky:q=!0,confidenceThreshold:r=.8,resolveSmartChoice:s=null}){',
    anchor: 'let{provider:p}=(0,h.Xh)(f),q="claude"===p?(0,e.h_)(g.status,l,g.headers):null,{shouldFallback:r,cooldownMs:s,requestScoped:w}=q?{shouldFallback:!q.requestScoped,cooldownMs:q.cooldownMs||0,requestScoped:!0===q.requestScoped}:(0,d.hk)(g.status,l,0,p);',
    peek: 'a=await async function(a){',
    peekReplaced: 'a=amadeusImageCombo?null:await async function(a){',
    errorParse: 'let l=g.statusText||"",m=null;try{let a=await g.clone().json();l=a?.error?.message||a?.error||a?.message||l,m=a?.retryAfter||null}catch{}if(m&&(!B||new Date(m)<new Date(B))&&(B=m),"string"!=typeof l)try{l=JSON.stringify(l)}catch{l=String(l)}',
    safetyCodeCapture: 'let l=g.statusText||"",m=null,amadeusSafetyCode="";try{let a=await g.clone().json();l=a?.error?.message||a?.error||a?.message||l,amadeusSafetyCode=String(a?.error?.code||a?.error?.type||a?.code||""),m=a?.retryAfter||null}catch{}if(m&&(!B||new Date(m)<new Date(B))&&(B=m),"string"!=typeof l)try{l=JSON.stringify(l)}catch{l=String(l)}',
    noFallback: 'if(!r&&!w)return i.warn("COMBO",`Model ${f} failed (no fallback)`,{status:g.status}),g;',
    noFallbackReplaced: 'if(amadeusImageCombo)amadeusImageAttemptLog(f,amadeusAttempts.length+1,g.status,l,amadeusCategory,"none",amadeusImageDiagnostic);if(!r&&!w)return i.warn("COMBO",`Model ${f} failed (no fallback)`,{status:g.status,category:amadeusCategory,cooldownDecision:"none"}),g;',
    throwAnchor: 'z=a.message||String(a),D||(D=500),i.warn("COMBO",`Model ${f} threw error, trying next`,{error:z})}',
    throwReplaced: 'z=amadeusImageCombo?amadeusImageSafeFailure(502,a?.message):a.message||String(a),D||(D=500),amadeusImageCombo&&amadeusImageAttemptLog(f,amadeusAttempts.length+1,500,z,"provider_unavailable","none"),i.warn("COMBO",`Model ${f} threw error, trying next`,{category:"provider_unavailable",cooldownDecision:"none"})}',
    terminalAnchor: 'let G=z&&z.toLowerCase().includes("no credentials")?503:D||503,H=z||"All combo models unavailable";',
    cooldownVar: 's',
    terminalStatusVar: 'G',
    terminalErrorVar: 'H',
  },
];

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

function replaceOne(source, anchor, replacement, name) {
  const count = source.split(anchor).length - 1;
  if (count !== 1) throw new Error(`${name}_anchor_drift:${count}`);
  return source.replace(anchor, replacement);
}

export function isImageSafetyFailure(status, message) {
  return new RegExp(SAFETY_PATTERN, 'iu').test(`${status ?? ''} ${message ?? ''}`);
}

function matchShape(source) {
  const matched = SHAPES.filter(shape => source.includes(shape.comboStart) && source.includes(shape.anchor));
  if (matched.length === 1) return matched[0];
  if (SHAPES.some(shape => source.includes(shape.comboStart))) throw new Error('image_combo_safety_anchor_drift');
  throw new Error('image_combo_diagnostics_start_drift');
}

export function patchImageComboSource(source) {
  if (source.includes(MARKER) && source.includes(DIAGNOSTIC_MARKER)) return source;
  const shape = matchShape(source);

  const diagnostics = `/* ${DIAGNOSTIC_MARKER} */const amadeusImageCombo=j==="amadeus-image",amadeusImageOperation=(Array.isArray(a?.images)&&a.images.length>0)||Boolean(a?.image)?"edit":"generate",amadeusTraceId=(globalThis.crypto?.randomUUID?.()||Date.now().toString(36)+"-"+Math.random().toString(36).slice(2,8)).replace(/[^a-z0-9-]/giu,"").slice(0,32),amadeusAttempts=[];try{Object.defineProperty(a,"__amadeusTraceId",{value:amadeusTraceId,configurable:!0})}catch{}const amadeusImageSafeFailure=(a,b)=>{let c=String(b||"").toLowerCase(),d=c.match(/amadeus_image_([a-z0-9_]+)/u)?.[1];return d?"amadeus_image_"+d:/safety|moderation|content\\s+policy|policy\\s+(?:violation|refusal)|amadeus_image_safety_refusal/u.test(c)?"amadeus_image_safety_refusal":a>=500||a===408||a===429?"amadeus_image_http_"+a:a>=400?"amadeus_image_invalid_request":"amadeus_image_upstream_failed"},amadeusImageCategory=(a,b)=>/safety_refusal/u.test(b)?"safety_refusal":/image_result_missing|sse_incomplete|transport_interrupted/u.test(b)?"request_scoped":/upstream_failed/u.test(b)?"upstream_failed":/account_unavailable/u.test(b)?"account_unavailable":a>=500||a===408||a===429?"provider_unavailable":a>=400?"invalid_request":"unknown",amadeusImageAttemptLog=(a,b,c,d,e,f,q={})=>{let amadeusRec={event:"amadeus_cloud_image_attempt",traceId:amadeusTraceId,model:String(a).replace(/[^a-z0-9_./:-]/giu,"").slice(0,96),operation:amadeusImageOperation,attempt:b,upstreamStatus:c,outcome:e,cooldownDecision:f,lastSseEvent:"unknown",terminalEventSeen:e!=="success",imageResultSeen:e==="success",elapsedMs:0};for(let[a,b]of Object.entries(q))void 0!==b&&""!==b&&(amadeusRec[a]=String(b).replace(/[^a-z0-9_./:-]/giu,"").slice(0,80));amadeusAttempts.push({model:amadeusRec.model,outcome:amadeusRec.outcome,status:c,upstreamErrorType:amadeusRec.upstreamErrorType||"",upstreamErrorCode:amadeusRec.upstreamErrorCode||"",upstreamErrorReason:amadeusRec.upstreamErrorReason||"",lastSseEvent:amadeusRec.lastSseEvent||""});try{i.warn("COMBO",JSON.stringify(amadeusRec))}catch{}};`;
  const safetyRegex = new RegExp(SAFETY_PATTERN, 'iu').toString();
  const diagnostic = 'const amadeusImageDiagnostic=amadeusImageCombo?{lastSseEvent:g.headers?.get?.("x-amadeus-image-event")||l.match(/(?:^|[\\s\\[]|,)event=([a-z0-9_.:-]+)/u)?.[1]||"",upstreamErrorType:g.headers?.get?.("x-amadeus-image-error-type")||l.match(/(?:^|[\\s\\[]|,)type=([a-z0-9_.:-]+)/u)?.[1]||"",upstreamErrorCode:g.headers?.get?.("x-amadeus-image-error-code")||l.match(/(?:^|[\\s\\[]|,)code=([a-z0-9_.:-]+)/u)?.[1]||"",upstreamErrorReason:g.headers?.get?.("x-amadeus-image-error-reason")||l.match(/(?:^|[\\s\\[]|,)reason=([a-z0-9_.:-]+)/u)?.[1]||""}:{};';
  const safetyGuard = `/* ${MARKER} */const amadeusSafetyRefusal=amadeusImageCombo&&${safetyRegex}.test(l+" "+amadeusSafetyCode+" "+(g.statusText||""));if(amadeusSafetyRefusal){amadeusImageAttemptLog(f,amadeusAttempts.length+1,g.status,l,"safety_refusal","none",amadeusImageDiagnostic);i.warn("COMBO",\`Model \${f} failed (safety refusal; no fallback)\`,{status:g.status,category:"safety_refusal",cooldownDecision:"none"});return g;}if(amadeusImageCombo)l=amadeusImageSafeFailure(g.status,l);const amadeusCategory=amadeusImageCategory(g.status,l);`;
  let output = source;
  output = replaceOne(output, shape.comboStart, shape.comboStart + diagnostics +
    'if(amadeusImageCombo&&a?.amadeusPurpose==="sticker")b=b.filter(model=>model==="openai/gpt-image-2.6-flare"||model==="cx/gpt-image-2.6-flare");' +
    // Prefer both Flare providers for GIFs without reordering the shared model list.
    'else if(amadeusImageCombo&&a?.output_format==="gif"){const flare=m=>m==="openai/gpt-image-2.6-flare"||m==="cx/gpt-image-2.6-flare";b=b.slice().sort((x,y)=>Number(flare(y))-Number(flare(x)))}' +
    // Only the packaged CLI has the Images API edit adapter.
    (shape.name === 'app' ?
    'if(amadeusImageCombo&&amadeusImageOperation==="edit")b=b.filter(model=>!model.startsWith("openai/"));' : ''), 'image_combo_diagnostics_start');
  // Image results are JSON (or a single done event), never a chat stream: skip the empty-stream peek that would
  // read an image SSE as "no content" and fall through to the next model.
  output = replaceOne(output, shape.peek, shape.peekReplaced, 'image_combo_no_peek');
  output = replaceOne(output, 'let g=await c(a,f);', 'try{Object.defineProperty(a,"__amadeusImageAttempt",{value:amadeusAttempts.length+1,configurable:!0})}catch{}let g=await c(a,f);', 'image_combo_attempt');
  output = replaceOne(output, 'return i.info("COMBO",`Model ${f} succeeded`),g}',
    'amadeusImageCombo&&amadeusImageAttemptLog(f,amadeusAttempts.length+1,g.status,"","success","none");i.info("COMBO",`Model ${f} succeeded`);if(amadeusImageCombo){const amadeusHeaders=new Headers(g.headers);amadeusHeaders.set("x-amadeus-image-model",f);return new Response(g.body,{status:g.status,statusText:g.statusText,headers:amadeusHeaders})}return g}', 'image_combo_model_header');
  output = replaceOne(output,
    'i.warn("COMBO",`Model ${f} returned HTTP 200 with zero usable content, falling back to next model`)',
    'amadeusImageCombo&&amadeusImageAttemptLog(f,amadeusAttempts.length+1,200,"zero_usable_content","upstream_failed","none");i.warn("COMBO",`Model ${f} returned HTTP 200 with zero usable content, falling back to next model`)',
    'image_combo_zero_content');
  output = replaceOne(output, shape.errorParse, shape.safetyCodeCapture, 'image_combo_error_parse');
  output = replaceOne(output, shape.anchor, `${diagnostic}${safetyGuard}${shape.anchor}const amadeusCooldownDecision=amadeusCategory==="safety_refusal"||amadeusCategory==="request_scoped"||amadeusCategory==="upstream_failed"?"none":${shape.cooldownVar}>0?String(${shape.cooldownVar}):"none";`, 'image_combo_safety');
  output = replaceOne(output, shape.noFallback, shape.noFallbackReplaced, 'image_combo_no_fallback');
  output = replaceOne(output,
    'i.warn("COMBO",`Model ${f} failed, trying next`,{status:g.status})',
    'amadeusImageCombo&&amadeusImageAttemptLog(f,amadeusAttempts.length+1,g.status,l,amadeusCategory,amadeusCooldownDecision,amadeusImageDiagnostic);i.warn("COMBO",`Model ${f} failed, trying next`,{status:g.status,category:amadeusCategory,cooldownDecision:amadeusCooldownDecision})',
    'image_combo_fallback');
  output = replaceOne(output, shape.throwAnchor, shape.throwReplaced, 'image_combo_throw');
  output = replaceOne(output, shape.terminalAnchor,
    `${shape.terminalAnchor}if(amadeusImageCombo)try{i.warn("COMBO",JSON.stringify({event:"amadeus_cloud_image_terminal",traceId:amadeusTraceId,attempts:amadeusAttempts,finalOutcome:amadeusImageCategory(${shape.terminalStatusVar},${shape.terminalErrorVar})}))}catch{}`,
    'image_combo_terminal');
  return output;
}

async function findCandidate(root) {
  const candidates = [];
  for (const path of await filesUnder(root)) {
    const source = await readFile(path, 'utf8');
    if (SHAPES.some(shape => source.includes(shape.comboStart) && (source.includes(shape.anchor) || source.includes(MARKER)))) {
      candidates.push({ path, source });
    }
  }
  if (candidates.length !== 1) throw new Error(`image_combo_safety_bundle_count:${candidates.length}`);
  return candidates[0];
}

export async function install(root, mode = 'verify') {
  const packageJson = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
  if (packageJson.version !== VERSION) throw new Error(`9router_version_mismatch:${packageJson.version}`);
  const candidate = await findCandidate(root);
  const output = patchImageComboSource(candidate.source);
  if (mode === 'verify') {
    if (output !== candidate.source || !candidate.source.includes(MARKER) || !candidate.source.includes(DIAGNOSTIC_MARKER)) throw new Error('image_combo_safety_not_installed');
    return candidate.path;
  }
  const permissions = (await stat(candidate.path)).mode & 0o777;
  await writeFile(candidate.path, output);
  await chmod(candidate.path, permissions);
  if (patchImageComboSource(await readFile(candidate.path, 'utf8')) !== output) throw new Error('image_combo_safety_verify_failed');
  return candidate.path;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const root = process.argv[process.argv.indexOf('--root') + 1];
  if (!root) throw new Error('usage: patch-image-combo-safety.mjs --root PATH [--apply]');
  const path = await install(root, process.argv.includes('--apply') ? 'apply' : 'verify');
  console.log(`9ROUTER_IMAGE_COMBO_SAFETY=${process.argv.includes('--apply') ? 'installed' : 'verified'}:${path}`);
}
