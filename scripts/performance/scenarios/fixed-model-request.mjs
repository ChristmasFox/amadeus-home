import { withSpan } from '../../../packages/performance/dist/src/index.js';

const proxyBaseUrl = process.env.AMADEUS_PERFORMANCE_EGRESS_PROXY_BASE_URL;
const proxyToken = process.env.AMADEUS_PERFORMANCE_EGRESS_PROXY_TOKEN;
if (!proxyBaseUrl || !proxyToken) throw new Error('performance_egress_proxy_unavailable');

export default {
  profile: 'fixed-model',
  warmupIterations: 5,
  measurementIterations: 20,
  environment: {
    fixtureId: 'fixed-model-synthetic-responses-api-v1',
    concurrency: 1,
    coldWarm: 'warm',
    networkProfile: 'darwin-seatbelt-proxy-only',
  },
  sourceFiles: ['scripts/performance/scenarios/fixed-model-request.mjs'],
  scenarios: [{
    name: 'model.synthetic_responses_request',
    expectedModelRequests: 1,
    run: async () => {
      let response;
      let resultBytes = 0;
      await withSpan('model.request', async () => {
        await withSpan('model.first_byte', async () => {
          response = await fetch(new URL('responses', proxyBaseUrl), {
            method: 'POST',
            headers: {
              authorization: `Bearer ${proxyToken}`,
              'content-type': 'application/json',
              accept: 'text/event-stream',
            },
            body: JSON.stringify({
              model: 'gpt-6.1-terra',
              reasoning: { effort: 'low' },
              store: false,
              stream: true,
              input: [{
                role: 'user',
                content: [{ type: 'input_text', text: 'Reply with the single word OK.' }],
              }],
            }),
            redirect: 'error',
          });
        }, { modelId: 'gpt-6.1-terra', reasoningLevel: 'low' });
        if (!response.ok || !response.body) throw new Error('performance_model_response_failed');
        await withSpan('model.response_stream', async () => {
          const reader = response.body.getReader();
          try {
            while (true) {
              const item = await reader.read();
              if (item.done) break;
              resultBytes += item.value.byteLength;
            }
          } finally {
            reader.releaseLock();
          }
        });
      }, { modelId: 'gpt-6.1-terra', reasoningLevel: 'low' });
      return { resultBytes };
    },
  }],
};
