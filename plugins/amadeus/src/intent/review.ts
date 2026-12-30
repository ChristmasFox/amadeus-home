import { resolveSystemOneUrl } from './jev-client.js';
import { parseCalibratedChoice } from './schema.js';

type Choice = { instructions: string; criteria: Record<string, string> };
export type Decisions = Record<string, string | undefined>;

// Only fixed application questions are passed here. User and draft text are untrusted state.
export async function decide(config: unknown, model: string, timeoutMs: number, state: Record<string, unknown>,
  questions: Record<string, Choice>, send = fetch): Promise<Decisions> {
  const key = process.env.OPENCLAW_9ROUTER_API_KEY?.trim();
  if (!key) return {};
  try {
    const response = await send(resolveSystemOneUrl(config), {
      method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + key },
      signal: AbortSignal.timeout(timeoutMs),
      body: JSON.stringify({ model, state, questions: Object.fromEntries(Object.entries(questions)
        .map(([id, question]) => [id, { type: 'choice', ...question }])) }),
    });
    if (!response.ok) return {};
    const { answers } = await response.json() as { answers?: Record<string, unknown> };
    const decisions: Decisions = {};
    for (const [id, question] of Object.entries(questions)) {
      const choice = parseCalibratedChoice(answers?.[id], Object.keys(question.criteria));
      if (choice && choice.probability >= 0.8 && choice.confidence >= 0.75) decisions[id] = choice.value;
    }
    return decisions;
  } catch { return {}; }
}
