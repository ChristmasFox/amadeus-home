import { groupClassifier, type MemoryRequest } from './group-memory.js';
import type { ResolvedRoute } from './router.js';
import type { ContextMessage, IntentInput, IntentMode, TurnIntent } from './schema.js';
import { directToolsForDomain } from './tool-domains.js';

export const INTENT_COORDINATOR_GLOBAL = '__amadeusIntentCoordinatorV1';
const CACHE_TTL_MS = 5 * 60_000;
const MAX_CACHE_ENTRIES = 512;
const CONTEXT_TTL_MS = 30 * 60_000;
const MAX_CONTEXT_MESSAGES_PER_CHAT = 12;
const MAX_CONTEXT_CHATS = 256;

export type IntentLogger = Readonly<{
  info(message: string): void;
  warn?(message: string): void;
}>;

export type BoundTurnIntent = Readonly<{
  messageId: string;
  mode: IntentMode;
  intent: TurnIntent;
  route: ResolvedRoute;
  workshopHandoff?: boolean;
  expiresAt: number;
}>;

export type CoordinatorClassifyOptions = Readonly<{
  mode: IntentMode;
  model: string;
  timeoutMs: number;
  config: unknown;
  apiKey?: string;
  fetchImpl?: typeof fetch;
  logger?: IntentLogger;
  groupMemory?: MemoryRequest;
  describeRoute?: (intent: TurnIntent) => string;
}>;

type CachedIntent = Readonly<{
  intent: TurnIntent;
  expiresAt: number;
}>;

type StoredContextEntry = Readonly<{
  message: ContextMessage;
  sortTime: number;
  seq: number;
  expiresAt: number;
}>;

export function intentCacheKey(chatJid: string, messageId: string, scope: string): string {
  return JSON.stringify([chatJid, messageId, scope]);
}

function round3(value: number): number {
  return Math.round(value * 1000) / 1000;
}

export class IntentCoordinator {
  private readonly inFlight = new Map<string, Promise<TurnIntent>>();
  private readonly cache = new Map<string, CachedIntent>();
  private readonly sessionIntents = new Map<string, BoundTurnIntent>();
  private readonly contextHistory = new Map<string, StoredContextEntry[]>();
  private contextSeq = 0;
  private readonly now: () => number;

  constructor(now: () => number = Date.now) {
    this.now = now;
  }

  private prune<T extends { expiresAt: number }>(map: Map<string, T>): void {
    const current = this.now();
    for (const [key, entry] of map) {
      if (entry.expiresAt <= current) map.delete(key);
    }
    while (map.size > MAX_CACHE_ENTRIES) {
      map.delete(map.keys().next().value!);
    }
  }

  private pruneContext(current: number): void {
    for (const [key, entries] of this.contextHistory) {
      const fresh = entries.filter((entry) => entry.expiresAt > current);
      if (fresh.length === 0) this.contextHistory.delete(key);
      else if (fresh.length !== entries.length) this.contextHistory.set(key, fresh);
    }
    while (this.contextHistory.size > MAX_CONTEXT_CHATS) {
      this.contextHistory.delete(this.contextHistory.keys().next().value!);
    }
  }

  recordContextMessage(chatKey: string, msg: ContextMessage): void {
    const key = chatKey.trim();
    const text = msg.text.normalize('NFC').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/gu, '').trim();
    if (!key || !text) return;
    const current = this.now();
    this.pruneContext(current);
    const id = msg.id?.trim() || undefined;
    const existing = this.contextHistory.get(key) ?? [];
    if (id && existing.some((entry) => entry.message.id === id)) return;
    const timestampMs =
      typeof msg.timestampMs === 'number' && Number.isFinite(msg.timestampMs) ? msg.timestampMs : current;
    const speakerLabel = msg.speakerLabel?.trim() || undefined;
    const entry: StoredContextEntry = {
      message: {
        ...(id ? { id } : {}),
        speakerKind: msg.speakerKind,
        ...(speakerLabel ? { speakerLabel } : {}),
        text,
        timestampMs,
      },
      sortTime: timestampMs,
      seq: ++this.contextSeq,
      expiresAt: current + CONTEXT_TTL_MS,
    };
    const updated = [...existing, entry].sort((a, b) => a.sortTime - b.sortTime || a.seq - b.seq);
    const bounded = updated.length > MAX_CONTEXT_MESSAGES_PER_CHAT
      ? updated.slice(updated.length - MAX_CONTEXT_MESSAGES_PER_CHAT)
      : updated;
    this.contextHistory.delete(key);
    this.contextHistory.set(key, bounded);
    while (this.contextHistory.size > MAX_CONTEXT_CHATS) {
      this.contextHistory.delete(this.contextHistory.keys().next().value!);
    }
  }

  recentContextMessages(chatKey: string, excludeId?: string): readonly ContextMessage[] {
    const key = chatKey.trim();
    if (!key) return [];
    const entries = this.contextHistory.get(key);
    if (!entries?.length) return [];
    const current = this.now();
    const fresh = entries.filter((entry) => entry.expiresAt > current);
    if (fresh.length === 0) {
      this.contextHistory.delete(key);
      return [];
    }
    if (fresh.length !== entries.length) this.contextHistory.set(key, fresh);
    const excluded = excludeId?.trim() || undefined;
    return fresh
      .filter((entry) => !excluded || entry.message.id !== excluded)
      .map((entry) => entry.message);
  }

  peek(chatJid: string, messageId: string, scope: string): TurnIntent | undefined {
    const key = intentCacheKey(chatJid, messageId, scope);
    const entry = this.cache.get(key);
    if (!entry) return undefined;
    if (entry.expiresAt <= this.now()) {
      this.cache.delete(key);
      return undefined;
    }
    return entry.intent;
  }

  classify(key: string, input: IntentInput, options: CoordinatorClassifyOptions): Promise<TurnIntent> {
    if (options.mode === 'off') {
      return Promise.resolve({ kind: 'skipped', reason: 'off' });
    }
    if (!input.text.trim()) {
      return Promise.resolve({ kind: 'skipped', reason: 'empty' });
    }
    const cached = this.cache.get(key);
    if (cached) {
      if (cached.expiresAt > this.now()) return Promise.resolve(cached.intent);
      this.cache.delete(key);
    }
    const active = this.inFlight.get(key);
    if (active) return active;
    const pending = groupClassifier(options.groupMemory, {
      config: options.config,
      input,
      model: options.model,
      timeoutMs: options.timeoutMs,
      ...(options.apiKey !== undefined ? { apiKey: options.apiKey } : {}),
      ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
      now: this.now,
    })
      .then((intent) => {
        this.cache.set(key, { intent, expiresAt: this.now() + CACHE_TTL_MS });
        this.prune(this.cache);
        this.logOutcome(input, options, intent);
        return intent;
      })
      .finally(() => {
        if (this.inFlight.get(key) === pending) this.inFlight.delete(key);
      });
    this.inFlight.set(key, pending);
    return pending;
  }

  private logOutcome(input: IntentInput, options: CoordinatorClassifyOptions, intent: TurnIntent): void {
    if (!options.logger) return;
    const route = options.describeRoute?.(intent);
    const payload =
      intent.kind === 'classified'
        ? {
            surface: input.surface,
            mode: options.mode,
            outcome: intent.kind,
            ms: intent.ms,
            art: intent.art.value,
            art_p: round3(intent.art.probability),
            rel: intent.requestRelation.value,
            rel_p: round3(intent.requestRelation.probability),
            modality: intent.modality.value,
            modality_p: round3(intent.modality.probability),
            ...(intent.addressedElsewhere ? { silence_p: round3(intent.addressedElsewhere.probability) } : {}),
            ...(intent.groupResponder
              ? { responder: intent.groupResponder.value, responder_p: round3(intent.groupResponder.probability) }
              : {}),
            ...(intent.toolDomain
              ? { tool_domain: intent.toolDomain.value, tool_domain_p: round3(intent.toolDomain.probability) }
              : {}),
            ...(route ? { route } : {}),
          }
        : {
            surface: input.surface,
            mode: options.mode,
            outcome: intent.kind,
            ms: intent.kind === 'unavailable' ? intent.ms : 0,
            reason: intent.reason,
            ...(route ? { route } : {}),
          };
    options.logger.info('amadeus intent ' + JSON.stringify(payload));
  }

  bindSession(sessionKey: string, binding: Omit<BoundTurnIntent, 'expiresAt'> | undefined): void {
    if (!binding) {
      this.sessionIntents.delete(sessionKey);
      return;
    }
    this.sessionIntents.delete(sessionKey);
    this.sessionIntents.set(sessionKey, {
      ...binding,
      expiresAt: this.now() + CACHE_TTL_MS,
    });
    this.prune(this.sessionIntents);
  }

  turnIntentFor(sessionKey: string): BoundTurnIntent | undefined {
    const entry = this.sessionIntents.get(sessionKey);
    if (!entry) return undefined;
    if (entry.expiresAt <= this.now()) {
      this.sessionIntents.delete(sessionKey);
      return undefined;
    }
    return entry;
  }

  directToolsFor(sessionKey: string): readonly string[] {
    const bound = this.turnIntentFor(sessionKey);
    if (!bound || bound.mode !== 'active') return [];
    if (bound.route.kind === 'chat' && bound.route.directTools?.length) {
      if (/:whatsapp:(?:[^:]+:)?group:/u.test(sessionKey)) return [];
      return bound.route.directTools;
    }
    if (bound.route.kind === 'workshop_model_turn') {
      return directToolsForDomain('art');
    }
    return [];
  }

  clearSession(sessionKey: string): void {
    this.sessionIntents.delete(sessionKey);
  }

  resetForTesting(): void {
    this.inFlight.clear();
    this.cache.clear();
    this.sessionIntents.clear();
    this.contextHistory.clear();
    this.contextSeq = 0;
  }
}

export function getIntentCoordinator(): IntentCoordinator {
  const registry = globalThis as Record<string, unknown>;
  const existing = registry[INTENT_COORDINATOR_GLOBAL];
  if (existing instanceof IntentCoordinator) return existing;
  const created = new IntentCoordinator();
  registry[INTENT_COORDINATOR_GLOBAL] = created;
  return created;
}

export function turnMeaning(session: string, messageId?: string) {
  const bound = getIntentCoordinator().turnIntentFor(session);
  if (!messageId || !bound || bound.mode !== 'active' || bound.messageId !== messageId || bound.intent.kind !== 'classified') return;
  return bound.intent;
}
