import { classifyTurnIntent } from './jev-client.js';
import type { ResolvedRoute } from './router.js';
import type { IntentInput, IntentMode, TurnIntent } from './schema.js';

export const INTENT_COORDINATOR_GLOBAL = '__amadeusIntentCoordinatorV1';
const CACHE_TTL_MS = 5 * 60_000;
const MAX_CACHE_ENTRIES = 512;

export type IntentLogger = Readonly<{
  info(message: string): void;
  warn?(message: string): void;
}>;

export type BoundTurnIntent = Readonly<{
  messageId: string;
  mode: IntentMode;
  intent: TurnIntent;
  route: ResolvedRoute;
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
  describeRoute?: (intent: TurnIntent) => string;
}>;

type CachedIntent = Readonly<{
  intent: TurnIntent;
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
    const pending = classifyTurnIntent({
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
            modality: intent.modality.value,
            modality_p: round3(intent.modality.probability),
            ...(intent.addressedElsewhere ? { silence_p: round3(intent.addressedElsewhere.probability) } : {}),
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

  clearSession(sessionKey: string): void {
    this.sessionIntents.delete(sessionKey);
  }

  resetForTesting(): void {
    this.inFlight.clear();
    this.cache.clear();
    this.sessionIntents.clear();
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
