import { posix, resolve } from 'node:path';
import type { OpenClawPluginApi } from 'openclaw/plugin-sdk/core';
import { configuredSessionWorkspaces, isOwnerDirectSession, ownerLookups, type OwnerDependencies } from './dm-digest.js';
import { canReadMemoryFile, FILE_BUDGET, FILE_FOR_SCOPE, groupMemoryHeader, isFactLine, managedSection, readManagedNote, readMemoryHeader, readSearchSource, SECTION_END, SECTION_START } from './memory-store.js';
import { chatKind, groupMemoryRelativePath } from './remember.js';

/**
 * Owner private memory stays in the owner's own direct session.
 * Group chats and everyone else's direct chats still see shared notes.
 * The private preference text itself is not stored here.
 */
export const PRIVATE_MEMORY_TOOLS = ['memory_search', 'memory_get'] as const;
export const PRIVATE_SESSION_TOOLS = ['sessions_history', 'sessions_search', 'sessions_list'] as const;

const HEADER_BYTES = 1800;

export type MemoryVisibility = 'private' | 'shared' | 'unknown';

/** Path-only decision. `unknown` means a session log that has to be classified from its header. */
export function structuralMemoryVisibility(path: string): MemoryVisibility {
  const normalized = path.replaceAll('\\', '/').trim();
  if (!normalized) return 'shared';
  const file = normalized.split('/').pop()?.toLowerCase() ?? '';
  if (file === 'memory.md' || file.startsWith('owner-dm-preferences')) return 'private';
  if (normalized.split('/').includes('.amadeus-private')) return 'private';
  if (normalized.split('/').includes('dreaming')) return 'private';
  if (file === 'user.md' || file.includes('group')) return 'shared';
  if (normalized.split('/').includes('memory') && file.endsWith('.md')) return 'unknown';
  return 'shared';
}

/** Direct-session logs are private; group logs are shared; anything else stays unknown. */
export function visibilityFromHeader(header: string): MemoryVisibility {
  const match = /Session Key\*?\*?\s*:\s*(\S+)/u.exec(header);
  if (!match?.[1]) return 'unknown';
  const kind = chatKind(match[1]);
  if (kind === 'direct') return 'private';
  if (kind === 'group') return 'shared';
  return 'unknown';
}

/** True when this path is owner-private. Unreadable session logs fail closed. */
export function createPathClassifier(workspaceDirs: readonly string[]): (path: string) => boolean {
  const cache = new Map<string, boolean>();
  return (path: string) => {
    const normalized = path.replaceAll('\\', '/').replace(/^\.\//u, '');
    const structural = structuralMemoryVisibility(normalized);
    if (structural !== 'unknown') return structural === 'private';
    const cached = cache.get(normalized);
    if (cached !== undefined) return cached;
    let visibility: MemoryVisibility = 'unknown';
    for (const dir of workspaceDirs) {
      const header = readMemoryHeader(dir, normalized, HEADER_BYTES);
      if (!header) continue;
      visibility = visibilityFromHeader(header);
      if (visibility !== 'unknown') break;
    }
    const isPrivate = visibility !== 'shared';
    cache.set(normalized, isPrivate);
    return isPrivate;
  };
}

/**
 * A direct-session target is hidden unless the caller is the verified owner
 * and the target is that same owner's direct session. `current` is this session.
 */
export function privateSessionTargetHidden(callerKey: unknown, targetKey: string, owner: string | undefined): boolean {
  const target = targetKey.trim();
  if (!target || target === 'current') return false;
  if (chatKind(target) !== 'direct') return false;
  return !isOwnerDirectSession(callerKey, owner) || !isOwnerDirectSession(target, owner);
}

export interface Redaction {
  value: unknown;
  removed: number;
}

function referenceHidden(reference: string, pathIsPrivate: (path: string) => boolean, callerKey: unknown, owner: string | undefined): boolean {
  if (reference.startsWith('agent:')) return privateSessionTargetHidden(callerKey, reference, owner);
  const path = posix.normalize(reference.replaceAll('\\', '/').trim());
  if (posix.isAbsolute(path) || path === '..' || path.startsWith('../')) return true;
  if (path.toLowerCase().startsWith('memory/sessions/')) {
    return typeof callerKey !== 'string' || chatKind(callerKey) !== 'group' || groupMemoryRelativePath(callerKey) !== path;
  }
  return pathIsPrivate(path);
}

interface RetrievalHit {
  source?: 'memory' | 'sessions';
  path?: string;
  sessionKey?: string;
  snippet?: string;
  startLine?: number;
  endLine?: number;
}

type MemoryChunk = Required<Pick<RetrievalHit, 'snippet' | 'startLine' | 'endLine'>> & { text: string };
type ChunkMemory = (content: string, perEntry: boolean) => MemoryChunk[];

function groupFactSnippet(chunk: MemoryChunk, chunks: MemoryChunk[], lines: string[], query: string) {
  const normalizedQuery = query.normalize('NFC').trim();
  const words = normalizedQuery.match(/[\p{L}\p{N}_]+/gu);
  if (!words) return undefined;
  const phrase = normalizedQuery.toLowerCase();
  const terms = chunk.text.normalize('NFC').toLowerCase().includes(phrase)
    ? [phrase]
    : words.map(term => term.toLowerCase());
  const start = lines.findIndex(line => line.trim() === SECTION_START);
  const end = lines.findIndex(line => line.trim() === SECTION_END);
  if (start < 0 || end <= start) return undefined;
  for (const [offset, raw] of chunk.text.split('\n').entries()) {
    const index = chunk.startLine - 1 + offset;
    if (index <= start || index >= end || index >= chunk.endLine) continue;
    const source = lines[index];
    if (!source || !raw) continue;
    const line = source.replace(/\r$/u, '');
    if (!isFactLine(line) || line.length > 700) continue;
    const normalized = raw.normalize('NFC').toLowerCase();
    if (!terms.every(term => normalized.includes(term))) continue;
    if (source !== raw) {
      if (offset !== 0 || !source.endsWith(raw)) continue;
      const previous = chunks[chunks.indexOf(chunk) - 1];
      if (previous?.endLine !== chunk.startLine || previous.text.split('\n').at(-1) !== source) continue;
    }
    if (chunk.snippet.includes(line) && !chunks.some(other =>
      other !== chunk && other.startLine <= index + 1 && other.endLine >= index + 1)) return undefined;
    return { startLine: index + 1, endLine: index + 1, snippet: line };
  }
}

function memorySourceVerifier(workspaceDir: string | undefined, chunks: ChunkMemory, query: string) {
  const files = new Map<string, { content: string; lines: string[]; chunks?: MemoryChunk[] }>();
  const seenFacts = new Set<string>();
  let lastLargeFile: string | undefined;
  return async (hit: RetrievalHit): Promise<RetrievalHit | undefined> => {
    const { source, path, snippet, startLine, endLine } = hit;
    if (source !== 'memory' || !path || !snippet) return hit;
    if (!workspaceDir || !startLine || !endLine || startLine < 1 || endLine < startLine) return undefined;
    let current = files.get(path);
    if (current === undefined) {
      const file = await readSearchSource(workspaceDir, path);
      const content = file?.content ?? '';
      current = { content, lines: content.split('\n') };
      if (file?.large) {
        if (lastLargeFile) files.delete(lastLargeFile);
        lastLargeFile = path;
      }
      files.set(path, current);
    }
    if (!current.content || endLine > current.lines.length) return undefined;
    const exact = current.lines.slice(startLine - 1, endLine).join('\n') === snippet;
    const group = query && path.startsWith('memory/sessions/');
    if (exact && !group) return hit;
    if (typeof chunks !== 'function') return exact ? hit : undefined;
    const perEntry = path === FILE_FOR_SCOPE.private || path === FILE_FOR_SCOPE.public;
    current.chunks ??= chunks(current.content, perEntry);
    const match = current.chunks.find((chunk) => chunk.startLine === startLine && chunk.endLine === endLine && chunk.snippet === snippet);
    if (!match) return exact ? hit : undefined;
    if (!group || !match.text) return hit;
    const fact = groupFactSnippet(match, current.chunks, current.lines, query);
    if (!fact) return hit;
    const key = path + ':' + fact.startLine;
    if (seenFacts.has(key)) return undefined;
    seenFacts.add(key);
    return { ...hit, ...fact };
  };
}

function hitHidden(hit: RetrievalHit, pathIsPrivate: (path: string) => boolean, callerKey: unknown, owner: string | undefined): boolean {
  const path = typeof hit.path === 'string' ? hit.path.trim() : '';
  if (hit.source === 'memory' && !path) return true;
  if (path && referenceHidden(path, pathIsPrivate, callerKey, owner)) return true;
  return typeof hit.sessionKey === 'string' && referenceHidden(hit.sessionKey, pathIsPrivate, callerKey, owner);
}

/** Drop private hits from a memory or session tool payload. Shared hits stay. */
export function redactPrivateRetrieval(
  value: unknown,
  pathIsPrivate: (path: string) => boolean,
  callerKey: unknown,
  owner: string | undefined,
): Redaction {
  if (!value || typeof value !== 'object') return { value, removed: 0 };
  if (Array.isArray(value)) {
    let removed = 0;
    const items = value.map((item) => {
      const redacted = redactPrivateRetrieval(item, pathIsPrivate, callerKey, owner);
      removed += redacted.removed;
      return redacted.value;
    });
    return { value: items, removed };
  }
  const record = value as Record<string, unknown>;
  let removed = 0;
  const next: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(record)) {
    if (key === 'results' && Array.isArray(entry)) {
      const kept = [];
      for (const item of entry) {
        if (item && typeof item === 'object' && hitHidden(item, pathIsPrivate, callerKey, owner)) {
          removed += 1;
          continue;
        }
        kept.push(item);
      }
      next.results = kept;
      continue;
    }
    next[key] = entry;
  }
  const path = typeof next.path === 'string' ? next.path : '';
  if (path && referenceHidden(path, pathIsPrivate, callerKey, owner) && ('text' in next || 'snippet' in next)) {
    removed += 1;
    if ('text' in next) next.text = '';
    if ('snippet' in next) next.snippet = '';
    next.status = 'unavailable';
    next.privateMemory = 'hidden';
  }
  return { value: next, removed };
}

interface ToolResultMessage {
  content?: unknown;
  details?: unknown;
}

function rewriteJsonText(text: string, pathIsPrivate: (path: string) => boolean, callerKey: unknown, owner: string | undefined): { text: string; removed: number } {
  try {
    const parsed = JSON.parse(text) as unknown;
    const redacted = redactPrivateRetrieval(parsed, pathIsPrivate, callerKey, owner);
    if (!redacted.removed) return { text, removed: 0 };
    return { text: JSON.stringify(redacted.value, null, 2), removed: redacted.removed };
  } catch {
    return { text, removed: 0 };
  }
}

/** Rewrite one persisted tool result. Returns the same object when nothing private was present. */
export function redactToolResultMessage<T extends ToolResultMessage>(
  message: T,
  pathIsPrivate: (path: string) => boolean,
  callerKey: unknown,
  owner: string | undefined,
): { message: T; removed: number } {
  let removed = 0;
  let details = message.details;
  if (details && typeof details === 'object') {
    const redacted = redactPrivateRetrieval(details, pathIsPrivate, callerKey, owner);
    removed += redacted.removed;
    details = redacted.value;
  }
  const content = message.content;
  if (typeof content === 'string') {
    const rewritten = rewriteJsonText(content, pathIsPrivate, callerKey, owner);
    removed += rewritten.removed;
    if (!removed) return { message, removed: 0 };
    return { message: { ...message, content: rewritten.text, details } as T, removed };
  }
  if (!Array.isArray(content)) {
    if (!removed) return { message, removed: 0 };
    return { message: { ...message, details } as T, removed };
  }
  const nextContent = content.map((part) => {
    if (!part || typeof part !== 'object' || typeof (part as { text?: unknown }).text !== 'string') return part;
    const rewritten = rewriteJsonText((part as { text: string }).text, pathIsPrivate, callerKey, owner);
    removed += rewritten.removed;
    return rewritten.removed ? { ...(part as Record<string, unknown>), text: rewritten.text } : part;
  });
  if (!removed) return { message, removed: 0 };
  return { message: { ...message, content: nextContent, details } as T, removed };
}

function targetSessionKey(params: Record<string, unknown> | undefined): string {
  const value = params?.sessionKey;
  return typeof value === 'string' ? value : '';
}

function memoryPath(params: Record<string, unknown> | undefined): string {
  const value = params?.path ?? params?.relPath;
  return typeof value === 'string' ? value : '';
}

export interface PrivateMemoryDependencies extends OwnerDependencies {
  classifyPath?: (path: string) => boolean;
}

interface SearchContext {
  sessionKey: string | undefined;
  agentId: string;
  workspaceDir: string | undefined;
}

interface MemorySearchRequest extends SearchContext {
  query: string;
  hits: readonly RetrievalHit[];
  limit: number;
  chunks: ChunkMemory;
}

export function registerPrivateMemoryGuard(api: OpenClawPluginApi, dependencies: PrivateMemoryDependencies = {}): void {
  const owner = ownerLookups(api, dependencies);
  const classifier = (sessionKey: string | undefined, digits: string | undefined, dirs?: string[]) => {
    if (isOwnerDirectSession(sessionKey, digits)) return () => false;
    return dependencies.classifyPath ?? createPathClassifier(dirs ?? configuredSessionWorkspaces(api, sessionKey));
  };
  const access = async ({ sessionKey: caller, agentId, workspaceDir }: SearchContext) => {
    const dirs = workspaceDir && agentId
      ? configuredSessionWorkspaces(api, caller, { agentId }).filter((dir) => resolve(dir) === resolve(workspaceDir))
      : [];
    const sessionKey = dirs.length ? caller : undefined;
    const digits = chatKind(sessionKey) === 'direct' ? await owner.get() : undefined;
    return { sessionKey, digits, dirs, pathIsPrivate: classifier(sessionKey, digits, dirs) };
  };
  Object.assign(globalThis, {
    async __amadeusReadVisibleNotesV1(context: SearchContext) {
      const { sessionKey, digits, dirs, pathIsPrivate } = await access(context);
      const dir = dirs[0];
      if (!sessionKey || !dir || chatKind(sessionKey) === 'other') return [];
      const paths = [FILE_FOR_SCOPE.public, chatKind(sessionKey) === 'group' ? groupMemoryRelativePath(sessionKey) : FILE_FOR_SCOPE.private];
      const notes = [];
      for (const path of paths) {
        if (referenceHidden(path, pathIsPrivate, sessionKey, digits)) continue;
        try {
          const note = readManagedNote(dir, path);
          // Legacy headerless group notes were bounded. Only attributed notes may grow beyond that.
          if (note && path === groupMemoryRelativePath(sessionKey)) {
            const header = groupMemoryHeader(sessionKey);
            if (note.content.length > FILE_BUDGET.public && note.content.slice(0, header.length) !== header) continue;
          }
          const section = note && managedSection(note.content);
          if (note && section && section !== 'invalid') notes.push(note);
        } catch {
          continue;
        }
      }
      return notes;
    },
    async __amadeusFilterMemorySearchHitsV1(request: MemorySearchRequest) {
      const { hits, limit, chunks } = request;
      const { sessionKey, digits, dirs, pathIsPrivate } = await access(request);
      const current = memorySourceVerifier(dirs[0], chunks, request.query);
      const results: RetrievalHit[] = [];
      let withheld = 0;
      for (const hit of hits) {
        const verified = hitHidden(hit, pathIsPrivate, sessionKey, digits) ? undefined : await current(hit);
        if (verified) results.push(verified);
        else withheld++;
        if (results.length >= limit) break;
      }
      return { results, withheld };
    },
  });
  api.on('before_tool_call', async (event, context) => {
    const path = event.toolName === 'memory_get' ? memoryPath(event.params) : '';
    const target = (PRIVATE_SESSION_TOOLS as readonly string[]).includes(event.toolName) ? targetSessionKey(event.params) : '';
    if (!path && chatKind(target) !== 'direct') return undefined;
    const { sessionKey } = context;
    const digits = chatKind(sessionKey) === 'direct' ? await owner.get() : undefined;
    if (path) {
      const dirs = configuredSessionWorkspaces(api, sessionKey, { agentId: context.agentId });
      const relative = posix.normalize(path.replaceAll('\\', '/').trim());
      if (!dirs[0] || referenceHidden(relative, classifier(sessionKey, digits, dirs), sessionKey, digits)
        || !await canReadMemoryFile(dirs[0], relative)) {
        return { block: true, blockReason: 'private memory is not available in this session' };
      }
    }
    if (privateSessionTargetHidden(sessionKey, target, digits)) {
      return { block: true, blockReason: 'private session history is not available in this session' };
    }
    return undefined;
  });
  api.on('tool_result_persist', (event, context) => {
    const toolName = event.toolName ?? context.toolName ?? '';
    const watched = (PRIVATE_MEMORY_TOOLS as readonly string[]).includes(toolName) || (PRIVATE_SESSION_TOOLS as readonly string[]).includes(toolName);
    if (!watched) return undefined;
    const { sessionKey } = context;
    const digits = chatKind(sessionKey) === 'direct' ? owner.getSync() : undefined;
    const redacted = redactToolResultMessage(event.message as ToolResultMessage, classifier(sessionKey, digits), sessionKey, digits);
    if (!redacted.removed) return undefined;
    api.logger.info(`amadeus private memory hidden tool=${toolName} removed=${redacted.removed}`);
    return { message: redacted.message as typeof event.message };
  });
}
