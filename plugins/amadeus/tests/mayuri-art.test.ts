import { registerImageAssets } from '../src/image-assets.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import type { OpenClawPluginApi } from 'openclaw/plugin-sdk/core';
import { registerDeliveryBoundary } from '../src/delivery-boundary.js';
import { recentSketch } from '../src/mayuri-art.js';
import { TEST_GROUP_IDS } from '../src/thinking-level.js';

for (const agent of ['main', 'okabe']) test(agent + ' delegates only the creative prompt of a human group image request', async () => {
  const conversationId = [...TEST_GROUP_IDS][0]!;
  const accountId = agent === 'main' ? 'secondary' : agent;
  const sessionKey = 'agent:' + agent + ':whatsapp:group:' + conversationId + ':thread:whatsapp-account-' + accountId;
  type Params = Record<string, unknown>;
  let hook!: (event: Params, context: Params) => Promise<{params: Params} | undefined>;
  let hookTimeout: number | undefined;
  const calls: {agentId: string; message: string; timeoutMs: number; extraSystemPrompt: string}[] = [];
  const api = {
    registerTool() {}, config: { agents: { defaults: { mediaModels: { image: 'openai/amadeus-image' } } } }, pluginConfig: {}, logger: { info() {}, warn() {} },
    on(name: string, fn: typeof hook, options?: { timeoutMs?: number }) {
      if (name === 'before_tool_call') {
        hook = fn;
        hookTimeout = options?.timeoutMs;
      }
    },
    runtime: {
      agent: { resolveAgentDir: () => '.', resolveAgentWorkspaceDir: () => '.' },
      subagent: { async complete(input: typeof calls[number]) {
        calls.push(input);
        return { text: calls.length <= 3 ? 'medium|雨滴顺着小伞滚进水洼' : '{"deliverAs":"self"}' };
      } },
    },
  } as unknown as OpenClawPluginApi;
  const boundary = registerDeliveryBoundary(api);
  registerImageAssets(api);
  const unexpected = async () => { throw Error('unexpected delivery'); };
  const start = (id: string, request: string) => boundary.createWhatsAppPlan({
    sessionKey, accountId, conversationId, messageId: id, artRequest: request, inboundVoice: false,
    start() {}, stop() {}, sendImage: unexpected, sendDocument: unexpected, sendVoice: unexpected,
    sendSavedSticker: unexpected, sendText: unexpected,
  }).replyOptions.onAgentRunStart(id);
  const runId = 'image-' + agent;
  start(runId, '画一把小雨伞');
  start(runId + '-next', '另一条新消息');
  const params = { prompt: '雨伞', deliverAs: 'mayuri', image: 'reference' };
  const invoke = (data: Params, session = sessionKey) => hook({toolName:'image_generate', params:data, runId}, {sessionKey:session});
  assert.equal((await invoke({...params, deliverAs:'self'}))?.params.prompt?.toString().startsWith('雨伞'), true);
  assert.equal(await invoke({action:'status'}), undefined);
  assert.equal((await invoke(params, sessionKey + '-other'))?.params.quality, 'auto');
  assert.equal(calls.length, 0);
  const design = (await invoke({...params, quality:'auto', model:'untrusted', aspectRatio:'16:9'}))!.params;
  assert.match(String(design.prompt), /^雨滴顺着小伞滚进水洼.*编辑范围约束/su);
  assert.equal(design.image, 'reference');
  assert.equal(design.model, '');
  assert.equal(design.quality, 'medium');
  assert.equal((await invoke({...params, deliverAs:'self', quality:'low'}))?.params.quality, 'low');
  assert.equal(design.size, '1536x1024');
  assert.equal((await invoke({...params, quality:'xhigh'}))?.params.quality, 'medium');
  assert.equal(JSON.parse(calls[0]!.message).brief, undefined);
  assert.equal(JSON.parse(calls[0]!.message).requestedQuality, undefined);
  const explicit = runId + '-explicit';
  start(explicit, '画一把小雨伞，画质 xhigh');
  const result = await hook({toolName:'image_generate', params:{...params, quality:'auto'}, runId:explicit}, {sessionKey});
  assert.equal(result?.params.quality, 'xhigh');
  assert.equal(calls[0]?.agentId, 'mayuri');
  assert.match(calls[0]!.extraSystemPrompt, /按你自己的性格和喜好自由设计/u);
  assert.match(calls[0]!.extraSystemPrompt, /以群友原话为准/u);
  assert.equal(calls[0]?.timeoutMs, 30_000);
  assert.ok(hookTimeout && hookTimeout > calls[0]!.timeoutMs);
  assert.equal(JSON.parse(calls[0]!.message).request, '画一把小雨伞');
  assert.equal(recentSketch(conversationId), '雨滴顺着小伞滚进水洼');
  assert.equal(recentSketch('elsewhere'), undefined);
  assert.match(String((await invoke(params))?.params.prompt), /^雨伞.*编辑范围约束/su);
});
