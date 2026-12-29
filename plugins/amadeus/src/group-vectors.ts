import { join } from 'node:path';
import type { OpenClawPluginApi } from 'openclaw/plugin-sdk/core';
import { groupIndexState } from './group-index.js';

type Hit = { source: string; path: string; startLine: number; endLine: number; vectorScore?: number };
type Scope = { dir: string; path: string; key: string; hash: string };
type Search = (message: string, signal: AbortSignal) => Promise<Hit[]>;

// Only rank references. Never copy search snippets into the prompt.
export function vectorOrder(rows: { line: number; text: string }[], path: string, hits: Hit[], explicit: boolean) {
  const picked = new Set<number>();
  const ranges = hits.filter(h => h.source === 'memory' && h.path === path &&
    Number.isFinite(h.vectorScore) && h.vectorScore! > 0 && Number.isSafeInteger(h.startLine) &&
    Number.isSafeInteger(h.endLine) && h.startLine > 0 && h.endLine >= h.startLine)
    .sort((a,b) => b.vectorScore! - a.vectorScore!);
  for (const hit of ranges.slice(0, 6)) {
    for (const row of rows) if (row.line >= hit.startLine && row.line <= hit.endLine) picked.add(row.line);
  }
  const first = rows.filter(row => picked.has(row.line));
  if (!first.length) return rows;
  return explicit ? first.concat(rows.filter(row => !picked.has(row.line))) : first;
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
const ready = new WeakMap<OpenClawPluginApi, GatewayManager>();

// The gateway owns this shared manager. Acquire it on the index worker, outside the reply deadline.
export async function prepareGroupVectors(api: OpenClawPluginApi, active: () => boolean) {
  const specifier = 'openclaw/plugin-sdk/memory-host-search';
  const host = await import(specifier);
  const { manager } = await host.getActiveMemorySearchManager({ cfg: api.runtime.config.current(), agentId: 'main' });
  if (!active()) return false;
  if (manager) ready.set(api, manager);
  else ready.delete(api);
  return Boolean(manager);
}

export async function groupVectors(api: OpenClawPluginApi, scope: Scope, message: string): Promise<Hit[]> {
  return boundedSearch(async (query, signal) => {
    const manager = ready.get(api);
    if (!manager) return [];
    const file = join(api.runtime.agent.resolveAgentDir(api.config, 'main'), 'openclaw-agent.sqlite');
    const current = () => groupIndexState(file, scope.path, scope.hash) === 'current';
    if (!current()) return [];
    const status = manager.status();
    if (signal.aborted || status?.backend !== 'builtin' || status.workspaceDir !== scope.dir ||
        status.dbPath !== file || status.sources?.length !== 1 || status.sources[0] !== 'memory') return [];
    const hits = await manager.search(query, {
      signal, sessionKey: scope.key, sources: ['memory'], maxResults: 64, minScore: 0,
    });
    return !signal.aborted && current() && Array.isArray(hits) ? hits : [];
  }, message);
}
