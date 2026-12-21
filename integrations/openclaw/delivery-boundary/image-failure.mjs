export function failureText(value) {
  if (value instanceof Error) return `${value.name} ${value.message}`;
  if (typeof value === 'string' || typeof value === 'number') return String(value);
  if (value && typeof value === 'object') {
    const entries = [value.name, value.message, value.code, value.status,
      value.error?.name, value.error?.message, value.error?.code, value.error?.status,
      value.body, value.response?.status, value.response?.data?.error?.message];
    return entries.filter((entry) => typeof entry === 'string' || typeof entry === 'number').join(' ');
  }
  return String(value ?? '');
}

/** Classifies provider failures without exposing raw upstream payloads to users. */
export function classifyImageGenerationFailure(value) {
  const text = failureText(value).toLowerCase();
  if (/(?:safety|moderation|content\s+policy|policy\s+(?:violation|refusal)|prompt\s+(?:blocked|rejected)|unsafe|disallowed|prohibited|responsible\s+ai|violat\w*\s+(?:guideline|policy)|copyright\s+restriction)/u.test(text)) return 'safety_refusal';
  // The legacy Codex adapter emits "Plus/Pro required" whenever its SSE parser
  // sees no final image; that string alone is NOT an upstream entitlement verdict.
  const status = value && typeof value === 'object'
    ? Number(value.status ?? value.error?.status ?? value.response?.status)
    : NaN;
  if ([401, 402, 403].includes(status) ||
      /(?:account\w*\s+(?:locked|unavailable)|all\s+\d+\s+accounts\s+locked|no\s+credentials|model\s+lock|invalid\s+(?:api\s+)?key|unauthorized)/u.test(text)) return 'account_unavailable';
  if (/(?:invalid\s+(?:prompt|request|model|parameter)|unsupported|missing\s+(?:required\s+)?field|malformed|bad\s+request|validation)/u.test(text)) return 'invalid_request';
  if (/(?:\b(?:408|409|425|429|500|502|503|504)\b|image_result_missing|sse_incomplete|transport_interrupted|upstream_failed|server_overloaded|timeout|timed\s+out|temporar(?:y|ily)|upstream|connection\s+(?:reset|closed)|network\s+error)/u.test(text)) return 'provider_unavailable';
  return 'unknown';
}
