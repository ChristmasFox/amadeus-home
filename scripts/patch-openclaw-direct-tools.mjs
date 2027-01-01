#!/usr/bin/env node
/**
 * Version-pinned OpenClaw 2026.9.4 direct utility tool exposure.
 *
 * Keeps frequently used trusted OpenClaw utility tools (`memory_search`,
 * `memory_get`, `web_search`, `web_fetch`) directly visible in directory mode
 * so ordinary memory/search turns avoid extra tool_search/tool_call round-trips.
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const MARKER = 'codex-amadeus-direct-utility-tools-v3';
export const PIN = Object.freeze({
  version: '2026.9.4',
  module: 'local-model-lean-Ct7p3GNL.mjs',
  moduleSha256: '60697630833df1d60069ae2e15e1fc3814aa226365edef55f14f4dac98892534',
});

const TARGET = `function isDirectVisibleCatalogTool(tool, directToolNames) {
\tconst classified = classifyTool(tool);
\treturn classified.source === "openclaw" && (directToolNames.has(tool.name) || isCoreCodingSurfaceToolName(tool.name) && classified.sourceName === "core");
}`;

const REPLACEMENT = `// ${MARKER}
const AMADEUS_DIRECT_UTILITY_TOOLS = new Set(["memory_search", "memory_get", "web_search", "web_fetch"]);
function amadeusGroupToolRank(tool) {
	if (tool.catalogMode !== "direct-only") return 0;
	if (tool.name === "amadeus_collector_revoke") return 3;
	if (tool.name.startsWith("amadeus_collector_")) return 1;
	if (tool.name === "amadeus_cloud_pc" || (tool.name.startsWith("amadeus_ibm5100_") &&
		tool.name !== "amadeus_ibm5100_games" && tool.name !== "amadeus_ibm5100_snapshot")) return 2;
	return 0;
}
function amadeusIntentDirectTools(sessionKey) {
\tif (typeof sessionKey !== "string" || !sessionKey) return [];
\tconst coordinator = globalThis.__amadeusIntentCoordinatorV1;
\tconst names = typeof coordinator?.directToolsFor === "function" ? coordinator.directToolsFor(sessionKey) : [];
\treturn Array.isArray(names) ? names.filter((name) => typeof name === "string" && name.length > 0) : [];
}
function isDirectVisibleCatalogTool(tool, directToolNames) {
\tconst classified = classifyTool(tool);
\treturn classified.source === "openclaw" && (directToolNames.has(tool.name) || AMADEUS_DIRECT_UTILITY_TOOLS.has(tool.name) || isCoreCodingSurfaceToolName(tool.name) && classified.sourceName === "core");
}`;

const DIRECT_NAMES_TARGET = 'const directToolNames = new Set(normalizeStringEntries(Array.from(params.directToolNames ?? [])));';
const DIRECT_NAMES_REPLACEMENT = 'const directToolNames = new Set(normalizeStringEntries([...Array.from(params.directToolNames ?? []), ...amadeusIntentDirectTools(params.sessionKey)]));';

const DIRECTORY = 'const uniqueCatalogToolNames = collectUniqueCatalogToolNames(params.tools);';
const DIRECTORY_PREFIX = `const group = typeof params.sessionKey === "string" && params.sessionKey.startsWith("agent:main:whatsapp:group:");
	const baseNames = new Set(normalizeStringEntries(Array.from(params.directToolNames ?? [])));
	const uniqueCatalogToolNames = collectUniqueCatalogToolNames(params.tools);`;
const VISIBLE = 'uniqueCatalogToolNames.has(tool.name) && isDirectVisibleCatalogTool(tool, directToolNames)';
const VISIBLE_PREFIX = `uniqueCatalogToolNames.has(tool.name) && isDirectVisibleCatalogTool(tool, directToolNames),
		visibleToolRank: (tool) => {
			if (shouldCatalogTool(tool) && directToolNames.has(tool.name) && !isDirectVisibleCatalogTool(tool, baseNames)) return 4;
			return group ? amadeusGroupToolRank(tool) : 0;
		}`;
const OUTPUT = 'tools: visible,\n\t\tcompacted: catalog.length > 0,';
const ORDERED = `tools: params.visibleToolRank ? visible.sort((a, b) => params.visibleToolRank(a) - params.visibleToolRank(b)) : visible,
		compacted: catalog.length > 0,`;

export function patchDirectToolsSource(original) {
  if (original.includes(MARKER)) {
    if (!original.includes('AMADEUS_DIRECT_UTILITY_TOOLS.has(tool.name)') || !original.includes('amadeusIntentDirectTools(params.sessionKey)') || !original.includes(ORDERED)) {
      throw new Error('incomplete direct utility tools patch');
    }
    return original;
  }
  const count = original.split(TARGET).length - 1;
  if (count !== 1) throw new Error(`pinned direct-tools anchor count=${count}; refusing to patch`);
  const directCount = original.split(DIRECT_NAMES_TARGET).length - 1;
  if (directCount !== 2) throw new Error(`pinned direct-tool-names anchor count=${directCount}; refusing to patch`);
  let source = original.replace(TARGET, REPLACEMENT).replaceAll(DIRECT_NAMES_TARGET, DIRECT_NAMES_REPLACEMENT);
  for (const [anchor, replacement] of [[DIRECTORY, DIRECTORY_PREFIX], [VISIBLE, VISIBLE_PREFIX], [OUTPUT, ORDERED]]) {
    if (source.split(anchor).length !== 2) throw new Error('unexpected directory tool layout');
    source = source.replace(anchor, replacement);
  }
  return source;
}

function main(argv = process.argv.slice(2)) {
  let coreRoot;
  let apply = false;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--core-root') coreRoot = argv[++index];
    else if (arg === '--apply') apply = true;
    else throw new Error(`unknown option ${arg}`);
  }
  if (!coreRoot || !path.isAbsolute(coreRoot)) throw new Error('--core-root must be an absolute path');
  const modulePath = path.join(coreRoot, PIN.module);
  if (!fs.statSync(modulePath).isFile()) throw new Error('pinned local-model-lean module missing');
  const original = fs.readFileSync(modulePath, 'utf8');
  const digest = createHash('sha256').update(original).digest('hex');
  if (digest !== PIN.moduleSha256 && !original.includes(MARKER)) {
    throw new Error('pinned local-model-lean module digest mismatch');
  }
  const patched = patchDirectToolsSource(original);
  if (apply && patched !== original) {
    const mode = fs.statSync(modulePath).mode & 0o777;
    const temporary = `${modulePath}.direct-tools-tmp-${process.pid}`;
    fs.writeFileSync(temporary, patched);
    fs.chmodSync(temporary, mode);
    fs.renameSync(temporary, modulePath);
  }
  console.log(`OPENCLAW_DIRECT_TOOLS=${apply ? 'applied' : 'patchable'} module=${PIN.module}`);
}

if (import.meta.url === `file://${process.argv[1]}`) main();
