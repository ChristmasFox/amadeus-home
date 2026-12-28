import { isDeepStrictEqual } from 'node:util';
import { validPlan, type Plan } from './aggregate.js';
import { FACT_TOOLS, type EvidenceVerdict } from '@rine-kit/pubg-reply';

export type Scope = 'team' | 'self' | 'named' | 'none';
export type Request = { scope: Scope; count?: number; damagePeriod?: 'today' | 'yesterday' | 'day_before_yesterday' };
export type Claim = 'none' | 'team' | 'individual' | 'weapon' | 'unknown';
export type Review = {
  request(body: string, session: string, messageId?: string): Request | Promise<Request>;
  claim(input: { request: string; draft: string; previous: string; scope?: Scope; runId?: string; raw: string; messages: unknown[] }): Claim | Promise<Claim>;
};
type Boundary = { reviewPubgRequest?: Review['request']; reviewPubgClaim?: Review['claim'] };
function boundary() {
  return (globalThis as Record<string, unknown>).__amadeusDeliveryBoundaryV2_20260930 as Boundary | undefined;
}
export const semanticReview: Review = {
  request: (...args) => boundary()?.reviewPubgRequest?.(...args) ?? { scope: 'none' },
  claim: input => boundary()?.reviewPubgClaim?.(input) ?? 'unknown',
};
export function messageText(content: unknown): string {
  if (typeof content === 'string') return content;
  return Array.isArray(content) ? content.filter(part => part?.type === 'text').map(part => part.text ?? '').join('\n') : '';
}
export function currentTurn(messages: unknown) {
  const rows = Array.isArray(messages) ? messages : [];
  let start = rows.length;
  while (start && rows[start - 1]?.role !== 'user') start--;
  const request = messageText(rows[start - 1]?.content);
  const previous = rows.slice(Math.max(0, start - 9), start - 1).reverse().find(row => row?.role === 'user');
  return { request, previous: messageText(previous?.content), entries: start ? rows.slice(start) : [] };
}
const weapon = 'amadeus_pubg_weapon_mastery';
const aggregate = 'pubg_aggregate_telemetry';
// Only the anchor filters define the denominator. Related events can belong to teammates.
function individualAnchor(plan: Plan) {
  const players = new Set(plan.where.filter(c => c.field === 'player' && c.op === 'eq').map(c => c.value));
  return plan.side === 'ours' && players.size === 1 && !players.has('OTHER');
}
type Call = { plan?: Plan; name: string; id: string; team: boolean; wrapped: boolean };

// Correlate both native and directory calls. Never interpret arbitrary user or assistant JSON as a receipt.
export function assessPubgEvidence(messages: unknown, claim: Claim, scope?: Scope): EvidenceVerdict {
  if (claim === 'unknown') return 'missing_data';
  if (claim === 'none') return 'not_applicable';
  const { entries } = currentTurn(messages);
  const seen = new Set<string>();
  const calls: Call[] = [];
  let verdict: EvidenceVerdict = 'missing_data';
  for (const row of entries) {
    if (row?.role === 'assistant' && Array.isArray(row.content)) {
      for (const part of row.content) {
        if (part?.type !== 'toolCall') continue;
        const wrapped = part.name === 'tool_call';
        const id = part.arguments?.id;
        const name = wrapped ? (typeof id === 'string' && id.startsWith('openclaw:pubg:') ? id.slice(14) : '') : part.name;
        if (!FACT_TOOLS.has(name) && name !== weapon && name !== aggregate) continue;
        if (typeof part.id !== 'string' || !part.id.trim()) continue;
        if (seen.has(part.id)) return 'missing_data';
        seen.add(part.id);
        const args = wrapped ? part.arguments.args : part.arguments;
        const call: Call = { name, wrapped, id: part.id, team: args?.team === true };
        if (name === aggregate && call.team) {
          const { team, selector, ...plan } = args;
          if (selector && validPlan(plan)) call.plan = plan;
        }
        calls.push(call);
      }
      continue;
    }
    if (row?.role !== 'toolResult') continue;
    const index = calls.findIndex(c => c.id === row.toolCallId && (c.wrapped ? 'tool_call' : c.name) === row.toolName);
    if (index < 0) continue;
    const [call] = calls.splice(index, 1);
    if ((claim === 'weapon') !== (call.name === weapon)) continue;
    verdict = 'missing_data';
    if (row.isError) continue;
    try {
      let data = JSON.parse(messageText(row.content));
      if (call.wrapped) {
        if (data?.tool?.id !== 'openclaw:pubg:' + call.name || data.tool.name !== call.name || data.result?.isError) continue;
        const inner = JSON.parse(messageText(data.result?.content));
        if (data.result.details && data.result.details.status !== inner?.status) continue;
        data = inner;
      }
      if (call.name === aggregate && (!call.plan || !isDeepStrictEqual(call.plan, data?.plan) ||
          !Array.isArray(data?.rows) || !Number.isInteger(data.verified) || !Number.isInteger(data.selected) ||
          data.verified < 1 || data.selected > 100 ||
          !(data.status === 'ok' ? data.verified === data.selected :
            data.status === 'partial' && data.verified < data.selected))) continue;
      if (data?.error || !(call.name === weapon ? data?.status === 'ok' && Array.isArray(data.data?.weapons)
        : ['ok', 'partial', 'no_matches'].includes(data?.status))) continue;
      const individual = scope === 'named' || scope === 'self' || claim === 'individual';
      const scoped = call.plan && scope !== 'self' && individualAnchor(call.plan);
      verdict = individual && call.team && !scoped ? 'wrong_scope' : 'verified';
    } catch { /* invalid receipt */ }
  }
  return verdict;
}
