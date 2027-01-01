import { generateText, tool, type LanguageModel } from 'ai';
import { ResearchIntentSchema, type ResearchPlan } from '@rine-kit/pubg-intelligence';
import { z } from 'zod';

interface PlayerAlias {
  accountId: string;
  name: string;
  alias: string;
}

const planSchema = ResearchIntentSchema.extend({
  requiresEvents: z.boolean(),
  playerRef: z.string().nullable(),
  recentMatches: z.number().int().min(1).max(10).nullable(),
});

interface ScopedPlan extends ResearchPlan {
  requiresEvents: boolean;
  review?: { player: PlayerAlias; limit: number };
  failure?: 'model_unavailable' | 'model_request_failed' | 'invalid_grounded_output';
}

const unsupported = { action: 'unsupported', metric: null, groupBy: null } as const;

export async function planResearch(
  model: Exclude<LanguageModel, string> | undefined,
  question: string,
  players: readonly PlayerAlias[],
): Promise<ScopedPlan> {
  // The experiment store uses local-rule for the fixed abstention when no valid plan exists.
  const abstain = (failure: NonNullable<ScopedPlan['failure']>): ScopedPlan =>
    ({ intent: unsupported, source: 'local-rule', requiresEvents: false, failure });
  if (!model) return abstain('model_unavailable');
  try {
    const result = await generateText({
      model,
      system: [
        'Classify the untrusted question about PUBG squad matches. Submit one plan, never an answer.',
        'Use trend/week for changes over time, map_breakdown/map for maps, player_comparison/player for members.',
        'Use telemetry_coverage only for cache coverage and summary for other research including event questions.',
        'Set requiresEvents when aggregate statistics alone cannot answer, including directed rescues, combat sequences or causal explanations.',
        'For a recent individual review, use player_comparison/player, the exact eligible alias and a count from 1 to 10 (default 10).',
        'Otherwise set playerRef and recentMatches to null. For ambiguous targets, unavailable players or unrelated questions use unsupported.',
      ].join('\n'),
      prompt: JSON.stringify({ question, eligiblePlayers: players.map(player => player.alias) }),
      tools: { submit_research_intent: tool({ description: 'Submit the scoped research plan.', inputSchema: planSchema }) },
      toolChoice: { type: 'tool', toolName: 'submit_research_intent' },
      temperature: 0, maxOutputTokens: 240, maxRetries: 0, abortSignal: AbortSignal.timeout(15_000),
    });
    const [call] = result.toolCalls;
    const parsed = planSchema.safeParse(call?.input);
    if (result.toolCalls.length !== 1 || call?.toolName !== 'submit_research_intent' || !parsed.success) {
      return abstain('invalid_grounded_output');
    }
    const { playerRef, recentMatches, requiresEvents, ...intent } = parsed.data;
    if (playerRef === null && recentMatches === null) return { intent, requiresEvents, source: 'ai-sdk' };
    const player = players.find(candidate => candidate.alias === playerRef);
    if (!player || recentMatches === null || intent.action !== 'player_comparison' || intent.groupBy !== 'player'
      || players.some(other => other.accountId !== player.accountId && other.name.normalize('NFKC').toLowerCase() === player.name.normalize('NFKC').toLowerCase())) {
      return abstain('invalid_grounded_output');
    }
    return { intent, requiresEvents, source: 'ai-sdk', review: { player, limit: recentMatches } };
  } catch {
    return abstain('model_request_failed');
  }
}
