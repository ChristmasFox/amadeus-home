import { classifyTurnIntent, type ClassifyIntentOptions } from './jev-client.js';
import { resolveTurnRoute, type RouteFacts } from './router.js';
import type { TurnIntent } from './schema.js';
import type { IntentCoordinator } from './coordinator.js';

export type MemoryRequest = { session: string; id: string; facts: RouteFacts };
type Answer = Extract<TurnIntent, { kind:'classified' }>;
type Ticket = MemoryRequest & { body: string; timely: () => boolean; pending: Promise<TurnIntent> };
const tickets = new WeakMap<TurnIntent, Ticket>();

function access(intent: Answer) {
  const scope = intent.memoryScope;
  if (!scope || scope.value === 'outside') return;
  const { here, attributed, outside } = scope.probabilities;
  if (Math.abs(here + attributed + outside - 1) > 0.011 || here + attributed < 0.8 || outside > 0.2 ||
      scope.probability !== Math.max(here, attributed, outside)) return;
  return scope.value === 'here' && here >= 0.8 && scope.confidence >= 0.75 ? 'here' : 'attributed';
}

function bounded(request: Promise<TurnIntent>, timeoutMs: number, start: number, now: () => number) {
  const timeout: TurnIntent = { kind:'unavailable', reason:'timeout', ms:timeoutMs };
  return new Promise<TurnIntent>((resolve, reject) => {
    const timer = setTimeout(() => resolve(timeout), timeoutMs);
    timer.unref();
    request.then(value => {
      clearTimeout(timer);
      resolve(now() - start <= timeoutMs ? value : timeout);
    }, error => { clearTimeout(timer); reject(error); });
  });
}

// Routing gets the original deadline. Only the memory reader can await the same request again.
export async function groupClassifier(scope: MemoryRequest | undefined, options: ClassifyIntentOptions) {
  if (!scope) return classifyTurnIntent(options);
  const now = options.now ?? Date.now;
  const start = now();
  const facts = scope.facts;
  const eligible = facts.surface === 'whatsapp_group' && !facts.mentionedOther &&
    (!facts.mentionedAccount || facts.mentionedAccount === facts.accountId) && scope.session.endsWith(':thread:whatsapp-account-' + facts.accountId) &&
    !facts.hasInboundMedia && !facts.hasQuote && !facts.inboundVoice && !facts.duelActive;
  const hard = eligible ? Math.max(options.timeoutMs, Math.min(options.timeoutMs + 2500, 6500)) : options.timeoutMs;
  const request = classifyTurnIntent({ ...options, groupMemory:true, timeoutMs:hard });
  const pending = bounded(request, hard, start, now);
  const initial = hard > options.timeoutMs ? await bounded(pending, options.timeoutMs, start, now) : await pending;
  tickets.set(initial, { ...scope, body:options.input.text, timely:() => eligible && now() - start <= hard, pending });
  return initial;
}

function lateRecall(intent: Answer, facts: RouteFacts) {
  if (intent.memory?.value !== 'recall' || intent.memory.probability < 0.8 || intent.memory.confidence < 0.75 ||
      intent.art.value !== 'none' || intent.duel?.value !== 'none' ||
      (intent.toolDomain?.value !== 'none' && intent.toolDomain?.value !== 'memory') ||
      (intent.groupResponder?.value !== 'any' && intent.groupResponder?.value !== 'kurisu')) return false;
  const route = resolveTurnRoute(facts, intent);
  return route.kind === 'chat' && !route.suggestSilence && (!route.targetAccount || route.targetAccount === facts.accountId) &&
    (!route.directTools?.length || (route.toolDomain === 'memory' && intent.toolDomain.value === 'memory'));
}

export function allowGroupBackground(coordinator: IntentCoordinator, session: string, id?: string) {
  const bound = coordinator.turnIntentFor(session);
  const ticket = bound && tickets.get(bound.intent);
  if (!ticket || !bound) return true;
  return bound.mode === 'active' && bound.messageId === id && ticket.id === id && ticket.session === session &&
    bound.intent.kind === 'classified' && access(bound.intent) === 'here';
}

export async function groupMemoryFor(coordinator: IntentCoordinator, session: string, id: string, body: string) {
  const bound = coordinator.turnIntentFor(session);
  if (!bound || bound.mode !== 'active' || bound.messageId !== id || bound.route.kind !== 'chat' || bound.route.suggestSilence) return;
  const ticket = tickets.get(bound.intent);
  if (!ticket || ticket.session !== session || ticket.id !== id) return;
  const current = () => coordinator.turnIntentFor(session) === bound;
  let answer = bound.intent;
  if (answer.kind === 'unavailable' && answer.reason === 'timeout') {
    if (!ticket.timely() || ticket.body !== body.trim() || !session.endsWith(':thread:whatsapp-account-' + ticket.facts.accountId) ||
        (bound.route.targetAccount && bound.route.targetAccount !== ticket.facts.accountId)) return;
    answer = await ticket.pending;
    if (!current() || !ticket.timely() || answer.kind !== 'classified' || !lateRecall(answer, ticket.facts)) return;
  }
  if (answer.kind !== 'classified') return;
  const scope = access(answer);
  if (scope && answer.memory) return { scope, memory:answer.memory, current };
}
