#!/usr/bin/env node
// Rewrite OpenClaw's Runtime prompt line per combo attempt in pinned 9Router 0.6.2
// so agents see the actual upstream model serving the turn instead of nine_router/<combo>.
import { readFile } from 'node:fs/promises';
import { bundles, checkPackage, isMain, rootArgument, writePatch } from './patch-helpers.mjs';

export const MARKER = 'amadeus-combo-runtime-model-0.6.2';
export { VERSION } from './patch-helpers.mjs';

const COMBO_HINT = 'Trying model ${';
const ANCHOR = 'let g=await c(a,f);';

export function formatResolvedModel(modelStr) {
  if (typeof modelStr !== 'string') return '';
  const trimmed = modelStr.trim();
  if (!trimmed) return '';
  const slash = trimmed.indexOf('/');
  return slash > 0 && slash + 1 < trimmed.length ? trimmed.slice(slash + 1) : trimmed;
}

export function rewriteRuntimeModelText(text, resolvedModel) {
  if (typeof text !== 'string' || !resolvedModel) return text;
  let next = text;
  if (next.includes('Current model identity:')) {
    next = next.replace(
      /^Current model identity:\s*(?:nine_router|9router)\/[^\s]+?(?=\.(?:\s|$)|$)/gmu,
      `Current model identity: ${resolvedModel}`,
    );
  }
  if (next.includes('Runtime:')) {
    next = next.replace(/^Runtime:.*$/gmu, line =>
      line.replace(/\b(model|default_model)=(?:nine_router|9router)\/[^\s|]+/gu, (_, key) => `${key}=${resolvedModel}`),
    );
  }
  return next;
}

const INTERNAL_CONTEXT_MARKER = '<<<BEGIN_OPENCLAW_INTERNAL_CONTEXT>>>';

function rewriteParts(parts, resolvedModel, requireInternalMarker = false) {
  let changed = false;
  const next = parts.map(part => {
    if (!part || typeof part !== 'object' || typeof part.text !== 'string') return part;
    if (requireInternalMarker && !part.text.includes(INTERNAL_CONTEXT_MARKER)) return part;
    const text = rewriteRuntimeModelText(part.text, resolvedModel);
    if (text === part.text) return part;
    changed = true;
    return { ...part, text };
  });
  return changed ? next : parts;
}

function rewriteRoleList(items, resolvedModel) {
  let changed = false;
  const next = items.map(item => {
    if (!item || typeof item !== 'object') return item;
    const isSystem = item.role === 'system' || item.role === 'developer';
    const isUser = item.role === 'user';
    if (!isSystem && !isUser) return item;
    if (typeof item.content === 'string') {
      if (isUser && !item.content.includes(INTERNAL_CONTEXT_MARKER)) return item;
      const content = rewriteRuntimeModelText(item.content, resolvedModel);
      if (content === item.content) return item;
      changed = true;
      return { ...item, content };
    }
    if (Array.isArray(item.content)) {
      const content = rewriteParts(item.content, resolvedModel, isUser);
      if (content === item.content) return item;
      changed = true;
      return { ...item, content };
    }
    return item;
  });
  return changed ? next : items;
}

export function rewriteRuntimeModelBody(body, modelStr) {
  if (!body || typeof body !== 'object') return body;
  const resolvedModel = formatResolvedModel(modelStr);
  if (!resolvedModel) return body;

  let changed = false;
  const patch = {};

  if (Array.isArray(body.messages)) {
    const messages = rewriteRoleList(body.messages, resolvedModel);
    if (messages !== body.messages) {
      patch.messages = messages;
      changed = true;
    }
  }
  if (typeof body.instructions === 'string') {
    const instructions = rewriteRuntimeModelText(body.instructions, resolvedModel);
    if (instructions !== body.instructions) {
      patch.instructions = instructions;
      changed = true;
    }
  }
  if (typeof body.system === 'string') {
    const system = rewriteRuntimeModelText(body.system, resolvedModel);
    if (system !== body.system) {
      patch.system = system;
      changed = true;
    }
  } else if (Array.isArray(body.system)) {
    const system = rewriteParts(body.system, resolvedModel);
    if (system !== body.system) {
      patch.system = system;
      changed = true;
    }
  }
  if (Array.isArray(body.input)) {
    const input = rewriteRoleList(body.input, resolvedModel);
    if (input !== body.input) {
      patch.input = input;
      changed = true;
    }
  }

  return changed ? { ...body, ...patch } : body;
}

const INLINE_REPLACEMENT =
  `/* ${MARKER} */` +
  'const amadeusRewriteRuntimeModel=(body,model)=>{' +
  'if(!body||typeof body!=="object"||typeof model!=="string")return body;' +
  'const trimmed=model.trim();if(!trimmed)return body;' +
  'const slash=trimmed.indexOf("/");' +
  'const resolved=slash>0&&slash+1<trimmed.length?trimmed.slice(slash+1):trimmed;' +
  'const rwText=text=>{if(typeof text!=="string")return text;let out=text;if(out.includes("Current model identity:"))out=out.replace(/^Current model identity:\\s*(?:nine_router|9router)\\/[^\\s]+?(?=\\.(?:\\s|$)|$)/gmu,"Current model identity: "+resolved);if(out.includes("Runtime:"))out=out.replace(/^Runtime:.*$/gmu,line=>line.replace(/\\b(model|default_model)=(?:nine_router|9router)\\/[^\\s|]+/gu,(_,key)=>key+"="+resolved));return out};' +
  'const icm="<<<BEGIN_OPENCLAW_INTERNAL_CONTEXT>>>";' +
  'const rwParts=(parts,req)=>{let changed=!1;const next=parts.map(part=>{if(!part||typeof part!=="object"||typeof part.text!=="string")return part;if(req&&!part.text.includes(icm))return part;const t=rwText(part.text);if(t===part.text)return part;changed=!0;return{...part,text:t}});return changed?next:parts};' +
  'const rwList=items=>{let changed=!1;const next=items.map(item=>{if(!item||typeof item!=="object")return item;const isSys=item.role==="system"||item.role==="developer",isUsr=item.role==="user";if(!isSys&&!isUsr)return item;if(typeof item.content==="string"){if(isUsr&&!item.content.includes(icm))return item;const c=rwText(item.content);if(c===item.content)return item;changed=!0;return{...item,content:c}}if(Array.isArray(item.content)){const c=rwParts(item.content,isUsr);if(c===item.content)return item;changed=!0;return{...item,content:c}}return item});return changed?next:items};' +
  'let changed=!1;const patch={};' +
  'if(Array.isArray(body.messages)){const m=rwList(body.messages);if(m!==body.messages){patch.messages=m;changed=!0}}' +
  'if(typeof body.instructions==="string"){const ins=rwText(body.instructions);if(ins!==body.instructions){patch.instructions=ins;changed=!0}}' +
  'if(typeof body.system==="string"){const sys=rwText(body.system);if(sys!==body.system){patch.system=sys;changed=!0}}else if(Array.isArray(body.system)){const sys=rwParts(body.system);if(sys!==body.system){patch.system=sys;changed=!0}}' +
  'if(Array.isArray(body.input)){const inp=rwList(body.input);if(inp!==body.input){patch.input=inp;changed=!0}}' +
  'return changed?{...body,...patch}:body};' +
  'let g=await c(amadeusRewriteRuntimeModel(a,f),f);';

export function patchComboRuntimeModelSource(source) {
  if (source.includes(MARKER)) return source;
  if (!source.includes(COMBO_HINT)) throw new Error('combo_runtime_model_anchor_drift:0');
  const count = source.split(ANCHOR).length - 1;
  if (count !== 1) throw new Error(`combo_runtime_model_anchor_drift:${count}`);
  return source.replace(ANCHOR, () => INLINE_REPLACEMENT);
}

async function findCandidate(root) {
  const candidates = [];
  for await (const { path, source } of bundles(root, { skipUnreadable: true })) {
    if (source.includes(COMBO_HINT) && (source.includes(ANCHOR) || source.includes(MARKER))) {
      candidates.push({ path, source });
    }
  }
  if (candidates.length !== 1) throw new Error(`combo_runtime_model_bundle_count:${candidates.length}`);
  return candidates[0];
}

export async function install(root, mode = 'verify', { checkVersion = true } = {}) {
  if (checkVersion) await checkPackage(root);
  const candidate = await findCandidate(root);
  const output = patchComboRuntimeModelSource(candidate.source);
  if (mode === 'verify') {
    if (output !== candidate.source || !candidate.source.includes(MARKER)) {
      throw new Error('combo_runtime_model_not_installed');
    }
    return candidate.path;
  }
  if (output !== candidate.source) {
    await writePatch(candidate.path, output);
  }
  const verified = await readFile(candidate.path, 'utf8');
  if (!verified.includes(MARKER) || patchComboRuntimeModelSource(verified) !== verified) {
    throw new Error('combo_runtime_model_verify_failed');
  }
  return candidate.path;
}

if (isMain(import.meta.url)) {
  const root = rootArgument(' [--apply] [--allow-version-drift]');
  const path = await install(root, process.argv.includes('--apply') ? 'apply' : 'verify', {
    checkVersion: !process.argv.includes('--allow-version-drift'),
  });
  console.log(`9ROUTER_COMBO_RUNTIME_MODEL=${process.argv.includes('--apply') ? 'installed' : 'verified'}:${path}`);
}
