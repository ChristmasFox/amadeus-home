import { buildJevRequest } from './questions.js';
import { parseJevResponse, type IntentInput, type TurnIntent } from './schema.js';

const DEFAULT_NINE_ROUTER_BASE_URL = 'http://9router:20128/v1';

export function resolveSystemOneUrl(config: unknown): string {
  const root = (config ?? {}) as {
    models?: { providers?: Record<string, { baseUrl?: unknown }> };
  };
  const rawBase = root.models?.providers?.nine_router?.baseUrl;
  const trimmed = (
    typeof rawBase === 'string' && rawBase.trim() ? rawBase.trim() : DEFAULT_NINE_ROUTER_BASE_URL
  ).replace(/\/+$/u, '');
  if (trimmed.endsWith('/v1/systemone')) return trimmed;
  if (trimmed.endsWith('/v1')) return `${trimmed}/systemone`;
  return `${trimmed}/v1/systemone`;
}

export type ClassifyIntentOptions = Readonly<{
  config: unknown;
  input: IntentInput;
  model: string;
  timeoutMs: number;
  groupMemory?: boolean;
  apiKey?: string;
  fetchImpl?: typeof fetch;
  now?: () => number;
}>;

function isTimeoutError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return error.name === 'TimeoutError' || error.name === 'AbortError';
}

export async function classifyTurnIntent(options: ClassifyIntentOptions): Promise<TurnIntent> {
  const key = (options.apiKey ?? process.env.OPENCLAW_9ROUTER_API_KEY)?.trim();
  if (!key) return { kind: 'unavailable', reason: 'missing_auth', ms: 0 };
  const now = options.now ?? Date.now;
  const fetchImpl = options.fetchImpl ?? fetch;
  const started = now();
  const elapsed = () => Math.max(0, Math.round(now() - started));
  const url = resolveSystemOneUrl(options.config);
  const payload = buildJevRequest(options.model, options.input, options.groupMemory);
  let response: Response;
  try {
    response = await fetchImpl(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${key}`,
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(options.timeoutMs),
    });
  } catch (error) {
    return {
      kind: 'unavailable',
      reason: isTimeoutError(error) ? 'timeout' : 'http_error',
      ms: elapsed(),
    };
  }
  if (!response.ok) {
    return { kind: 'unavailable', reason: 'http_error', ms: elapsed() };
  }
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    return { kind: 'unavailable', reason: 'invalid_payload', ms: elapsed() };
  }
  return parseJevResponse(body, {
    requireAddressedElsewhere: options.input.surface === 'whatsapp_group',
    fallbackModel: options.model,
    ms: elapsed(),
  });
}
