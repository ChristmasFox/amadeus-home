import { join } from 'node:path';
import type { OpenClawPluginApi } from 'openclaw/plugin-sdk/core';
import { memoryHealth } from './memory-health.js';
import { searchFacts } from './group-fact-vectors.js';
import { groupIndexState } from './group-index.js';

type Hit = { source: string; path: string; startLine: number; endLine: number; vectorScore?: number };
type Scope = { dir: string; path: string; key: string; hash: string };
type Search = (message: string, signal: AbortSignal) => Promise<Hit[]>;

type Row = { line: number; text: string };
export const PAGE_LIMIT = 14000;
export const noteCost = (index: number, text: string) => JSON.stringify({ index, text }).length + 1;

export function fitsPage(rows: Row[]) {
  let size = 2;
  for (const [index, row] of rows.entries()) {
    size += noteCost(index, row.text);
    if (size > PAGE_LIMIT) return false;
  }
  return true;
}

// Overlapping views preserve both ends of a long query without parsing its meaning.
export function queryViews(message: string, recent: { text: string }[], large: boolean) {
  const views = [message];
  if (recent.length) views.push(JSON.stringify({ recent: recent.slice(-2).map(turn => turn.text), message }));
  if (large) {
    const points = Array.from(message);
    if (points.length >= 24) {
      const width = Math.ceil(points.length * 0.6);
      views.push(points.slice(0,width).join(''), points.slice(-width).join(''));
    }
  }
  return [...new Set(views)];
}

// A sorted source can contain gaps from screening. Seek to each range instead of scanning every fact.
function* rankedRows(rows: Row[], path: string, hits: Hit[]) {
  const ranges = hits.filter(h => h.source === 'memory' && h.path === path &&
    Number.isFinite(h.vectorScore) && h.vectorScore! > 0 && Number.isSafeInteger(h.startLine) &&
    Number.isSafeInteger(h.endLine) && h.startLine > 0 && h.endLine >= h.startLine)
    .sort((a,b) => b.vectorScore! - a.vectorScore! || a.startLine - b.startLine);
  const seen = new Set<number>();
  for (const hit of ranges) {
    let low = 0, high = rows.length;
    while (low < high) {
      const mid = Math.floor((low + high) / 2);
      if (rows[mid]!.line < hit.startLine) low = mid + 1;
      else high = mid;
    }
    for (let i = low; i < rows.length && rows[i]!.line <= hit.endLine; i++) {
      if (!seen.has(i)) {
        seen.add(i);
        yield rows[i]!;
      }
    }
  }
}

// Interleave independent rankings. Only verified source rows consume the model's page budget.
export function vectorOrder(rows: Row[], path: string, hits: Hit[], explicit: boolean, other: Hit[][] = []) {
  const streams = [hits, ...other].map(list => rankedRows(rows,path,list));
  const chosen = new Set<Row>();
  let size = 2;
  while (streams.length) {
    for (const stream of [...streams]) {
      let next = stream.next();
      while (!next.done && chosen.has(next.value)) next = stream.next();
      if (next.done) {
        streams.splice(streams.indexOf(stream),1);
        continue;
      }
      const cost = noteCost(chosen.size, next.value.text);
      if (!explicit && size + cost > PAGE_LIMIT) return [...chosen];
      size += cost;
      chosen.add(next.value);
    }
  }
  if (!chosen.size) return rows;
  if (explicit) return [...chosen,...rows.filter(row => !chosen.has(row))];
  return [...chosen];
}

export async function boundedSearch(search: Search, message: string, budget = 800) {
  const controller = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  try {
    const timeout = new Promise<Hit[]>(resolve => {
      timer = setTimeout(() => { resolve([]); controller.abort(); }, budget);
    });
    return await Promise.race([search(message, controller.signal), timeout]);
  } catch { return []; }
  finally { clearTimeout(timer); }
}

type GatewayManager = {
  status(): { backend: string; workspaceDir?: string; dbPath?: string; sources?: string[] };
  search(query: string, options: { signal: AbortSignal; sessionKey: string; sources: string[]; maxResults: number; minScore: number }): Promise<Hit[]>;
};
// Gateway services and turn hooks can load separate copies of the plugin and receive distinct API wrappers.
// Only the main group's current verified revision may reuse its gateway-owned manager and fact search.
const slot = Symbol.for('amadeus.group.vectors.v1');
type Prepared = {
  scope: Scope; active: () => boolean; manager: GatewayManager;
  facts(query:string,signal:AbortSignal): ReturnType<typeof searchFacts>;
};
const shared = globalThis as typeof globalThis & { [slot]?: Prepared };

async function acquireSearch(api: OpenClawPluginApi) {
  const specifier = 'openclaw/plugin-sdk/memory-host-search';
  const host = await import(specifier);
  const { manager } = await host.getActiveMemorySearchManager({ cfg: api.runtime.config.current(), agentId: 'main' });
  return manager as GatewayManager | null;
}

function compatible(manager:GatewayManager, file:string, scope:Scope) {
  const status = manager.status();
  return status?.backend === 'builtin' && status.workspaceDir === scope.dir && status.dbPath === file &&
    status.sources?.length === 1 && status.sources[0] === 'memory';
}

export async function prepareGroupVectors(api: OpenClawPluginApi, active: () => boolean, scope: Scope,
  acquire = acquireSearch) {
  const manager = await acquire(api);
  const file = join(api.runtime.agent.resolveAgentDir(api.config, 'main'), 'openclaw-agent.sqlite');
  if (!active()) return false;
  if (!manager || !compatible(manager,file,scope)) {
    delete shared[slot];
    return false;
  }
  const {dir,path,key,hash} = scope;
  shared[slot] = { scope:{dir,path,key,hash}, active, manager,
    facts:(query,signal) => searchFacts(api,scope,query,signal) };
  return true;
}

export function preparedGroupSearch(scope:Scope) {
  const handle = shared[slot];
  const saved = handle?.scope;
  if (handle && saved && handle.active() && saved.dir === scope.dir && saved.path === scope.path &&
      saved.key === scope.key && saved.hash === scope.hash) return handle;
}

export async function groupVectors(api: OpenClawPluginApi, scope: Scope, message: string): Promise<Hit[]> {
  let valid = false;
  let degraded = false;
  const result = await boundedSearch(async (query, signal) => {
    const prepared = preparedGroupSearch(scope);
    const file = join(api.runtime.agent.resolveAgentDir(api.config, 'main'), 'openclaw-agent.sqlite');
    const current = () => groupIndexState(file, scope.path, scope.hash) === 'current';
    if (!current()) return [];
    // A cold turn can reacquire the SDK manager inside the existing search deadline.
    const manager = prepared?.manager ?? await acquireSearch(api);
    if (!manager || signal.aborted || !compatible(manager,file,scope)) return [];
    const facts = await prepared?.facts(query,signal).catch(() => { degraded = true; return undefined; });
    if (signal.aborted) return [];
    const hits = facts?.length ? facts : await manager.search(query, {
      signal, sessionKey: scope.key, sources: ['memory'], maxResults: 64, minScore: 0,
    });
    valid = !signal.aborted && (!prepared || prepared.active()) && current() && Array.isArray(hits);
    return valid ? hits : [];
  }, message);
  memoryHealth(api,'lookup',valid && !degraded ? 'ok' : 'error');
  return result;
}
