#!/usr/bin/env node
import assert from 'node:assert/strict';
import { patchImageComboSource } from './patch-image-combo-safety.mjs';
import {
  formatResolvedModel,
  MARKER,
  patchComboRuntimeModelSource,
  rewriteRuntimeModelBody,
  rewriteRuntimeModelText,
} from './patch-combo-runtime-model.mjs';

// 1. formatResolvedModel
assert.equal(formatResolvedModel('cyai/deepseek-v4.1-flash-1017'), 'deepseek-v4.1-flash-1017');
assert.equal(formatResolvedModel('cx/gpt-6-luna'), 'gpt-6-luna');
assert.equal(formatResolvedModel('openai-compatible-x/Qwen/qwen-plus'), 'Qwen/qwen-plus');
assert.equal(formatResolvedModel('gpt-5.4'), 'gpt-5.4');
assert.equal(formatResolvedModel(''), '');
assert.equal(formatResolvedModel('   '), '');
assert.equal(formatResolvedModel(null), '');
assert.equal(formatResolvedModel(undefined), '');
assert.equal(formatResolvedModel(123), '');

// 2. rewriteRuntimeModelText
const runtimePrompt = [
  'You are Kurisu.',
  'Current model identity: nine_router/arthur-combo. If asked what model you are, answer with this value for the current run.',
  'Example: model=nine_router/arthur-combo should stay untouched on non-Runtime lines.',
  'Runtime: agent=kurisu | host=amadeus | model=nine_router/arthur-combo | default_model=nine_router/arthur-combo | channel=whatsapp',
].join('\n');

const rewrittenPrompt = rewriteRuntimeModelText(runtimePrompt, 'deepseek-v4.1-flash-1017');
assert.equal(
  rewrittenPrompt,
  [
    'You are Kurisu.',
    'Current model identity: deepseek-v4.1-flash-1017. If asked what model you are, answer with this value for the current run.',
    'Example: model=nine_router/arthur-combo should stay untouched on non-Runtime lines.',
    'Runtime: agent=kurisu | host=amadeus | model=deepseek-v4.1-flash-1017 | default_model=deepseek-v4.1-flash-1017 | channel=whatsapp',
  ].join('\n'),
);

assert.equal(
  rewriteRuntimeModelText('Current model identity: nine_router/v1.2-combo. If asked what model you are, answer with this value.', 'gpt-6-luna'),
  'Current model identity: gpt-6-luna. If asked what model you are, answer with this value.',
);

assert.equal(
  rewriteRuntimeModelText('Runtime: model=9router/my-combo | default_model=9router/fallback', 'gpt-6-luna'),
  'Runtime: model=gpt-6-luna | default_model=gpt-6-luna',
);

const untouchedText = 'Runtime: model=openai/gpt-5.4 | default_model=anthropic/claude-4';
assert.equal(rewriteRuntimeModelText(untouchedText, 'gpt-6-luna'), untouchedText);

// 3. rewriteRuntimeModelBody: OpenAI chat messages (string + array) and untouched roles
const chatBody = {
  model: 'nine_router/arthur-combo',
  messages: [
    { role: 'system', content: runtimePrompt },
    {
      role: 'developer',
      content: [
        { type: 'text', text: 'Runtime: model=9router/dev-combo' },
        { type: 'image_url', image_url: { url: 'https://example.com/a.png' } },
      ],
    },
    { role: 'user', content: 'Runtime: model=nine_router/arthur-combo' },
    { role: 'assistant', content: 'Runtime: model=nine_router/arthur-combo' },
    { role: 'tool', content: 'Runtime: model=nine_router/arthur-combo' },
  ],
};

const nextChatBody = rewriteRuntimeModelBody(chatBody, 'cx/gpt-6-luna');
assert.notEqual(nextChatBody, chatBody);
assert.match(nextChatBody.messages[0].content, /model=gpt-6-luna \| default_model=gpt-6-luna/);
assert.equal(nextChatBody.messages[1].content[0].text, 'Runtime: model=gpt-6-luna');
assert.equal(nextChatBody.messages[1].content[1], chatBody.messages[1].content[1]);
assert.equal(nextChatBody.messages[2], chatBody.messages[2]);
assert.equal(nextChatBody.messages[3], chatBody.messages[3]);
assert.equal(nextChatBody.messages[4], chatBody.messages[4]);
// Original body was not mutated
assert.match(chatBody.messages[0].content, /model=nine_router\/arthur-combo/);
assert.equal(chatBody.messages[1].content[0].text, 'Runtime: model=9router/dev-combo');

// 4. Anthropic system (string and array)
const anthropicStrBody = { system: 'Runtime: model=nine_router/okabe-combo', messages: [] };
const nextAnthropicStr = rewriteRuntimeModelBody(anthropicStrBody, 'cyai/deepseek-v4.1-flash-1017');
assert.equal(nextAnthropicStr.system, 'Runtime: model=deepseek-v4.1-flash-1017');
assert.equal(anthropicStrBody.system, 'Runtime: model=nine_router/okabe-combo');

const anthropicArrBody = {
  system: [{ type: 'text', text: 'Intro' }, { type: 'text', text: 'Runtime: default_model=nine_router/mayuri-combo' }],
};
const nextAnthropicArr = rewriteRuntimeModelBody(anthropicArrBody, 'openai-compatible-x/Qwen/qwen-plus');
assert.equal(nextAnthropicArr.system[0], anthropicArrBody.system[0]);
assert.equal(nextAnthropicArr.system[1].text, 'Runtime: default_model=Qwen/qwen-plus');
assert.equal(anthropicArrBody.system[1].text, 'Runtime: default_model=nine_router/mayuri-combo');

// 5. Responses API instructions & input
const responsesBody = {
  instructions: 'Runtime: model=nine_router/arthur-combo',
  input: [
    { role: 'developer', content: 'Runtime: default_model=9router/arthur-combo' },
    { role: 'system', content: [{ type: 'input_text', text: 'Runtime: model=nine_router/arthur-combo' }] },
    { role: 'user', content: 'Runtime: model=nine_router/arthur-combo' },
  ],
};
const nextResponses = rewriteRuntimeModelBody(responsesBody, 'gpt-5.4');
assert.equal(nextResponses.instructions, 'Runtime: model=gpt-5.4');
assert.equal(nextResponses.input[0].content, 'Runtime: default_model=gpt-5.4');
assert.equal(nextResponses.input[1].content[0].text, 'Runtime: model=gpt-5.4');
assert.equal(nextResponses.input[2], responsesBody.input[2]);
assert.equal(responsesBody.instructions, 'Runtime: model=nine_router/arthur-combo');

// 6. Copy-on-write identity when unchanged (preserves non-enumerable properties for image requests)
const imageBody = { prompt: 'a cat in akihabara' };
Object.defineProperty(imageBody, '__amadeusTraceId', { value: 'trace-123', configurable: true });
Object.defineProperty(imageBody, '__amadeusImageAttempt', { value: 1, configurable: true });
const sameImageBody = rewriteRuntimeModelBody(imageBody, 'cx/gpt-image-2.5');
assert.equal(sameImageBody, imageBody);
assert.equal(sameImageBody.__amadeusTraceId, 'trace-123');
assert.equal(sameImageBody.__amadeusImageAttempt, 1);

// 7. Composition with patchImageComboSource + 2-model fallback execution
const source = [
  'async function H({body:a,models:b,handleSingleModel:c,log:i,comboName:j,comboStrategy:k,comboStickyLimit:l=1,autoSwitch:m=!0,sessionId:n=null,smartPolicy:o="smart",sessionSticky:p=!0,confidenceThreshold:q=.8,resolveSmartChoice:r=null}){',
  'let s=b,t=null;let v=null,z=null,A=null,B=null;for(let b=0;b<s.length;b++){let f=s[b];i.info("COMBO",`Trying model ${b+1}/${s.length}: ${f}`);try{let g=await c(a,f);if(g.ok){let a=null;try{a=await x(g,i)}catch(a){return new Response("empty")}if(!a){if(b!==s.length-1&&(g.headers?.get?.("content-type")||"").includes("application/json"))try{let a=await g.clone().json();if(function(a){return !1}(a)){',
  'i.warn("COMBO",`Model ${f} returned HTTP 200 with zero usable content, falling back to next model`),"smart"===k&&n&&f===t&&(0,w.F5)(j,n),v="Zero usable content",A=200;continue}}catch{}return i.info("COMBO",`Model ${f} succeeded`),g}if("content"===a.outcome)return i.info("COMBO",`Model ${f} succeeded${a.timedOut?" (peek deadline; committed)":""}`),a.response}',
  '"smart"===k&&n&&f===t&&(0,w.F5)(j,n);let l=g.statusText||"",m=null;try{let a=await g.clone().json();l=a?.error?.message||a?.error||a?.message||l,m=a?.retryAfter||null}catch{}if(m&&(!z||new Date(m)<new Date(z))&&(z=m),"string"!=typeof l)try{l=JSON.stringify(l)}catch{l=String(l)}',
  'let{provider:o}=(0,h.Xh)(f),p="claude"===o?(0,e.h_)(g.status,l,g.headers):null,{shouldFallback:q,cooldownMs:r,requestScoped:y}=p?{shouldFallback:!p.requestScoped,cooldownMs:p.cooldownMs||0,requestScoped:!0===p.requestScoped}:(0,d.hk)(g.status,l,0,o);if(!q&&!y)return i.warn("COMBO",`Model ${f} failed (no fallback)`,{status:g.status}),g;if(y){i.warn("COMBO",`Model ${f} rejected the request (${g.status}), trying next`,{status:g.status}),v=l||String(g.status),A||(A=g.status),B||(B=g);continue}',
  'r&&r>0&&r<=5e3&&await new Promise(a=>setTimeout(a,r)),v=l||String(g.status),A||(A=g.status),i.warn("COMBO",`Model ${f} failed, trying next`,{status:g.status})',
  '}catch(a){"smart"===k&&n&&f===t&&(0,w.F5)(j,n),v=a.message||String(a),A||(A=500),i.warn("COMBO",`Model ${f} threw error, trying next`,{error:v})}}if(B)return B;let D=v&&v.toLowerCase().includes("no credentials")?503:A||503,F=v||"All combo models unavailable";return new Response(JSON.stringify({error:{message:F}}),{status:D})}',
].join('');

const imagePatched = patchImageComboSource(source);
const both = patchComboRuntimeModelSource(imagePatched);
assert.match(both, new RegExp(MARKER));
assert.equal(patchImageComboSource(both), both);
assert.equal(patchComboRuntimeModelSource(both), both);

const comboFactory = new Function('d', 'e', 'h', 'x', `${both};return H;`);
const combo = comboFactory(
  { hk: () => ({ shouldFallback: true, cooldownMs: 0 }) },
  { h_: () => null },
  { Xh: model => ({ provider: String(model).split('/')[0] }) },
  async () => null,
);

const seenCalls = [];
const originalBody = {
  model: 'nine_router/arthur-combo',
  messages: [
    {
      role: 'system',
      content: 'Current model identity: nine_router/arthur-combo. If asked what model you are, answer with this value for the current run.',
    },
    {
      role: 'user',
      content: '<<<BEGIN_OPENCLAW_INTERNAL_CONTEXT>>>\nRuntime: agent=kurisu | model=nine_router/arthur-combo | default_model=nine_router/arthur-combo | channel=whatsapp',
    },
    {
      role: 'user',
      content: 'Runtime: model=nine_router/arthur-combo (user quoted line)',
    },
  ],
};

const result = await combo({
  body: originalBody,
  models: ['cyai/deepseek-v4.1-flash-1017', 'cx/gpt-6-luna'],
  handleSingleModel: async (body, model) => {
    seenCalls.push({ model, body });
    if (model === 'cyai/deepseek-v4.1-flash-1017') {
      return new Response(JSON.stringify({ error: { message: 'rate limited' } }), { status: 429 });
    }
    return new Response(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  },
  log: { info() {}, warn() {} },
  comboName: 'arthur-combo',
  autoSwitch: false,
});

assert.equal(result.status, 200);
assert.equal(seenCalls.length, 2);
assert.equal(
  seenCalls[0].body.messages[0].content,
  'Current model identity: deepseek-v4.1-flash-1017. If asked what model you are, answer with this value for the current run.',
);
assert.equal(
  seenCalls[0].body.messages[1].content,
  '<<<BEGIN_OPENCLAW_INTERNAL_CONTEXT>>>\nRuntime: agent=kurisu | model=deepseek-v4.1-flash-1017 | default_model=deepseek-v4.1-flash-1017 | channel=whatsapp',
);
assert.equal(
  seenCalls[1].body.messages[0].content,
  'Current model identity: gpt-6-luna. If asked what model you are, answer with this value for the current run.',
);
assert.equal(
  seenCalls[1].body.messages[1].content,
  '<<<BEGIN_OPENCLAW_INTERNAL_CONTEXT>>>\nRuntime: agent=kurisu | model=gpt-6-luna | default_model=gpt-6-luna | channel=whatsapp',
);
assert.equal(seenCalls[0].body.messages[2].content, 'Runtime: model=nine_router/arthur-combo (user quoted line)');
assert.equal(seenCalls[1].body.messages[2].content, 'Runtime: model=nine_router/arthur-combo (user quoted line)');
assert.equal(
  originalBody.messages[0].content,
  'Current model identity: nine_router/arthur-combo. If asked what model you are, answer with this value for the current run.',
);
assert.equal(
  originalBody.messages[1].content,
  '<<<BEGIN_OPENCLAW_INTERNAL_CONTEXT>>>\nRuntime: agent=kurisu | model=nine_router/arthur-combo | default_model=nine_router/arthur-combo | channel=whatsapp',
);

// 8. Anchor drift throws
assert.throws(() => patchComboRuntimeModelSource('Trying model ${x}'), /combo_runtime_model_anchor_drift:0/);
assert.throws(
  () => patchComboRuntimeModelSource('Trying model ${x} let g=await c(a,f); let g=await c(a,f);'),
  /combo_runtime_model_anchor_drift:2/,
);
assert.throws(() => patchComboRuntimeModelSource('let g=await c(a,f);'), /combo_runtime_model_anchor_drift:0/);

console.log('COMBO_RUNTIME_MODEL_PATCH_0_6_2=passed');
