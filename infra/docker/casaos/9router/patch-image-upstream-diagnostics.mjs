#!/usr/bin/env node
// Shape/version-guarded patch for the effective 9Router 0.5.116 Codex image
// adapter. The upstream adapter used an entitlement-looking message whenever
// an image result was absent. That message is not an account check. Keep
// terminal SSE state typed and bounded, and never copy upstream payloads into
// logs or user-visible errors.
import { chmod, readFile, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

export const MARKER = 'amadeus-image-upstream-diagnostics-0.5.116';
export const NO_PROMPT_MARKER = 'amadeus-image-no-prompt-logs-0.5.116';
export const DETAIL_MARKER = 'amadeus-image-upstream-diagnostic-headers-0.5.116';
const VERSION = '0.5.116';
const ROUTE = 'app/.next-cli-build/server/app/api/v1/images/generations/route.js';
const CODEX_START = 'async function s(a,b,c={}){';
const CODEX_END = '}let t={stream:!0,canUseCredentials:';
const PARSE_START = 'async parseResponse(a,{log:b,streamToClient:c,onRequestSuccess:d,onUsage:f,requestBody:g}){';
const PARSE_END = 'normalize:a=>a}},8128:a=>';
const PROMPT_LOG = 'd?.debug?.("IMAGE",`${w.toUpperCase()} | ${x} | prompt="${a.prompt.slice(0,50)}..."`);';
const PROMPT_LOG_EXECUTOR = 'd?.debug?.("IMAGE",`${w.toUpperCase()} | ${x} | prompt="${a.prompt.slice(0,50)}..." (executor)`);';
const NON_OK = 'if(!u.ok){let{statusCode:a,message:b}=await (0,e.zL)(u),c=(0,e.lR)(Error(b),w,x,a);';
export const MODERATION_MARKER = 'amadeus-image-moderation-low-0.5.116';
const LEGACY_OPENAI_MODERATION_MARKER = 'amadeus-image-openai-moderation-0.5.116';
// The non-OK branch lives in a different webpack module than RUNTIME_HELPERS
// (which are injected next to the Codex parser), so it must not call a helper
// by name. Inline the classification: a safety refusal keeps its typed token,
// anything else is reduced to the HTTP status. a=status, b=upstream message.
export const HTTP_MESSAGE_EXPR = '(/(?:safety|moderation|content[_ -]?policy|policy[_ -](?:violation|refusal)|responsible[_ -]?ai|copyright|amadeus_image_safety_refusal)/iu.test(String(b||""))?"amadeus_image_safety_refusal":"codex_image_http_"+a)';
const LEGACY_HTTP_CALL = 'Error(amadeusImageHttpMessage(a,b))';
// In the image handler `w` is the provider and `x` the model (same names the
// upstream executor log used); `v` is declared there but never assigned, so a
// logger with debug() turned the earlier replacement into a TypeError.
const EXECUTOR_LOG_PATCHED = '/* ' + NO_PROMPT_MARKER + ' */d?.debug?.("IMAGE",`${w.toUpperCase()} | ${x} | image request (executor)`);';
const LEGACY_EXECUTOR_LOG = '/* ' + NO_PROMPT_MARKER + ' */d?.debug?.("IMAGE",`${v.toUpperCase()} | ${w} | image request (executor)`);';
// Every image request sent to OpenAI carries moderation="low", whatever the
// client sent. Two upstream shapes are covered:
// 1. Generic OpenAI-compatible adapter (module 61613), shared by openai,
//    minimax, openrouter, recraft, vercel-ai-gateway, xai and sensenova. Only
//    the official openai provider gets the field.
// 2. Codex/Plus adapter (module 7648): its Images API body (plain
//    text-to-image) and its Responses `image_generation` tool (sized/edit).
const GENERIC_FACTORY = 'function f(a){let b=e(a);return{buildUrl:()=>e(a).baseUrl,';
const GENERIC_FACTORY_PATCHED = 'function f(a){let b=e(a),amadeusImageProvider=a;return{buildUrl:()=>e(a).baseUrl,';
const GENERIC_BODY = 'k={model:a,prompt:d,n:e,size:f,output_format:j};for(let a of(';
const GENERIC_BODY_PATCHED = 'k={model:a,prompt:d,n:e,size:f,output_format:j};/* ' + MODERATION_MARKER + ' */"openai"===amadeusImageProvider&&(k.moderation="low");for(let a of(';
const LEGACY_GENERIC_BODY_PATCHED = 'k={model:a,prompt:d,n:e,size:f,output_format:j};/* ' + LEGACY_OPENAI_MODERATION_MARKER + ' */"openai"===amadeusImageProvider&&("auto"===c.moderation||"low"===c.moderation)&&(k.moderation=c.moderation);for(let a of(';
const CODEX_IMAGE_ROUTE = 'function p(a,b={}){return n.has(a)';
const CODEX_IMAGE_ROUTE_PATCHED = 'function p(a,b={}){if(b?.output_format?.toLowerCase?.()==="gif")return /^gpt-image-2\\.6-(?:sunburst|flare)(?:-\\d{4}-\\d{2}-\\d{2})?$/.test(a)&&!(b.image||b.images?.length)&&(b.n==null||b.n===1);return n.has(a)';
const CODEX_IMAGES_BODY = 'return{model:a,prompt:b.prompt,n:1,size:"auto",quality:b.quality||"auto",background:b.background||"auto",output_format:"png"}';
const LEGACY_CODEX_IMAGES_BODY_PATCHED = 'return{model:a,prompt:b.prompt,n:1,size:"auto",quality:b.quality||"auto",background:b.background||"auto",output_format:"png",moderation:"low"}';
const CODEX_IMAGES_BODY_PATCHED = 'return{model:a,prompt:b.prompt,n:1,size:"auto",quality:b.quality||"auto",background:b.background||"auto",output_format:b.output_format?.toLowerCase?.()==="gif"?"gif":"png",moderation:"low"}';
const CODEX_TOOL = 'i={type:"image_generation",output_format:(b.output_format||"png").toLowerCase()};';
const CODEX_TOOL_PATCHED = 'i={type:"image_generation",output_format:(b.output_format||"png").toLowerCase(),moderation:"low"};';

function one(source, anchor, name) {
  if (source.split(anchor).length !== 2) throw Error(`${name}_anchor_drift`);
}

export function safeDiagnosticToken(value, limit = 64) {
  const token = typeof value === 'string' ? value.toLowerCase() : '';
  return /^[a-z0-9_./:-]{1,160}$/u.test(token) ? token.slice(0, limit) : '';
}

export function classifyCodexTerminal(event, payload) {
  const error = payload?.error || payload?.response?.error || payload?.response?.status_details?.error || payload || {};
  const type = safeDiagnosticToken(error?.type);
  const code = safeDiagnosticToken(error?.code);
  const reason = safeDiagnosticToken(error?.reason || error?.status);
  const text = `${type} ${code} ${reason}`.toLowerCase();
  if (/(?:safety|moderation|content[_ -]?policy|policy|copyright)/u.test(text)) return 'safety_refusal';
  if (/(?:auth|permission|unauthorized|forbidden|quota|entitlement|billing)/u.test(text)) return 'account_unavailable';
  return 'upstream_failed';
}

const RUNTIME_HELPERS = `/* ${MARKER} */
/* ${DETAIL_MARKER} */
function amadeusImageSafeToken(a,b=64){let c=typeof a==="string"?a.toLowerCase():"";return/^[a-z0-9_./:-]{1,160}$/u.test(c)?c.slice(0,b):""}
function amadeusImageError(a,b={}){let c=new Error("amadeus_image_"+a),d=Object.fromEntries(["event","type","code","reason","terminalEventSeen","imageResultSeen"].filter(a=>b[a]!==void 0).map(a=>{let c=b[a];return[a,"boolean"==typeof c?c:amadeusImageSafeToken(String(c),80)]})),e=Object.entries(d).filter(([a])=>["event","type","code","reason"].includes(a)).map(([a,b])=>a+"="+b).join(",");return e&&(c.message+=" ["+e+"]"),c.code="amadeus_image_"+a,c.amadeusImageDiagnostic=d,c}
function amadeusImageTerminalError(a,b){let c=b?.error||b?.response?.error||b?.response?.status_details?.error||b||{},d=amadeusImageSafeToken(c?.type),e=amadeusImageSafeToken(c?.code),f=amadeusImageSafeToken(c?.reason||c?.status),g=(d+" "+e+" "+f).toLowerCase(),h=/(?:safety|moderation|content[_ -]?policy|policy|copyright)/u.test(g),i=/(?:auth|permission|unauthorized|forbidden|quota|entitlement|billing)/u.test(g);return amadeusImageError(h?"safety_refusal":i?"account_unavailable":"upstream_failed",{event:a,type:d,code:e,reason:f,terminalEventSeen:!0,imageResultSeen:!1})}
function amadeusImageDiagnosticHeaders(a={}){let b=new Headers({"Content-Type":"application/json"}),c={"x-amadeus-image-event":a.event,"x-amadeus-image-error-type":a.type,"x-amadeus-image-error-code":a.code,"x-amadeus-image-error-reason":a.reason};for(let[d,e]of Object.entries(c))void 0!==e&&""!==e&&b.set(d,amadeusImageSafeToken(String(e),80));return b}
`;

const CODEX_PARSER = `async function s(a,b,c={}){
let d=a.body?.getReader?.();if(!d)throw amadeusImageError("transport_interrupted");let e=new TextDecoder,f="",g=null,h="unknown",i=!1,j=!1,k=0,l=Date.now(),m=0,o=null,p=0,q=null;
const usageOf=a=>{if(!a||"object"!=typeof a||Array.isArray(a))return null;let b=a.input_tokens??a.prompt_tokens,d=a.output_tokens??a.completion_tokens;if(!Number.isSafeInteger(b)||b<0||!Number.isSafeInteger(d)||d<0)return null;let e={prompt_tokens:b,completion_tokens:d,total_tokens:Number.isSafeInteger(a.total_tokens)?a.total_tokens:b+d},f=a.input_tokens_details?.cached_tokens??a.prompt_tokens_details?.cached_tokens,g=a.output_tokens_details?.reasoning_tokens??a.completion_tokens_details?.reasoning_tokens;return Number.isSafeInteger(f)&&f>=0&&(e.cached_tokens=f),Number.isSafeInteger(g)&&g>=0&&(e.reasoning_tokens=g),e};
const processBlock=a=>{let d=a.split(/\\r?\\n/),e="",f=[];for(let a of d)a.startsWith("event:")?e=a.slice(6).trim():a.startsWith("data:")&&f.push(a.slice(5).trim());if(!e)return;h=amadeusImageSafeToken(e,80)||"unknown",p++,Date.now()-m>200&&(m=Date.now(),c.onProgress&&c.onProgress({stage:h,bytesReceived:k})),b?.info?.("IMAGE","codex progress: "+h);let raw=f.join("\\n");if("response.image_generation_call.partial_image"===h&&raw)try{let a=JSON.parse(raw);c.onPartialImage&&a?.partial_image_b64&&c.onPartialImage({b64_json:a.partial_image_b64,index:a.partial_image_index})}catch{}if("response.output_item.done"===h&&raw)try{let a=JSON.parse(raw)?.item;a?.type==="image_generation_call"&&typeof a.result==="string"&&a.result.length>0&&(g={result:a.result},j=!0)}catch{}if("response.completed"===h||"response.done"===h){i=!0;try{let a=raw?JSON.parse(raw):{};q=usageOf(a?.response?.usage??a?.usage)||q;if(!j)for(let b of a?.response?.output||a?.output||[])b?.type==="image_generation_call"&&typeof b.result==="string"&&b.result.length>0&&(g={result:b.result},j=!0)}catch{}if(!j&&!o)o=amadeusImageError("image_result_missing",{event:h,terminalEventSeen:!0,imageResultSeen:!1});return}if(("response.failed"===h||"response.error"===h||"error"===h)&&!o){let a;try{a=raw?JSON.parse(raw):{}}catch{a={type:"parser_error",code:"malformed_terminal"}}o=amadeusImageTerminalError(h,a),i=!0}};
const consume=()=>{let a=f.match(/\\r?\\n\\r?\\n/);if(!a)return!1;let b=f.slice(0,a.index);return f=f.slice(a.index+a[0].length),processBlock(b),!0};
try{for(;;){let a=await d.read();if(a.done)break;k+=a.value?.byteLength||0,f+=e.decode(a.value,{stream:!0});while(consume()){} }f+=e.decode();while(consume()){}f.trim()&&processBlock(f)}catch(a){if(a?.code?.startsWith("amadeus_image_"))throw a;throw amadeusImageError("transport_interrupted",{event:h,terminalEventSeen:i,imageResultSeen:j})}
if(g)return{result:g.result,usage:q,diagnostic:{lastSseEvent:h,terminalEventSeen:i,imageResultSeen:!0,elapsedMs:Date.now()-l,events:p}};if(o)throw o;throw amadeusImageError(i?"image_result_missing":"sse_incomplete",{event:h,terminalEventSeen:i,imageResultSeen:j})`;

const PARSE_RESPONSE = `async parseResponse(a,{log:b,streamToClient:c,onRequestSuccess:d,onUsage:usageCallback,model:f,body:g,requestBody:amadeusRequest}){
let h=amadeusImageSafeToken(g?.__amadeusTraceId)||"direct",i=Number.isInteger(g?.__amadeusImageAttempt)?g.__amadeusImageAttempt:1,j=Array.isArray(g?.images)||Boolean(g?.image)?"edit":"generate",k=amadeusImageSafeToken(f)||"unknown",l=(a,d={})=>{d.event="amadeus_cloud_image_attempt",d.traceId=h,d.model=k,d.attempt=i,d.operation=j,d.upstreamStatus=a,d.elapsedMs=Number.isFinite(d.elapsedMs)?d.elapsedMs:0,d.terminalEventSeen=Boolean(d.terminalEventSeen),d.imageResultSeen=Boolean(d.imageResultSeen),d.cooldownDecision=d.cooldownDecision||"none";try{b?.info?.("IMAGE",JSON.stringify(d))}catch{}};
let m;try{if(amadeusRequest?.prompt&&!amadeusRequest?.input){let q1;try{q1=await a.json()}catch{throw amadeusImageError("transport_interrupted",{event:"images_api"})}let q2=Array.isArray(q1?.data)?q1.data:[];if(!q2.some(a=>a?.b64_json||a?.url)){if(q1?.error)throw amadeusImageTerminalError("images_api",q1);throw amadeusImageError("image_result_missing",{event:"images_api",terminalEventSeen:!0,imageResultSeen:!1})}m={json:{created:q1.created||(0,e.kv)(),data:q2},usage:r(q1.usage),diagnostic:{lastSseEvent:"images_api",terminalEventSeen:!0,imageResultSeen:!0,elapsedMs:0}}}else m=await s(a,b,{model:f,operation:j,traceId:h})}catch(a){let d=a?.code?.replace(/^amadeus_image_/u,"")||"transport_interrupted",e=a?.amadeusImageDiagnostic||{};l(a?.status||502,{outcome:d,lastSseEvent:e.event,terminalEventSeen:e.terminalEventSeen,imageResultSeen:e.imageResultSeen,upstreamErrorType:e.type,upstreamErrorCode:e.code});if(c)return{sseResponse:new Response(JSON.stringify({error:{code:a?.code||"amadeus_image_upstream_failed",message:a?.message||"Image upstream request failed"}}),{status:502,statusText:a?.code||"amadeus_image_upstream_failed",headers:amadeusImageDiagnosticHeaders(e)})};throw a}
`;

// The stream branch is appended separately so failures can return a non-200
// terminal response. Returning HTTP 200 with an error event makes Combo think
// the model succeeded and prevents the next model from being attempted.
const PARSE_RESPONSE_REMAINDER = `l(200,{outcome:"success",lastSseEvent:m.diagnostic?.lastSseEvent,terminalEventSeen:m.diagnostic?.terminalEventSeen,imageResultSeen:!0,elapsedMs:m.diagnostic?.elapsedMs});usageCallback&&m.usage&&await usageCallback(m.usage);let o=m.json||{created:(0,e.kv)(),data:[{b64_json:m.result}]};if(c){d&&await d();return{sseResponse:new Response("event: done\\ndata: "+JSON.stringify(o)+"\\n\\n",{status:200,headers:{"Content-Type":"text/event-stream","Cache-Control":"no-cache, no-transform","Connection":"keep-alive","Access-Control-Allow-Origin":"*"}})}}d&&await d();return o},`;

function applyBasePatch(source) {
  one(source, CODEX_START, 'codex_parser_start');
  one(source, CODEX_END, 'codex_parser_end');
  one(source, PARSE_START, 'codex_parse_response');
  one(source, PARSE_END, 'codex_parse_response_end');
  if (source.split(PROMPT_LOG).length - 1 !== 1 || source.split(PROMPT_LOG_EXECUTOR).length - 1 !== 1) throw Error('image_prompt_log_anchor_drift');
  one(source, NON_OK, 'codex_non_ok');
  let output = source;
  const parserStart = output.indexOf(CODEX_START);
  const parserEnd = output.indexOf(CODEX_END, parserStart);
  output = output.slice(0, parserStart) + RUNTIME_HELPERS + CODEX_PARSER + CODEX_END + output.slice(parserEnd + CODEX_END.length);
  const parseStart = output.indexOf(PARSE_START);
  const parseEnd = output.indexOf(PARSE_END, parseStart);
  output = output.slice(0, parseStart) + PARSE_RESPONSE + PARSE_RESPONSE_REMAINDER + output.slice(parseEnd);
  const noPromptLog = '/* ' + NO_PROMPT_MARKER + ' */d?.debug?.("IMAGE",`${w.toUpperCase()} | ${x} | image request`);';
  output = output.replaceAll(PROMPT_LOG, noPromptLog);
  output = output.replace(PROMPT_LOG_EXECUTOR, EXECUTOR_LOG_PATCHED);
  output = output.replace(NON_OK,
    'if(!u.ok){let{statusCode:a,message:b}=await (0,e.zL)(u),c=(0,e.lR)(Error(' + HTTP_MESSAGE_EXPR + '),w,x,a);');
  return output;
}

// Earlier installs called a helper that is out of scope in this module and
// threw ReferenceError on every upstream non-OK response.
function fixHttpMessageScope(source) {
  if (!source.includes(LEGACY_HTTP_CALL)) return source;
  one(source, LEGACY_HTTP_CALL, 'codex_http_message_legacy');
  return source.replace(LEGACY_HTTP_CALL, 'Error(' + HTTP_MESSAGE_EXPR + ')');
}

function fixExecutorLog(source) {
  if (!source.includes(LEGACY_EXECUTOR_LOG)) return source;
  one(source, LEGACY_EXECUTOR_LOG, 'image_executor_log_legacy');
  return source.replace(LEGACY_EXECUTOR_LOG, EXECUTOR_LOG_PATCHED);
}

function applyModerationLow(source) {
  if (source.includes(MODERATION_MARKER)) {
    return source.replace(LEGACY_CODEX_IMAGES_BODY_PATCHED, CODEX_IMAGES_BODY_PATCHED);
  }
  let output = source;
  if (output.includes(LEGACY_GENERIC_BODY_PATCHED)) {
    one(output, LEGACY_GENERIC_BODY_PATCHED, 'generic_image_body_legacy');
    one(output, GENERIC_FACTORY_PATCHED, 'generic_image_factory_patched');
    output = output.replace(LEGACY_GENERIC_BODY_PATCHED, GENERIC_BODY_PATCHED);
  } else {
    one(output, GENERIC_FACTORY, 'generic_image_factory');
    one(output, GENERIC_BODY, 'generic_image_body');
    output = output.replace(GENERIC_FACTORY, GENERIC_FACTORY_PATCHED).replace(GENERIC_BODY, GENERIC_BODY_PATCHED);
  }
  one(output, CODEX_IMAGES_BODY, 'codex_images_body');
  one(output, CODEX_TOOL, 'codex_image_tool');
  return output.replace(CODEX_IMAGES_BODY, CODEX_IMAGES_BODY_PATCHED).replace(CODEX_TOOL, CODEX_TOOL_PATCHED);
}

export function patchCodexRouteSource(source) {
  let output = source;
  if (!(output.includes(MARKER) && output.includes(NO_PROMPT_MARKER) && output.includes(DETAIL_MARKER))) output = applyBasePatch(output);
  output = fixHttpMessageScope(output);
  output = fixExecutorLog(output);
  output = applyModerationLow(output);
  if (!output.includes(CODEX_IMAGE_ROUTE_PATCHED)) {
    one(output, CODEX_IMAGE_ROUTE, 'codex_gif_images_api_route');
    output = output.replace(CODEX_IMAGE_ROUTE, CODEX_IMAGE_ROUTE_PATCHED);
  }
  return output;
}

export async function install(root, mode = 'verify') {
  const packageJson = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
  if (packageJson.version !== VERSION) throw Error(`9router_version_mismatch:${packageJson.version}`);
  const path = join(root, ROUTE);
  const before = await readFile(path, 'utf8');
  const after = patchCodexRouteSource(before);
  if (mode === 'verify') {
    if (before !== after || !before.includes(MARKER) || !before.includes(NO_PROMPT_MARKER) || !before.includes(DETAIL_MARKER) || !before.includes(MODERATION_MARKER) || before.includes(LEGACY_HTTP_CALL) || before.includes(LEGACY_EXECUTOR_LOG) || !before.includes(CODEX_IMAGES_BODY_PATCHED) || !before.includes(CODEX_TOOL_PATCHED)) throw Error('image_upstream_diagnostics_not_installed');
    return path;
  }
  const permissions = (await stat(path)).mode & 0o777;
  await writeFile(path, after);
  await chmod(path, permissions);
  if (patchCodexRouteSource(await readFile(path, 'utf8')) !== after) throw Error('image_upstream_diagnostics_verify_failed');
  return path;
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  const root = process.argv[process.argv.indexOf('--root') + 1];
  if (!root) throw Error('usage: patch-image-upstream-diagnostics.mjs --root PATH [--apply]');
  const path = await install(root, process.argv.includes('--apply') ? 'apply' : 'verify');
  console.log(`9ROUTER_IMAGE_UPSTREAM_DIAGNOSTICS=${process.argv.includes('--apply') ? 'installed' : 'verified'}:${path}`);
}
