import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { OpenClawPluginApi } from 'openclaw/plugin-sdk/core';
import type { AmadeusConfig } from './config.js';
import { configuredSessionWorkspaces } from './dm-digest.js';
import { mainLabGroup } from './lab-events.js';
import { contentHash, groupMemoryHeader, managedSection, type NoteOrigin, readManagedNote } from './memory-store.js';
import { groupMemoryRelativePath, readGroupProvenance } from './remember.js';

type Manager = {
  status(): { backend: string; workspaceDir?: string; dbPath?: string; sources?: string[] };
  sync?(params: { reason: string; force: false }): Promise<void>;
  close?(): Promise<void>;
};

async function acquire(api: OpenClawPluginApi): Promise<Manager | null> {
  // A transient manager inspects disk even if no search has initialized the gateway watcher.
  const specifier = 'openclaw/plugin-sdk/memory-host-search';
  const host = await import(specifier);
  const { manager } = await host.getActiveMemorySearchManager({
    cfg: api.runtime.config.current(), agentId: 'main', purpose: 'cli', inspectSources: true,
  });
  return manager;
}

// Read only the derived state. OpenClaw owns chunking, embeddings, locking and publication.
export function groupIndexState(file: string, path: string, hash: string) {
  const result = inspectGroupIndex(file,path,hash);
  return typeof result === 'number' ? 'current' : result;
}

function inspectGroupIndex(file: string, path: string, hash: string) {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    db.exec('BEGIN');
    const table = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?");
    if (!table.get('memory_index_sources')) return 'stale';
    const row = db.prepare("SELECT hash FROM memory_index_sources WHERE source='memory' AND path=?").get(path);
    if (row?.hash !== hash) return 'stale';
    if (!table.get('memory_index_chunks_vec_rowids')) return 'incomplete';
    const counts = db.prepare(`SELECT count(*) AS chunks, count(v.id) AS vectors
      FROM memory_index_chunks c LEFT JOIN memory_index_chunks_vec_rowids v ON v.id=c.id
      WHERE c.source='memory' AND c.path=?`).get(path);
    return typeof counts?.chunks === 'number' && counts.chunks > 0 && counts.chunks === counts.vectors ? counts.chunks : 'incomplete';
  } finally { db.close(); }
}

export async function reconcileGroupIndex(api: OpenClawPluginApi, config: AmadeusConfig, active: () => boolean,
  open = acquire, provenance = readGroupProvenance,
  onCurrent?: (scope: {dir:string;path:string;key:string;hash:string;origin:NoteOrigin}, trusted: () => Promise<boolean>, chunks:number) => Promise<void>) {
  const group = mainLabGroup(config.labChatterGroupTargetFile);
  if (!group || !active()) return 'inactive';
  const key = `agent:main:whatsapp:group:${group}:thread:whatsapp-account-${config.ownerWhatsappAccountId}`;
  const [workspaceDir] = configuredSessionWorkspaces(api, key);
  if (!workspaceDir) return 'inactive';
  const path = groupMemoryRelativePath(key);
  const file = join(api.runtime.agent.resolveAgentDir(api.config, 'main'), 'openclaw-agent.sqlite');
  const note = readManagedNote(workspaceDir, path);
  if (!note) return 'inactive';
  const hash = contentHash(note.content);
  const section = managedSection(note.content);
  const header = groupMemoryHeader(key);
  if (!section || section === 'invalid' || note.content.slice(0, header.length) !== header) return 'unverified';
  const current = () => active() && mainLabGroup(config.labChatterGroupTargetFile) === group &&
    configuredSessionWorkspaces(api, key)[0] === workspaceDir && readManagedNote(workspaceDir, path)?.content === note.content;
  const verified = async () => {
    const origin = await provenance(workspaceDir, path);
    return origin?.originClass === 'agent' && origin.sessionKey === key && origin.fileHash === hash && current() ? origin : undefined;
  };
  const trusted = async () => Boolean(await verified());
  const origin = await verified();
  if (!origin) return 'unverified';
  const state = inspectGroupIndex(file, path, hash);
  if (typeof state === 'number') {
    await onCurrent?.({ dir:workspaceDir,path,key,hash,origin },trusted,state);
    return 'current';
  }
  const manager = await open(api);
  if (!manager) return 'unavailable';
  try {
    const status = manager.status();
    if (status.backend !== 'builtin' || status.workspaceDir !== workspaceDir || status.dbPath !== file ||
        status.sources?.length !== 1 || status.sources[0] !== 'memory' || !manager.sync) return 'unavailable';
    if (!await trusted()) return 'changed';
    await manager.sync({ reason: 'amadeus-group-memory', force: false });
  } finally { await manager.close?.(); }
  if (!await trusted()) return 'changed';
  const after = inspectGroupIndex(file, path, hash);
  if (typeof after !== 'number') return after;
  await onCurrent?.({ dir:workspaceDir,path,key,hash,origin },trusted,after);
  return 'synced';
}

export function registerGroupIndex(api: OpenClawPluginApi, config: AmadeusConfig, check = reconcileGroupIndex) {
  let generation = 0;
  let timer: NodeJS.Timeout | undefined;
  api.registerService({
    id: 'amadeus-group-memory-index',
    start() {
      if (timer) clearTimeout(timer);
      const id = ++generation;
      const active = () => generation === id;
      let delay = 60_000;
      let previous: string | undefined;
      const tick = async () => {
        if (!active()) return;
        const status = await check(api, config, active).catch(() => 'error');
        if (!active()) return;
        const failed = !['current','synced','inactive','changed'].includes(status);
        if (status !== previous || status === 'synced') {
          const message = 'amadeus group memory index status=' + status;
          if (failed) api.logger.warn(message);
          else api.logger.info(message);
        }
        previous = status;
        delay = failed ? Math.min(delay * 2, 15 * 60_000) : 60_000;
        timer = setTimeout(tick, delay);
        timer.unref();
      };
      void tick();
    },
    stop() {
      generation++;
      if (timer) clearTimeout(timer);
      timer = undefined;
    },
  });
}
