import { createHash, randomBytes } from 'node:crypto';
import { closeSync, constants, fstatSync, openSync, readSync, realpathSync, type Stats } from 'node:fs';
import { chown, mkdir, open, rename, rm } from 'node:fs/promises';
import { dirname, join, sep } from 'node:path';
import { FsSafeError, root } from 'openclaw/plugin-sdk/infra-runtime';
import { mutationSlots } from './group-game.js';
import type { Infer } from './intent/structured.js';

import { dayValidator, shanghaiDay, validDay } from './memory-calendar.js';

export type MemoryScope = 'private' | 'public';
export type PrivateFact = { day: string; text: string; automatic: boolean };
export type MemoryMutation =
  | { action: 'add' | 'forget'; text: string; previousText?: never }
  | { action: 'replace'; text: string; previousText: string };
export type NoteOrigin = { originClass: string; fileHash: string; sessionKey?: string };
export type ProvenanceStatus = 'recorded' | 'unavailable' | 'unchanged';

export const SECTION_TITLE = '## 近期记住（由 remember 写入）';
export const SECTION_START = '<!-- amadeus-remember:start -->';
export const SECTION_END = '<!-- amadeus-remember:end -->';
export const MAX_ENTRY_CHARS = 300;
export const SECTION_BUDGET: Record<MemoryScope, number> = { private: 3000, public: 1200 };
/** Bootstrap file ceilings only. Session notes are never injected wholesale. */
export const FILE_BUDGET: Record<MemoryScope, number> = { private: 16000, public: 6000 };
const AUTOMATIC_BUDGET = 4000;
const COMPACT_PREFIX = '- (较早，已压缩) ';
const COMPACT_SEPARATOR = '；';

export const FILE_FOR_SCOPE: Record<MemoryScope, string> = { private: 'MEMORY.md', public: 'USER.md' };

/** Host provenance recorder; the patched runtime exposes it, tests inject a model of the store. */
export type ProvenanceMarker = (params: {
  workspaceDir: string;
  relativePath: string;
  contentBefore?: string;
  requirePriorRecord?: boolean;
  contentAfter: string;
  observedAt: number;
  sessionId?: string;
  sessionKey?: string;
}) => Promise<(() => Promise<void>) | undefined>;

export type ObservationEntry = {
  text: string;
  renewDate?: boolean;
  supersedes?: readonly PrivateFact[];
  revise?: boolean;
};

type Observation = {
  action: 'observe';
  scope: 'private';
  relativePath?: never;
  initialHeader?: never;
  observedAtMs: number;
  stillCurrent(): boolean;
  entries(previous: readonly PrivateFact[]): readonly ObservationEntry[];
  markProvenance: ProvenanceMarker;
};

export type RememberRequest = {
  workspaceDir: string;
  now?: Date;
  sessionId?: string;
  sessionKey?: string;
} & (Observation | MemoryMutation & {
  scope: MemoryScope;
  relativePath?: string;
  initialHeader?: string;
  dailyGroup?: { reviewed?: boolean; snapshot: string; additional: string[]; current(): boolean };
  classifyGroup?: Infer;
  verifyGroup?: (hash:string) => Promise<boolean>;
  markProvenance?: ProvenanceMarker | undefined;
});

export type RememberResult =
  | { ok: true; status: 'added' | 'duplicate' | 'forgotten' | 'replaced'; file: string; scope: MemoryScope; compacted?: boolean; removed?: number; provenance: ProvenanceStatus }
  | { ok: false; status: 'refused'; reason: RefusalReason; message: string };

export type RefusalReason =
  | 'invalid_request'
  | 'automatic_refused'
  | 'group_provenance_failed'
  | 'invalid_managed_section'
  | 'unsafe_path'
  | 'ambiguous_match'
  | 'empty_text'
  | 'text_too_long'
  | 'text_unsafe'
  | 'public_text_unsafe'
  | 'not_found'
  | 'file_too_large'
  | 'concurrent_edit';

const refusals: Record<RefusalReason, string> = {
  automatic_refused: '未满足自动记录条件，没有写入。',
  group_provenance_failed: '无法确认或记录本群记忆的来源，本次没有改动，请稍后重试。',
  invalid_managed_section: '记忆区块的标记或换行异常，请先检查文件，这次没有写入。',
  invalid_request: '请检查操作、范围和文本。仅更正时需要 previousText 填完整旧句。',
  unsafe_path: '无法确认记忆文件归属，未写入。',
  ambiguous_match: '找到多条相同的旧记忆，无法确定要改哪一条，没有改动。',
  empty_text: '没有可记录的内容。',
  text_too_long: `单条记忆不能超过 ${MAX_ENTRY_CHARS} 个字，请先概括再记。`,
  text_unsafe: '内容含有密钥、凭据或疑似指令格式，不能写入记忆。',
  public_text_unsafe: '公开记忆不能包含号码、邮箱、链接、群或账号标识，请改为私有或去掉这些信息。',
  not_found: '没有找到匹配的已记录内容，没有改动。',
  file_too_large: '记忆文件已接近容量上限，需要先清理旧内容，这次没有写入。',
  concurrent_edit: '记忆文件正在被同时修改，这次没有写入，请稍后重试。',
};

export function refuse(reason: RefusalReason): RememberResult {
  return { ok: false, status: 'refused', reason, message: refusals[reason] };
}

const SECRET_PATTERN = /(sk-[A-Za-z0-9]{12,}|api[_-]?key|access[_-]?token|bearer\s+[A-Za-z0-9._-]{12,}|password|passwd|密码|口令|私钥|-----BEGIN)/iu;
const MARKUP_PATTERN = /(<!--|-->|<\/?[a-z][^>]*>|^\s*#{1,6}\s)/iu;
const PUBLIC_UNSAFE_PATTERN = /(\+?\d[\d\s-]{6,}\d|[\w.+-]+@[\w-]+\.[\w.-]+|https?:\/\/|www\.|@g\.us|@s\.whatsapp\.net|whatsapp:|telegram:|kook)/iu;

/** One-line, markup-free text; returns the cleaned text or the refusal reason. */
export function sanitizeEntry(raw: string, scope: MemoryScope): { text: string } | { reason: RefusalReason } {
  // eslint-disable-next-line no-control-regex
  const flat = raw.replace(/[\u0000-\u001f\u007f\u2028\u2029]+/gu, ' ').replace(/\s+/gu, ' ').trim().replace(/^[-*>•]+\s*/u, '');
  if (!flat) return { reason: 'empty_text' };
  if (flat.length > MAX_ENTRY_CHARS) return { reason: 'text_too_long' };
  return checkTextSafety(flat, scope);
}

export function checkTextSafety(flat: string, scope: MemoryScope): { text: string } | { reason: RefusalReason } {
  if (SECRET_PATTERN.test(flat) || MARKUP_PATTERN.test(flat)) return { reason: 'text_unsafe' };
  if (scope === 'public' && PUBLIC_UNSAFE_PATTERN.test(flat.replace(/\d{4}-\d{2}-\d{2}/gu, ''))) return { reason: 'public_text_unsafe' };
  return { text: flat };
}

function normalizeForCompare(value: string): string {
  return value.normalize('NFKC').toLowerCase().trim()
    .replace(/(?<=\p{Script=Han}),(?=\p{Script=Han})/gu, '')
    .replace(/[。、,!?;.]+$/u, '').trimEnd();
}

type Lookup = (text:string) => string | undefined;

function containsFact(bullets: string[], text: string, weeklyKey?: Lookup): boolean {
  const slot = weeklyKey?.(text);
  const key = normalizeForCompare(text);
  if (!key) return false;
  return bullets.some(line => factEntries(line).some((entry) => {
    const prior = weeklyKey?.(entry);
    return slot || prior ? slot === prior : normalizeForCompare(entry) === key;
  }));
}

function factEntries(line: string) {
  const bullet = line.replace(/\r?\n$/u, '');
  if (!isFactLine(bullet)) return [];
  return bullet.startsWith(COMPACT_PREFIX) ? bullet.slice(COMPACT_PREFIX.length).split(COMPACT_SEPARATOR) : [bulletText(bullet)];
}

interface Section {
  before: string;
  lines: string[];
  revisedAtMs: number;
  after: string;
  newline: string;
}

function newSection(content: string): Section {
  let before = content;
  if (before && !before.endsWith('\n')) before += '\n';
  if (before && !before.endsWith('\n\n')) before += '\n';
  return { before: before + SECTION_TITLE + '\n', lines: [], revisedAtMs: 0, after: '\n', newline: '\n' };
}

export function managedSection(content: string) {
  const start = content.indexOf(SECTION_START);
  const end = content.indexOf(SECTION_END);
  if (start === -1 && end === -1) return undefined;
  if (start === -1 || end < start || content.indexOf(SECTION_START, start + 1) !== -1 ||
      content.indexOf(SECTION_END, end + 1) !== -1) return 'invalid';
  const body = content.slice(start + SECTION_START.length, end);
  if (!/^\r?\n/u.test(body) || !body.endsWith('\n') || /\r(?!\n)|[\u2028\u2029]/u.test(body)) return 'invalid';
  const header = /^\r?\n<!--@([a-z0-9]{8,10})-->\r?\n/u.exec(body);
  if (body.includes('<!--@', header?.[0].length ?? 0)) return 'invalid';
  const revisedAtMs = header ? Number.parseInt(header[1]!, 36) : 0;
  if (header && !revisedAtMs) return 'invalid';
  return { start, end, body, revisedAtMs };
}

function splitSection(content: string): Section | 'invalid' | undefined {
  const section = managedSection(content);
  if (!section || section === 'invalid') return section;
  const { start, end, body, revisedAtMs } = section;
  const newline = body.startsWith('\r\n') ? '\r\n' : '\n';
  const inner = body.replace(/^\r?\n/u, '');
  const lines = inner.match(/[^\n]*\n/gu) ?? [];
  if (revisedAtMs) lines.shift();
  return { before: content.slice(0, start), lines, revisedAtMs, after: content.slice(end + SECTION_END.length), newline };
}

function assemble(section: Section, lines: string[]): string {
  const marker = section.revisedAtMs ? `<!--@${section.revisedAtMs.toString(36).padStart(8, '0')}-->${section.newline}` : '';
  return section.before + SECTION_START + section.newline + marker + lines.join('') + SECTION_END + section.after;
}

const DATED_PREFIX = /^- \((\d{4}-\d{2}-\d{2})( 自动| 汇总)?\) /u;

function isAutomatic(line: string): boolean {
  return DATED_PREFIX.exec(line)?.[2] === ' 自动';
}

function datedFacts(lines: string[], scope: MemoryScope, positions?: number[]): PrivateFact[] {
  const facts: PrivateFact[] = [];
  const valid = dayValidator();
  for (const [index, line] of lines.entries()) {
    const match = DATED_PREFIX.exec(line);
    if (!match || (scope !== 'public' && match[2] === ' 汇总')) continue;
    const day = match[1]!;
    if (!valid(day)) continue;
    const text = line.slice(match[0].length).replace(/\r?\n$/u, '');
    const clean = sanitizeEntry(text, scope);
    if ('text' in clean && clean.text === text) {
      positions?.push(index);
      facts.push({ day, text, automatic: match[2] === ' 自动' });
    }
  }
  return facts;
}

export function readPrivateFacts(workspaceDir: string): PrivateFact[];
export function readPrivateFacts(workspaceDir: string, source: NoteOrigin | null): PrivateFact[] | undefined;
export function readPrivateFacts(workspaceDir: string, source?: NoteOrigin | null) {
  return readSnapshot(workspaceDir, source)?.rows;
}

type Snapshot = { hash: string | undefined; rows: PrivateFact[]; revisedAtMs: number };

export function privateFactReader(workspaceDir: string) {
  let last: Snapshot | undefined;
  return (source: NoteOrigin | null) => {
    last = readSnapshot(workspaceDir, source, last);
    return last;
  };
}

export function groupMemoryHeader(sessionKey: string) {
  return `# 群聊独立记忆\n\nSession Key: ${sessionKey}\n\n`;
}

export function readGroupRows(workspaceDir: string, path: string, sessionKey: string, source: NoteOrigin, sentAt: number, verified?: (text:string)=>boolean) {
  const lines: number[] = [];
  return readGroupFacts(workspaceDir, path, sessionKey, source, sentAt, false, lines, verified)
    .map((text, i) => ({ line: lines[i]!, text }));
}

export function readGroupFacts(workspaceDir: string, path: string, sessionKey: string, source: NoteOrigin, sentAt: number,
  strict = false, lines?: number[], verified?: (text:string)=>boolean) {
  function unavailable(): string[] {
    if (strict) throw new Error('unverified group memory');
    return [];
  }
  if (source.originClass !== 'agent' || source.sessionKey !== sessionKey) return unavailable();
  const content = readManagedNote(workspaceDir, path)?.content;
  if (!content || sha256(content) !== source.fileHash || !content.startsWith(groupMemoryHeader(sessionKey))) return unavailable();
  const section = splitSection(content);
  if (!section || section === 'invalid') return unavailable();
  const today = shanghaiDay(sentAt);
  const firstLine = section.before.split('\n').length + 1 + Number(Boolean(section.revisedAtMs));
  const positions: number[] = [];
  return datedFacts(section.lines, 'public', positions).flatMap((row, i) => {
    if (row.automatic || row.day > today) return [];
    const line = section.lines[positions[i]!]!;
    if (DATED_PREFIX.exec(line)?.[2] === ' 汇总' && !verified?.(row.text)) return [];
    lines?.push(firstLine + positions[i]!);
    return [row.text];
  });
}

function readSnapshot(workspaceDir: string, source?: NoteOrigin | null, last?: Snapshot): Snapshot | undefined {
  const empty = { hash: undefined, rows: [], revisedAtMs: 0 };
  try {
    const note = readManagedNote(workspaceDir, FILE_FOR_SCOPE.private);
    if (source && (source.originClass !== 'agent' || !note ||
        createHash('sha256').update(note.content).digest('hex') !== source.fileHash)) return;
    if (source && last?.hash === source.fileHash) return last;
    const section = note && splitSection(note.content);
    if (section === 'invalid') return source === undefined ? empty : undefined;
    if (source === null && section?.lines.some(isAutomatic)) return;
    return section ? { hash: source?.fileHash, rows: datedFacts(section.lines, 'private'), revisedAtMs: section.revisedAtMs } : empty;
  } catch {
    return source === undefined ? empty : undefined;
  }
}

export function isFactLine(line: string): boolean {
  return DATED_PREFIX.test(line) || line.startsWith(COMPACT_PREFIX);
}

function bulletText(bullet: string): string {
  return bullet.replace(DATED_PREFIX, '');
}

function bootstrapLines(lines: string[], scope: MemoryScope): string[] {
  return scope === 'private' ? lines.filter(line => !isAutomatic(line)) : lines;
}

function recentStart(lines: string[], scope: MemoryScope): number {
  let remaining = SECTION_BUDGET[scope];
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!;
    if (!isFactLine(line)) continue;
    remaining -= line.length;
    if (remaining < 0) return i + 1;
  }
  return 0;
}

export function projectMemoryPrompt(content: string, scope: MemoryScope): string {
  const section = splitSection(content);
  if (!section || section === 'invalid') return content;
  const lines = bootstrapLines(section.lines, scope).filter(line => DATED_PREFIX.exec(line)?.[2] !== ' 汇总');
  const start = recentStart(lines, scope);
  if (!start && !section.revisedAtMs && lines.length === section.lines.length) return content;
  section.revisedAtMs = 0;
  return assemble(section, lines.filter((line, i) => i >= start || !isFactLine(line)));
}

function compactEntry(text: string): string {
  return text.replaceAll(COMPACT_SEPARATOR, ';');
}

function removeMatching(bullets: string[], query: string, weeklyKey?: Lookup) {
  const slot = weeklyKey?.(query);
  if (weeklyKey && slot) return removeFacts(bullets, entry => weeklyKey(entry) === slot);
  const needle = normalizeForCompare(query);
  if (!needle) return { bullets, removed: 0 };
  return removeFacts(bullets, entry => normalizeForCompare(entry) === needle && !weeklyKey?.(entry));
}

function removeFacts(bullets: string[], matches: (entry: string, compacted: boolean, automatic: boolean) => boolean) {
  let removed = 0;
  const next: string[] = [];
  for (const line of bullets) {
    const bullet = line.replace(/\r?\n$/u, '');
    if (bullet.startsWith(COMPACT_PREFIX)) {
      const parts = bullet.slice(COMPACT_PREFIX.length).split(COMPACT_SEPARATOR);
      const kept = parts.filter((part) => !matches(part, true, false));
      removed += parts.length - kept.length;
      if (kept.length) next.push(`${COMPACT_PREFIX}${kept.join(COMPACT_SEPARATOR)}${line.slice(bullet.length)}`);
    } else if (DATED_PREFIX.test(bullet) && matches(bulletText(bullet), false, isAutomatic(bullet))) {
      removed += 1;
    } else {
      next.push(line);
    }
  }
  return { bullets: next, removed };
}

const writerKey = Symbol.for('amadeus.memory.writers.v1');
const host = globalThis as typeof globalThis & { [writerKey]?: Map<string, Promise<unknown>> };
const queues = host[writerKey] ??= new Map<string, Promise<unknown>>();

export function serializedFileWrite<T>(key: string, task: () => Promise<T>): Promise<T> {
  const previous = queues.get(key) ?? Promise.resolve();
  const next = previous.then(task, task);
  queues.set(key, next);
  const release = () => {
    if (queues.get(key) === next) queues.delete(key);
  };
  void next.then(release, release);
  return next;
}

const sha256 = (value: string): string => createHash('sha256').update(value).digest('hex');

// Each UTF-16 code unit uses at most three UTF-8 bytes.
const INLINE_NOTE_BYTES = FILE_BUDGET.private * 3;

function withWorkspaceFile<T>(workspaceDir: string, path: string, read: (fd: number, stat: Stats) => T): T | undefined {
  try {
    const dir = realpathSync.native(workspaceDir);
    const file = join(dir, path);
    if (!file.startsWith(dir + sep) || realpathSync.native(file) !== file) throw new Error('unsafe memory path');
    const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.nlink !== 1) throw new Error('unsafe memory file');
      return read(fd, stat);
    } finally {
      closeSync(fd);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

function readPrefix(fd: number, bytes: number): string {
  const buffer = Buffer.alloc(bytes);
  if (readSync(fd, buffer, 0, bytes, 0) !== bytes) throw new Error('short memory read');
  return buffer.toString('utf8');
}

export function readManagedNote(workspaceDir: string, path: string) {
  const limit = path.startsWith('memory/sessions/') || path.startsWith('.amadeus-private/daily-v2/') ? Infinity :
    path === FILE_FOR_SCOPE.private ? FILE_BUDGET.private : FILE_BUDGET.public;
  return withWorkspaceFile(workspaceDir, path, (fd, { size, mtimeMs }) => {
    if (size > limit * 3) throw new Error('oversized managed note');
    const content = readPrefix(fd, size);
    if (content.length > limit) throw new Error('oversized managed note');
    return { path, content, size, mtimeMs };
  });
}

export function readMemoryHeader(workspaceDir: string, path: string, bytes: number) {
  try {
    return withWorkspaceFile(workspaceDir, path, (fd, { size }) => readPrefix(fd, Math.min(bytes, size)));
  } catch {
    return undefined;
  }
}

export function readSearchSource(workspaceDir: string, path: string) {
  try {
    return withWorkspaceFile(workspaceDir, path, (fd, { size }) => {
      const large = size > INLINE_NOTE_BYTES;
      if (!large) return { content: readPrefix(fd, size), large };
      return readMemoryFile(workspaceDir, path).then(
        (file) => file && { content: file.content, large },
        () => undefined,
      );
    });
  } catch {
    return undefined;
  }
}

const memoryFileOptions = { hardlinks: 'reject', symlinks: 'reject', nonBlockingRead: true } as const;

export async function canReadMemoryFile(workspaceDir: string, relativePath: string): Promise<boolean> {
  try {
    const file = await (await root(workspaceDir)).open(relativePath, memoryFileOptions);
    await file.handle.close();
    return true;
  } catch (error) {
    return error instanceof FsSafeError && error.code === 'not-found';
  }
}

export async function readMemoryFile(workspaceDir: string, relativePath: string, maxBytes?: number) {
  try {
    const options = maxBytes === undefined ? memoryFileOptions : { ...memoryFileOptions, maxBytes };
    const { buffer, stat } = await (await root(workspaceDir)).read(relativePath, options);
    return { content: buffer.toString('utf8'), mode: stat.mode & 0o777, uid: stat.uid, gid: stat.gid };
  } catch (error) {
    if (error instanceof FsSafeError && error.code === 'not-found') return undefined;
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

/** Temp file in the same directory, fsync, then rename: readers never see a partial file. Preserves mode/owner. */
export async function atomicWriteFile(
  file: string, content: string, mode: number, owner?: { uid: number; gid: number }, stillCurrent?: () => boolean,
): Promise<boolean> {
  const temporary = join(dirname(file), `.${file.split('/').pop()}.amadeus-${process.pid}-${randomBytes(4).toString('hex')}.tmp`);
  const handle = await open(temporary, 'wx', mode);
  try {
    try {
      await handle.writeFile(content, 'utf8');
      await handle.sync();
    } finally {
      await handle.close();
    }
    if (owner) await chown(temporary, owner.uid, owner.gid).catch(() => undefined);
    if (stillCurrent && stillCurrent() !== true) {
      await rm(temporary, { force: true });
      return false;
    }
    await rename(temporary, file);
    return true;
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
}

function renewableDay(line: string): string | undefined {
  const match = DATED_PREFIX.exec(line);
  if (!match?.[2] || !validDay(match[1]!)) return;
  return match[1];
}

function withoutAutomaticMatch(lines: string[], text: string): string[] {
  const target = normalizeForCompare(text);
  if (!target) return lines;
  return lines.filter(line => {
    if (!isAutomatic(line)) return true;
    return normalizeForCompare(bulletText(line)) !== target;
  });
}

function applyObservations(section: Section, request: Observation): string[] | RefusalReason {
  const day = shanghaiDay(request.observedAtMs);
  if (!day || request.observedAtMs <= section.revisedAtMs || request.stillCurrent() !== true) return 'automatic_refused';
  const positions: number[] = [];
  const previous = datedFacts(section.lines, 'private', positions);
  const entries = request.entries(previous);
  if (!entries.length || entries.length > 3) return 'automatic_refused';
  const retired = new Set<number>();
  for (const entry of entries) {
    for (const record of entry.supersedes ?? []) {
      const index = positions[previous.indexOf(record)];
      if (index === undefined || !isAutomatic(section.lines[index]!) || !record.automatic || record.day > day) return 'automatic_refused';
      retired.add(index);
    }
  }
  let lines = retired.size ? section.lines.filter((_, i) => !retired.has(i)) : section.lines;
  for (const entry of entries) {
    const cleaned = sanitizeEntry(entry.text, 'private');
    if ('reason' in cleaned) return cleaned.reason;
    if (cleaned.text !== entry.text) return 'automatic_refused';
    if (!containsFact(lines, cleaned.text)) {
      lines = [...lines, `- (${day} 自动) ${cleaned.text}${section.newline}`];
    } else if (entry.renewDate) {
      const index = lines.findIndex(line => isAutomatic(line) && bulletText(line).replace(/\r?\n$/u, '') === cleaned.text);
      if (index < 0) continue;
      const oldDay = renewableDay(lines[index]!);
      if (oldDay && oldDay < day) {
        lines = lines.slice();
        lines[index] = lines[index]!.replace(oldDay, day);
      }
    }
  }
  if (retired.size || entries.some(e => e.revise)) section.revisedAtMs = request.observedAtMs;
  return lines.filter(isAutomatic).join('').length > AUTOMATIC_BUDGET ? 'file_too_large' : lines;
}

/**
 * Mutate facts in the managed section of the selected memory file.
 * The caller has already proven the verified-owner/session scope; this module owns format,
 * budget, atomicity and provenance only. Memory text is never logged or thrown in errors.
 */
export function rememberFact(request: RememberRequest): Promise<RememberResult> {
  const relativePath = request.relativePath ?? FILE_FOR_SCOPE[request.scope];
  const group = request.scope === 'public' && relativePath.startsWith('memory/sessions/');
  const daily = request.action !== 'observe' && request.dailyGroup;
  if (daily && (!group || request.action !== 'add' || !request.verifyGroup || !request.markProvenance)) return Promise.resolve(refuse('automatic_refused'));
  const automatic = request.action === 'observe' ? request : undefined;
  if (automatic && (request.scope !== 'private' ||
      relativePath !== FILE_FOR_SCOPE.private || request.initialHeader !== undefined ||
      !Number.isSafeInteger(automatic.observedAtMs) || automatic.observedAtMs >= Date.UTC(10000, 0, 1, -8) ||
      !request.markProvenance)) return Promise.resolve(refuse('automatic_refused'));
  let workspaceDir: string;
  try {
    workspaceDir = realpathSync.native(request.workspaceDir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return Promise.resolve(refuse('unsafe_path'));
    workspaceDir = request.workspaceDir;
  }
  const file = join(workspaceDir, relativePath);
  const readCurrent = () => readMemoryFile(workspaceDir, relativePath, automatic ? INLINE_NOTE_BYTES : undefined);
  return serializedFileWrite<RememberResult>(file, async () => {
    const cleaned = request.action === 'observe' ? undefined : sanitizeEntry(request.text, request.scope);
    if (cleaned && 'reason' in cleaned) return refuse(cleaned.reason);
    const previous = request.action === 'replace' ? sanitizeEntry(request.previousText, request.scope) : undefined;
    if (previous && 'reason' in previous) return refuse(previous.reason);
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const existing = await readCurrent();
      const before = existing?.content ?? request.initialHeader ?? '';
      if (daily && (sha256(before) !== daily.snapshot || !daily.current())) return refuse('concurrent_edit');
      if (automatic && before.length > FILE_BUDGET.private) return refuse('file_too_large');
      const section = splitSection(before) ?? newSection(before);
      if (section === 'invalid') return refuse('invalid_managed_section');
      if (group && existing && request.verifyGroup && !await request.verifyGroup(sha256(before))) {
        return refuse('group_provenance_failed');
      }
      const slots = group && request.classifyGroup && cleaned
        ? await mutationSlots(previous ? [previous.text, cleaned.text] : [cleaned.text],
            full => {
              const notes = datedFacts(section.lines, 'public').map(row => row.text);
              if (full || !request.markProvenance) return notes;
              // The existing dedup/forget comparison folds punctuation. Let the model distinguish
              // an agreement from a question even when their storage comparison keys collide.
              const key = normalizeForCompare(cleaned.text);
              return notes.filter(note => normalizeForCompare(note) === key);
            }, request.classifyGroup)
        : new Map<string, {weekday:string;time:string;game:string}>();
      if (!slots) return refuse('invalid_request');
      if (slots.size && !request.markProvenance) return refuse('group_provenance_failed');
      const weeklyKey: Lookup = text => {
        const slot = slots.get(text);
        return slot && JSON.stringify([slot.weekday,slot.time,slot.game]);
      };
      let bullets = section.lines;
      let removed: number | undefined;
      if (automatic) {
        const updated = applyObservations(section, automatic);
        if (!Array.isArray(updated)) return refuse(updated);
        if (updated === section.lines) {
          return { ok: true, status: 'duplicate', file: relativePath, scope: 'private', provenance: 'unchanged' };
        }
        bullets = updated;
      } else if (!cleaned) return refuse('invalid_request');
      else if (request.action === 'forget') {
        const outcome = removeMatching(bullets, cleaned.text, weeklyKey);
        if (outcome.removed === 0) return refuse('not_found');
        if (outcome.removed > 1 && weeklyKey(cleaned.text)) return refuse('ambiguous_match');
        bullets = outcome.bullets;
        removed = outcome.removed;
      } else {
        let unchanged = false;
        if (previous) {
          const oldDigest = compactEntry(previous.text);
          const newDigest = compactEntry(cleaned.text);
          const oldSlot = group && weeklyKey(previous.text);
          const newSlot = group && weeklyKey(cleaned.text);
          const outcome = removeFacts(bullets, (entry, compacted, wasAutomatic) => {
            const slot = group && weeklyKey(entry);
            const matchesOld = oldSlot ? slot === oldSlot : entry === (compacted ? oldDigest : previous.text);
            const matchesNew = newSlot ? slot === newSlot : entry === (compacted ? newDigest : cleaned.text);
            unchanged ||= matchesOld && matchesNew && !wasAutomatic;
            return matchesOld;
          });
          if (!outcome.removed) return refuse('not_found');
          if (outcome.removed > 1) return refuse('ambiguous_match');
          bullets = outcome.bullets;
        }
        const day = shanghaiDay(request.now?.getTime() ?? Date.now());
        if (!day) return refuse('invalid_request');
        if (request.scope === 'private') bullets = withoutAutomaticMatch(bullets, cleaned.text);
        const targetExists = containsFact(bullets, cleaned.text, weeklyKey);
        if (unchanged || (!previous && targetExists && !daily)) {
          return { ok: true, status: 'duplicate', file: relativePath, scope: request.scope, provenance: 'unchanged' };
        }
        if (!targetExists) {
          bullets = [...bullets, `- (${day}${daily && daily.reviewed ? ' 汇总' : ''}) ${cleaned.text}${section.newline}`];
        }
      }
      if (daily) {
        const day = shanghaiDay(request.now?.getTime() ?? Date.now());
        const seen = new Set(bullets.flatMap(factEntries).map(normalizeForCompare));
        const additions: string[] = [];
        for (const item of daily.additional) {
          const extra = sanitizeEntry(item, 'public');
          if ('reason' in extra) return refuse(extra.reason);
          const key = normalizeForCompare(extra.text);
          if (seen.has(key)) continue;
          seen.add(key);
          additions.push(`- (${day}${daily.reviewed ? ' 汇总' : ''}) ${extra.text}${section.newline}`);
        }
        if (additions.length) bullets = bullets.concat(additions);
        if (bullets === section.lines) {
          return { ok: true, status: 'duplicate', file: relativePath, scope: 'public', provenance: 'unchanged' };
        }
      }
      const compacted = recentStart(bootstrapLines(bullets, request.scope), request.scope) > 0;
      if (request.action === 'replace' || request.action === 'forget') section.revisedAtMs = Math.max(section.revisedAtMs + 1, request.now?.getTime() ?? Date.now());
      const after = assemble(section, bullets);
      if (!group && after.length > FILE_BUDGET[request.scope] && (request.action !== 'forget' || after.length >= before.length)) return refuse('file_too_large');
      if (after === (existing?.content ?? '')) return refuse('not_found');

      let rollback: (() => Promise<void>) | undefined;
      let provenance: ProvenanceStatus = 'unavailable';
      if (request.markProvenance) {
        try {
          const priorAutomatic = request.scope === 'private' && section.lines.some(isAutomatic);
          rollback = await request.markProvenance({
            workspaceDir,
            relativePath,
            ...(automatic || priorAutomatic || group ? { contentBefore: before, requirePriorRecord: priorAutomatic || (group && !!existing) } : {}),
            contentAfter: after,
            observedAt: (request.now ?? new Date()).getTime(),
            ...(request.sessionId ? { sessionId: request.sessionId } : {}),
            ...(request.sessionKey ? { sessionKey: request.sessionKey } : {}),
          });
          provenance = 'recorded';
        } catch {
          provenance = 'unavailable';
        }
      }
      if (automatic && typeof rollback !== 'function') return refuse('automatic_refused');
      if (group && request.markProvenance && typeof rollback !== 'function') return refuse('group_provenance_failed');
      let committed = false;
      try {
        const current = await readCurrent();
        if (current?.content !== existing?.content) continue;
        if (request.relativePath) await mkdir(dirname(file), { recursive: true, mode: 0o755 });
        committed = await atomicWriteFile(file, after, existing?.mode ?? 0o644, existing, daily ? daily.current : automatic && (() => automatic.stillCurrent()));
        if (!committed) return refuse('automatic_refused');
      } finally {
        if (!committed) await rollback?.();
      }
      return {
        ok: true,
        status: request.action === 'forget' ? 'forgotten' : request.action === 'replace' ? 'replaced' : 'added',
        file: relativePath,
        scope: request.scope,
        provenance,
        ...(compacted ? { compacted: true } : {}),
        ...(removed !== undefined ? { removed } : {}),
      };
    }
    return refuse('concurrent_edit');
  }).catch((error: unknown) => {
    if (error instanceof FsSafeError) return refuse(error.code === 'too-large' ? 'file_too_large' : 'unsafe_path');
    throw error;
  });
}

export { sha256 as contentHash };
