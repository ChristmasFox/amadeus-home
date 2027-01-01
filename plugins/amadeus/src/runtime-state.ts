import type { Prefix } from './prompt-prefix.js';
import type { PendingAnimation } from './animation-assets.js';
import type { Call } from './art-call.js';
import type { ArtTurn } from './art-delegate.js';
import type { ArtMemory } from './art-history.js';
import type { Ticket } from './art-worker.js';
import type { Turn as AssociationTurn } from './association-turns.js';
import type { Turn as CollectorTurn } from './capabilities/collector/register.js';
import type { HabitatRuntime } from './capabilities/habitat/register.js';
import type { CompletionPort, ImageTaskPort } from './delivery-boundary.js';
import type { Turn as GameTurn } from './group-game-turn.js';
import type { Prepared } from './group-vectors.js';
import type { Turn as SelfTurn } from './self.js';
import type { SpeechFeedback } from './speech-feedback.js';
import type { StickerDuel } from './sticker-choice.js';
import { createPowerTracker } from './capabilities/power-turns.js';

// OpenClaw can dispatch, build prompts and execute tools in different plugin instances.
// Share process-local state across them. Each capability owns expiry and cleanup.
class RuntimeState {
  readonly promptPrefixes = new Map<string, Prefix>();
  readonly companionChain = new Map<string, number>();
  readonly companionHumanEvents = new Set<string>();
  readonly selfTurns = new Map<string, SelfTurn>();
  readonly associations = new Set<AssociationTurn>();
  readonly gameTurns = new Set<GameTurn>();
  readonly collectorTurns = new Map<string, CollectorTurn>();
  readonly habitat: HabitatRuntime = { turns: new Map(), runs: new Map(), lastTarget: new Map() };
  readonly ibm5100 = createPowerTracker();
  readonly cloudPc = createPowerTracker();
  readonly writers = new Map<string, Promise<unknown>>();
  vectors?: Prepared;

  readonly artCalls = new Map<string, Call | null>();
  readonly artTurns = new Map<string, ArtTurn>();
  readonly tickets = new Map<string, Ticket>();
  readonly artMemory: ArtMemory = { entries: [], pending: new Map(), loadedFrom: null };
  readonly animations = new Map<string, PendingAnimation>();
  readonly imageStatusPorts = new Map<string, ImageTaskPort>();
  completionPorts = new Map<string, CompletionPort>();
  stickerDuel?: StickerDuel;
  speechFeedback?: SpeechFeedback;
}

const key = Symbol.for('amadeus.runtime.v1');
const host = globalThis as typeof globalThis & { [key]?: RuntimeState };
export const runtimeState = host[key] ??= new RuntimeState();
