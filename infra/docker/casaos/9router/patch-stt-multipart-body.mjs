#!/usr/bin/env node
// 9Router 0.6.2 replaces the global fetch with its own proxy-aware wrapper, but its STT route still builds the
// upload with the global FormData class that wrapper's HTTP client does not recognise: the request goes out as the
// text "[object FormData]" (text/plain, 17 bytes) and every self-hosted transcription is rejected. Build the
// multipart body as plain bytes instead, so any fetch implementation sends it unchanged.
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { checkPackage, isMain, replaceOnce, rootArgument, writePatch } from './patch-helpers.mjs';

export const MARKER = 'amadeus-stt-multipart-bytes-0.6.2';
const ROUTE = 'app/.next-cli-build/server/app/api/v1/audio/transcriptions/route.js';
const R_START = 'async function w(a,b,c,d,e){let f=new z;for(let a of(f.append("file",b,b.name||"audio.wav"),f.append("model",c),["language","prompt","response_format","temperature"])){let b=e.get(a);null!=b&&""!==b&&f.append(a,b)}let g=await fetch(a.baseUrl,{method:"POST",headers:l(a,d),body:f});';
const HELPER = `/* ${MARKER} */async function amadeusMultipartBody(a,b){let c="----amadeus"+globalThis.crypto.randomUUID().replace(/-/g,""),d=new TextEncoder,e=[];for(let[a,f]of b)e.push(d.encode("--"+c+"\\r\\nContent-Disposition: form-data; name=\\""+String(a).replace(/["\\r\\n]/g,"_")+"\\"\\r\\n\\r\\n"+f+"\\r\\n"));let f=String(a.name||"audio.wav").replace(/["\\r\\n]/g,"_"),g=String(a.type||"audio/wav").replace(/[\\r\\n]/g,"");e.push(d.encode("--"+c+"\\r\\nContent-Disposition: form-data; name=\\"file\\"; filename=\\""+f+"\\"\\r\\nContent-Type: "+g+"\\r\\n\\r\\n"),new Uint8Array(await a.arrayBuffer()),d.encode("\\r\\n--"+c+"--\\r\\n"));let h=new Uint8Array(e.reduce((a,b)=>a+b.length,0)),i=0;for(let a of e)h.set(a,i),i+=a.length;return{boundary:c,body:h}}`;
const R_REPLACEMENT = 'async function w(a,b,c,d,e){let f=[["model",c]];for(let a of["language","prompt","response_format","temperature"]){let b=e.get(a);null!=b&&""!==b&&f.push([a,String(b)])}let{boundary:amadeusBoundary,body:amadeusBody}=await amadeusMultipartBody(b,f);let g=await fetch(a.baseUrl,{method:"POST",headers:{...l(a,d),"Content-Type":"multipart/form-data; boundary="+amadeusBoundary},body:amadeusBody});';

export function patchSttMultipartSource(source) {
  if (source.includes(MARKER)) return source;
  return replaceOnce(source, R_START, `${HELPER}${R_REPLACEMENT}`, 'stt_multipart_anchor_drift');
}

export async function install(root, mode = 'verify') {
  await checkPackage(root);
  const path = join(root, ROUTE);
  const before = await readFile(path, 'utf8');
  const after = patchSttMultipartSource(before);
  if (mode === 'verify') {
    if (before !== after) throw Error('stt_multipart_not_installed');
    return path;
  }
  if (before !== after) await writePatch(path, after);
  if (patchSttMultipartSource(await readFile(path, 'utf8')) !== after) throw Error('stt_multipart_verify_failed');
  return path;
}

if (isMain(import.meta.url)) {
  const root = rootArgument(' [--apply]');
  const path = await install(root, process.argv.includes('--apply') ? 'apply' : 'verify');
  console.log(`9ROUTER_STT_MULTIPART=${process.argv.includes('--apply') ? 'installed' : 'verified'}:${path}`);
}
