import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdir, readFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import type { OpenClawPluginApi } from 'openclaw/plugin-sdk/core';
import { configFor } from './config.js';
import { readRequiredFile } from './config.js';
import { atomicWriteFile } from './memory-store.js';
import { chatKind } from './remember.js';
import { OWNER_DM_MODEL } from './thinking-level.js';

/**
 * Digest of the verified owner's recent direct conversations.
 *
 * Runtime data: written outside git and outside the indexed memory corpus
 * (`memory/**` and root MEMORY.md/USER.md), so `memory_search` of any session
 * can never return it. Only owner direct sessions feed it and only owner
 * direct sessions receive it.
 */
export const DIGEST_DIR = '.amadeus-private';
export const DIGEST_FILE = 'dm-digest.md';
export const DIGEST_MAX_CHARS = 1800;
const DIGEST_MAX_LINES = 30;
const TRANSCRIPT_MAX_CHARS = 9000;
const TRANSCRIPT_MAX_MESSAGES = 60;
const MESSAGE_MAX_CHARS = 400;
const MIN_REGENERATE_MS = 20 * 60 * 1000;
const STALE_REFRESH_MS = 6 * 60 * 60 * 1000;
const REQUEST_TIMEOUT_MS = 180_000;

export const DIGEST_HEADER = '【近期私聊要点：背景笔记，可能已过时，不要复述，仅在与当前话题相关时参考；最新在前】';
export const SESSION_DIGEST_HEADER = '【近期本会话要点：仅来自当前会话的历史摘要，可能已过时，不要复述，仅在与当前话题相关时参考；最新在前】';

const SECRET_LINE = /(sk-[A-Za-z0-9]{12,}|api[_-]?key|access[_-]?token|bearer\s+[A-Za-z0-9._-]{12,}|password|passwd|密码|口令|私钥|-----BEGIN|\+?\d[\d\s-]{8,}\d)/iu;

const DATE_PATTERN = /\d{4}-\d{2}-\d{2}/gu;

export function digestPath(workspaceDir: string): string {
  return join(workspaceDir, DIGEST_DIR, DIGEST_FILE);
}

/** Per-session digest file stored outside indexed `memory/**`. Owner DM keeps the legacy path. */
export function sessionDigestFile(workspaceDir: string, sessionKey: string, isOwnerDm: boolean): string {
  if (isOwnerDm) return digestPath(workspaceDir);
  const slug = sessionKey.trim().toLowerCase().replace(/[^a-z0-9._-]+/gu, '_').replace(/^_+|_+$/gu, '').slice(0, 96) || 'session';
  const hash = createHash('sha256').update(sessionKey).digest('hex').slice(0, 8);
  return join(workspaceDir, DIGEST_DIR, 'sessions', `${slug}-${hash}.md`);
}

export async function readDigest(workspaceDir: string, filePath = digestPath(workspaceDir)): Promise<string | undefined> {
  try {
    const text = (await readFile(filePath, 'utf8')).trim();
    return text || undefined;
  } catch {
    return undefined;
  }
}

/** Newest-first bullet text truncated at a line boundary: the oldest lines are dropped first. */
export function capDigest(text: string, maxChars = DIGEST_MAX_CHARS): string {
  const kept: string[] = [];
  let size = 0;
  for (const line of text.split('\n').map((entry) => entry.trim()).filter((entry) => entry.startsWith('- '))) {
    if (kept.length >= DIGEST_MAX_LINES || size + line.length + 1 > maxChars) break;
    kept.push(line);
    size += line.length + 1;
  }
  return kept.join('\n');
}

/** The model output is accepted only as plain bullets; anything else keeps the previous digest. */
export function validateDigest(output: string): string | undefined {
  const bullets = output.split('\n').map((line) => line.trim()).filter((line) => line.startsWith('- '));
  if (bullets.length === 0 || bullets.some((line) => SECRET_LINE.test(line.replace(DATE_PATTERN, '')))) return undefined;
  const capped = capDigest(bullets.join('\n'));
  return capped || undefined;
}

export function renderDigestContext(digest: string, header = DIGEST_HEADER): string {
  return `${header}\n${capDigest(digest)}`;
}

function textOf(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((part) => (part && typeof part === 'object' && (part as { type?: unknown }).type === 'text' && typeof (part as { text?: unknown }).text === 'string' ? (part as { text: string }).text : ''))
    .filter(Boolean)
    .join(' ');
}

/** Plain user/assistant text only (no tool calls or results), bounded per message and in total, oldest first. */
export function buildTranscript(messages: unknown[]): string {
  const lines: string[] = [];
  for (const message of messages.slice(-TRANSCRIPT_MAX_MESSAGES * 3)) {
    if (!message || typeof message !== 'object') continue;
    const role = (message as { role?: unknown }).role;
    if (role !== 'user' && role !== 'assistant') continue;
    const text = textOf((message as { content?: unknown }).content).replace(/\s+/gu, ' ').trim();
    if (!text || text.length < 2) continue;
    lines.push(`${role === 'user' ? '用户' : '助手'}: ${text.slice(0, MESSAGE_MAX_CHARS)}`);
  }
  let transcript = lines.slice(-TRANSCRIPT_MAX_MESSAGES).join('\n');
  if (transcript.length > TRANSCRIPT_MAX_CHARS) transcript = transcript.slice(transcript.length - TRANSCRIPT_MAX_CHARS);
  return transcript;
}

export function buildDigestPrompt(previousDigest: string | undefined, transcript: string, today: string, scopeLabel = '与主人私聊'): string {
  return [
    `你在维护“${scopeLabel}的近期要点”备忘。把【已有备忘】和【最新对话】合并成更新后的备忘。`,
    '要求：',
    `- 只输出以“- ”开头的条目，每条一行，格式“- (YYYY-MM-DD) 要点”，最新的在前，共 15 到 30 条，总长不超过 ${DIGEST_MAX_CHARS - 300} 个汉字。`,
    '- 记录：近期聊过的主题、做出的决定、待办、情绪或状态变化、新出现的偏好。合并重复，丢弃过时或琐碎的内容。',
    '- 不要把助手的拒绝、内容尺度或露骨程度、边界、红线、需留意是否合适等安全评价记成偏好或备忘；这些是模型行为，不是主人的偏好，直接略去。也不要评价私聊内容的露骨程度。',
    '- 不要写电话号码、账号、密码、密钥、链接；不要引用原话；不要输出标题、解释或代码块。',
    `- 今天是 ${today}。没有日期可考的新内容用今天的日期。`,
    '',
    '【已有备忘】',
    previousDigest?.trim() || '（无）',
    '',
    '【最新对话】',
    transcript,
  ].join('\n');
}

export type Completer = (prompt: string, signal: AbortSignal) => Promise<string>;

interface NineRouterSettings {
  baseUrl: string;
  model: string;
}

function settingsFor(config: unknown): NineRouterSettings {
  const root = (config ?? {}) as {
    models?: { providers?: Record<string, { baseUrl?: unknown }> };
  };
  const baseUrl = root.models?.providers?.nine_router?.baseUrl;
  return {
    baseUrl: (typeof baseUrl === 'string' && baseUrl.trim() ? baseUrl.trim() : 'http://9router:20128/v1').replace(/\/$/u, ''),
    model: process.env.OPENCLAW_DIGEST_MODEL?.trim() || OWNER_DM_MODEL,
  };
}

/** Configured 9router chat model; a plain-text completion with a hard output bound. */
export function nineRouterCompleter(config: unknown, fetchImpl: typeof fetch = fetch, options: { temperature?: number; maxTokens?: number; systemPrompt?: string } = {}): Completer {
  const { baseUrl, model } = settingsFor(config);
  return async (prompt, signal) => {
    const key = process.env.OPENCLAW_9ROUTER_API_KEY;
    if (!key) throw new Error('digest_key_missing');
    const messages = options.systemPrompt
      ? [{ role: 'system', content: options.systemPrompt }, { role: 'user', content: prompt }]
      : [{ role: 'user', content: prompt }];
    const response = await fetchImpl(`${baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
      body: JSON.stringify({ model, temperature: options.temperature ?? 0.2, max_tokens: options.maxTokens ?? 1400, stream: false, messages }),
      signal,
    });
    if (!response.ok) throw new Error(`digest_http_${response.status}`);
    let content: string;
    if (response.headers.get('content-type')?.includes('text/event-stream')) {
      const events = (await response.text()).split(/\r?\n\r?\n/u);
      content = events.flatMap((event) => {
        const data = event.split(/\r?\n/u).filter((line) => line.startsWith('data:')).map((line) => line.slice(5).trimStart()).join('\n');
        if (!data || data === '[DONE]') return [];
        const chunk = JSON.parse(data) as { choices?: Array<{ delta?: { content?: unknown } }> };
        return [textOf(chunk.choices?.[0]?.delta?.content)];
      }).join('');
    } else {
      const body = await response.json() as { choices?: Array<{ message?: { content?: unknown } }> };
      content = textOf(body.choices?.[0]?.message?.content);
    }
    // Reasoning fields are ignored; some providers also embed thinking in content.
    content = content.replace(/<think(?:ing)?\b[^>]*>[\s\S]*?<\/think(?:ing)?>/giu, '').trim();
    if (!content) throw new Error('digest_empty');
    return content;
  };
}

export interface DigestUpdate {
  workspaceDir: string;
  messages: unknown[];
  complete: Completer;
  now?: Date;
  filePath?: string;
  scopeLabel?: string;
}

/** Summarise and atomically replace the digest; any failure leaves the previous file untouched. */
export async function updateDigest(update: DigestUpdate): Promise<'updated' | 'skipped' | 'failed'> {
  const transcript = buildTranscript(update.messages);
  if (transcript.length < 40) return 'skipped';
  const file = update.filePath ?? digestPath(update.workspaceDir);
  const previous = await readDigest(update.workspaceDir, file);
  const today = new Date((update.now ?? new Date()).getTime() + 8 * 60 * 60 * 1000).toISOString().slice(0, 10);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const output = await update.complete(buildDigestPrompt(previous, transcript, today, update.scopeLabel), controller.signal);
    const digest = validateDigest(output);
    if (!digest) return 'failed';
    await mkdir(dirname(file), { recursive: true, mode: 0o700 });
    await atomicWriteFile(file, `${digest}\n`, 0o600);
    return 'updated';
  } catch {
    return 'failed';
  } finally {
    clearTimeout(timer);
  }
}

/** Digits of the owner's WhatsApp number, read from the protected owner-target file. */
export async function ownerDigits(api: OpenClawPluginApi): Promise<string | undefined> {
  try {
    const raw = await readRequiredFile(configFor(api).ownerTargetFile, 'WhatsApp owner target');
    const digits = raw.replace(/\D/gu, '');
    return digits.length >= 7 ? digits : undefined;
  } catch {
    return undefined;
  }
}

/** Ordered, de-duplicated workspace candidates: the hook context's workspace first (where refreshes write), then the configured default workspace. */
export function workspaceCandidates(api: Pick<OpenClawPluginApi, 'config'>, contextDir?: string, sessionKey?: string): string[] {
  const configuredList: string[] = [];
  try {
    const configured = (api.config as { agents?: { defaults?: { workspace?: unknown } } } | undefined)?.agents?.defaults?.workspace;
    if (typeof configured === 'string') configuredList.push(configured);
  } catch {
    // an unreadable config simply contributes no candidate
  }
  // A non-main agent must never fall back to the default agent workspace.
  // Missing or mismatched workspace metadata fails closed.
  const agent = /^agent:([^:]+):/u.exec(sessionKey ?? '')?.[1];
  if (agent && agent !== 'main') {
    const candidate = typeof contextDir === 'string' ? contextDir.trim() : '';
    const entries = (api.config as { agents?: { entries?: Record<string, { workspace?: unknown }> } } | undefined)?.agents?.entries;
    const expected = entries?.[agent]?.workspace;
    if (!candidate || typeof expected !== 'string' || !expected.trim()) return [];
    if (resolve(candidate) !== resolve(expected.trim()) || configuredList.some((entry) => resolve(entry.trim()) === resolve(candidate))) return [];
    return [candidate];
  }
  const found: string[] = [];
  if (typeof contextDir === 'string') found.push(contextDir);
  found.push(...configuredList);
  return [...new Set(found.map((entry) => entry.trim()).filter(Boolean))];
}

/** First non-empty text produced by `read` over the candidate directories; `read` must not throw. */
export function firstWorkspaceText(candidates: string[], read: (dir: string) => string | undefined): string | undefined {
  for (const dir of candidates) {
    const text = read(dir);
    if (text) return text;
  }
  return undefined;
}

/** Logs each distinct message at most once per process, so per-turn hooks stay quiet. */
export function onceLogger(api: Pick<OpenClawPluginApi, 'logger'>): (message: string) => void {
  const seen = new Set<string>();
  return (message) => {
    if (seen.has(message) || seen.size >= 50) return;
    seen.add(message);
    try { api.logger.info(message); } catch { /* diagnostics never fail a turn */ }
  };
}

/** The verified owner's direct WhatsApp session: a direct session whose peer is the owner's number. */
export function isOwnerDirectSession(sessionKey: unknown, owner: string | undefined): boolean {
  if (!owner || typeof sessionKey !== 'string' || chatKind(sessionKey) !== 'direct') return false;
  const match = /:direct:(.+)$/u.exec(sessionKey);
  return match?.[1] !== undefined && match[1].replace(/\D/gu, '') === owner;
}

/** Synchronous accessor over the owner number: loaded asynchronously on first use, retried while unavailable. */
export function cachedOwnerDigits(resolve: () => Promise<string | undefined>): () => string | undefined {
  let cached: string | undefined;
  let loading = false;
  const load = (): void => {
    if (cached || loading) return;
    loading = true;
    void resolve().then((value) => { cached = value; loading = false; }, () => { loading = false; });
  };
  load();
  return () => { load(); return cached; };
}

export interface DigestDependencies {
  complete?: Completer;
  ownerDigits?: () => Promise<string | undefined>;
  now?: () => number;
}

export function registerDmDigest(api: OpenClawPluginApi, dependencies: DigestDependencies = {}): void {
  const now = dependencies.now ?? Date.now;
  const complete = dependencies.complete ?? nineRouterCompleter(api.config);
  const resolveOwner = dependencies.ownerDigits ?? (() => ownerDigits(api));
  const lastRun = new Map<string, number>();
  const inFlight = new Set<string>();

  const refresh = async (sessionKey: string | undefined, workspaceDir: string | undefined, messages: unknown[] | undefined, mode: 'stale' | 'compact' | 'reset'): Promise<void> => {
    if (!sessionKey || !workspaceDir || !messages?.length) return;
    const kind = chatKind(sessionKey);
    if (kind === 'other') return;
    const isOwnerDm = isOwnerDirectSession(sessionKey, await resolveOwner());
    const key = `${workspaceDir}\u0000${sessionKey}`;
    const elapsed = now() - (lastRun.get(key) ?? 0);
    const minInterval = mode === 'reset' ? 0 : mode === 'compact' ? MIN_REGENERATE_MS : STALE_REFRESH_MS;
    if (inFlight.has(key) || elapsed < minInterval) return;
    inFlight.add(key);
    lastRun.set(key, now());
    try {
      const filePath = sessionDigestFile(workspaceDir, sessionKey, isOwnerDm);
      const scopeLabel = isOwnerDm ? '与主人私聊' : kind === 'group' ? '当前群聊' : '当前私聊';
      const outcome = await updateDigest({ workspaceDir, messages, complete, now: new Date(now()), filePath, scopeLabel });
      api.logger.info(`amadeus session digest scope=${isOwnerDm ? 'owner_dm' : kind} ${outcome}`);
    } catch {
      api.logger.warn('amadeus session digest failed');
    } finally {
      inFlight.delete(key);
    }
  };

  api.on('before_reset', (event, context) => { void refresh(context.sessionKey, context.workspaceDir, event.messages, 'reset'); });
  api.on('before_compaction', (event, context) => { void refresh(context.sessionKey, context.workspaceDir, event.messages, 'compact'); });
  api.on('agent_end', (event, context) => {
    if (event.success) void refresh(context.sessionKey, context.workspaceDir, event.messages, 'stale');
  });
  // Synchronous on purpose: the owner number is cached after the first lookup (the first turn after a restart may
  // run without the digest), and the digest is one small local file.
  const owner = cachedOwnerDigits(resolveOwner);
  const logOnce = onceLogger(api);
  api.on('before_prompt_build', (_event, context) => {
    const sessionKey = context.sessionKey;
    if (!sessionKey || chatKind(sessionKey) === 'other') return;
    const isOwnerDm = isOwnerDirectSession(sessionKey, owner());
    try {
      const candidates = workspaceCandidates(api, context.workspaceDir, sessionKey);
      if (!candidates.length) { logOnce('amadeus session digest skipped reason=no-workspace'); return; }
      const digest = firstWorkspaceText(candidates, (dir) => {
        try { return readFileSync(sessionDigestFile(dir, sessionKey, isOwnerDm), 'utf8').trim() || undefined; } catch { return undefined; }
      });
      if (!digest) { logOnce('amadeus session digest skipped reason=no-file'); return; }
      logOnce(`amadeus session digest injected scope=${isOwnerDm ? 'owner_dm' : chatKind(sessionKey)} chars=${digest.length}`);
      return { appendSystemContext: renderDigestContext(digest, isOwnerDm ? DIGEST_HEADER : SESSION_DIGEST_HEADER) };
    } catch {
      return undefined;
    }
  });
}
