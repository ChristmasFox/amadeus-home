export function failureText(value: unknown): string;
export function classifyImageGenerationFailure(value: unknown):
  'safety_refusal' | 'provider_unavailable' | 'account_unavailable' | 'invalid_request' | 'unknown';
