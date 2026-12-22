#!/usr/bin/env node
import assert from 'node:assert/strict';
import { DIAGNOSTIC_MARKER, isImageSafetyFailure, MARKER, patchImageComboSource } from './patch-image-combo-safety.mjs';

assert.equal(isImageSafetyFailure(400, 'content policy violation'), true);
assert.equal(isImageSafetyFailure(403, 'safety refusal'), true);
assert.equal(isImageSafetyFailure(502, 'amadeus_image_safety_refusal'), true);
assert.equal(isImageSafetyFailure(502, 'upstream unavailable'), false);
assert.equal(isImageSafetyFailure(400, 'invalid prompt'), false);

// Same anchors, argument names and statement order as the 0.6.2 Combo function (reduced to what the patch touches).
const source = [
  'async function H({body:a,models:b,handleSingleModel:c,log:i,comboName:j,comboStrategy:k,comboStickyLimit:l=1,autoSwitch:m=!0,sessionId:n=null,smartPolicy:o="smart",sessionSticky:p=!0,confidenceThreshold:q=.8,resolveSmartChoice:r=null}){',
  'let s=b,t=null;let v=null,z=null,A=null,B=null;for(let b=0;b<s.length;b++){let f=s[b];i.info("COMBO",`Trying model ${b+1}/${s.length}: ${f}`);try{let g=await c(a,f);if(g.ok){let a=null;try{a=await x(g,i)}catch(a){return new Response("empty")}if(!a){if(b!==s.length-1&&(g.headers?.get?.("content-type")||"").includes("application/json"))try{let a=await g.clone().json();if(function(a){return !1}(a)){',
  'i.warn("COMBO",`Model ${f} returned HTTP 200 with zero usable content, falling back to next model`),"smart"===k&&n&&f===t&&(0,w.F5)(j,n),v="Zero usable content",A=200;continue}}catch{}return i.info("COMBO",`Model ${f} succeeded`),g}if("content"===a.outcome)return i.info("COMBO",`Model ${f} succeeded${a.timedOut?" (peek deadline; committed)":""}`),a.response}',
  '"smart"===k&&n&&f===t&&(0,w.F5)(j,n);let l=g.statusText||"",m=null;try{let a=await g.clone().json();l=a?.error?.message||a?.error||a?.message||l,m=a?.retryAfter||null}catch{}if(m&&(!z||new Date(m)<new Date(z))&&(z=m),"string"!=typeof l)try{l=JSON.stringify(l)}catch{l=String(l)}',
  'let{provider:o}=(0,h.Xh)(f),p="claude"===o?(0,e.h_)(g.status,l,g.headers):null,{shouldFallback:q,cooldownMs:r,requestScoped:y}=p?{shouldFallback:!p.requestScoped,cooldownMs:p.cooldownMs||0,requestScoped:!0===p.requestScoped}:(0,d.hk)(g.status,l,0,o);if(!q&&!y)return i.warn("COMBO",`Model ${f} failed (no fallback)`,{status:g.status}),g;if(y){i.warn("COMBO",`Model ${f} rejected the request (${g.status}), trying next`,{status:g.status}),v=l||String(g.status),A||(A=g.status),B||(B=g);continue}',
  'r&&r>0&&r<=5e3&&await new Promise(a=>setTimeout(a,r)),v=l||String(g.status),A||(A=g.status),i.warn("COMBO",`Model ${f} failed, trying next`,{status:g.status})',
  '}catch(a){"smart"===k&&n&&f===t&&(0,w.F5)(j,n),v=a.message||String(a),A||(A=500),i.warn("COMBO",`Model ${f} threw error, trying next`,{error:v})}}if(B)return B;let D=v&&v.toLowerCase().includes("no credentials")?503:A||503,F=v||"All combo models unavailable";return new Response(JSON.stringify({error:{message:F}}),{status:D})}',
].join('');

const patched = patchImageComboSource(source);
assert.match(patched, new RegExp(MARKER));
assert.match(patched, new RegExp(DIAGNOSTIC_MARKER));
assert.match(patched, /safety refusal; no fallback/);
assert.match(patched, /x-amadeus-image-model/);
assert.match(patched, /account_unavailable/);
assert.match(patched, /amadeus_cloud_image_attempt/);
assert.match(patched, /cooldownDecision/);
assert.match(patched, /upstream_failed/);
assert.match(patched, /x-amadeus-image-error-code/);
assert.match(patched, /upstreamErrorType/);
assert.match(patched, /upstreamErrorReason/);
assert.doesNotMatch(patched, /not\s\+entitled|plus\/pro/iu);
assert.ok(patched.indexOf('if(amadeusSafetyRefusal)') < patched.indexOf('let{provider:o}=(0,h.Xh)(f)'));
assert.match(patched, /if\(amadeusSafetyRefusal\).*?return g;/u);
assert.doesNotMatch(patched, /i\.warn\("COMBO"[^\n]*(?:message|body):l/u);
assert.match(patched, /a=amadeusImageCombo\?null:await x\(g,i\)/u);
assert.equal(patchImageComboSource(patched), patched);

const comboFactory = new Function('d', 'e', 'h', 'x', `${patched};return H;`);
const makeCombo = (responseFor, fallbackDecision) => {
  let requests = 0;
  let fallbackChecks = 0;
  const logs = [];
  const combo = comboFactory(
    { hk(status, message) { fallbackChecks++; return fallbackDecision(status, message); } },
    { h_: () => null },
    { Xh: model => ({ provider: String(model).split('/')[0] }) },
    async () => null,
  );
  return {
    combo,
    logs,
    get requests() { return requests; },
    get fallbackChecks() { return fallbackChecks; },
    handle: async (_body, model) => { requests++; return responseFor(model); },
  };
};

const models = Object.freeze(['openai/gpt-image-2.6-sunburst', 'openai/gpt-image-2.6-flare',
  'cx/gpt-image-2.6-sunburst', 'cx/gpt-image-2.6-flare']);
for (const [body, order] of [
  [{ output_format: 'gif' }, [1, 3, 0, 2]],
  [{ output_format: 'gif', images: ['fixture'] }, [1, 3, 0, 2]],
  [{ amadeusPurpose: 'sticker' }, [1, 3]],
  [{ output_format: 'png' }, [0, 1, 2, 3]],
]) {
  const attempts = [];
  const route = makeCombo(model => {
    attempts.push(model);
    return new Response('{}', { status: attempts.length === order.length ? 200 : 503 });
  }, () => ({ shouldFallback: true, cooldownMs: 0 }));
  await route.combo({ body, models, handleSingleModel: route.handle, log: { info() {}, warn() {} },
    comboName: 'amadeus-image', autoSwitch: false });
  assert.deepEqual(attempts, order.map(i => models[i]));
}

const safety = makeCombo(
  () => new Response(JSON.stringify({ error: { message: 'content policy violation' } }), { status: 400 }),
  () => ({ shouldFallback: true, cooldownMs: 1 }),
);
const refused = await safety.combo({ body: { prompt: 'fixture' }, models: ['p/one', 'p/two'], handleSingleModel: safety.handle,
  log: { info() {}, warn(...args) { safety.logs.push(args); } }, comboName: 'amadeus-image', autoSwitch: false });
assert.equal(refused.status, 400);
assert.equal(safety.requests, 1, 'safety refusal must not invoke the next model');
assert.equal(safety.fallbackChecks, 0, 'safety refusal must return before upstream fallback policy');

const ordinaryFailure = makeCombo(
  model => model === 'p/one'
    ? new Response(JSON.stringify({ error: { message: 'invalid prompt' } }), { status: 400 })
    : new Response(JSON.stringify({ data: [{ b64_json: 'fixture' }] }), { status: 200 }),
  () => ({ shouldFallback: true, cooldownMs: 0 }),
);
const success = await ordinaryFailure.combo({ body: { prompt: 'fixture' }, models: ['p/one', 'p/two'], handleSingleModel: ordinaryFailure.handle,
  log: { info() {}, warn(...args) { ordinaryFailure.logs.push(args); } }, comboName: 'amadeus-image', autoSwitch: false });
assert.equal(success.status, 200);
assert.equal(ordinaryFailure.requests, 2, 'non-safety fallback should keep working');
assert.equal(success.headers.get('x-amadeus-image-model'), 'p/two');

// A safety refusal also stops the chain when upstream policy would call it request-scoped (the 0.6.2 path).
const scoped = makeCombo(() => new Response(JSON.stringify({ error: { message: 'moderation blocked' } }), { status: 400 }), () => ({ shouldFallback: false, requestScoped: true }));
const scopedOut = await scoped.combo({ body: { prompt: 'fixture' }, models: ['p/one', 'p/two'], handleSingleModel: scoped.handle,
  log: { info() {}, warn(...args) { scoped.logs.push(args); } }, comboName: 'amadeus-image', autoSwitch: false });
assert.equal(scopedOut.status, 400);
assert.equal(scoped.requests, 1);
// The empty-stream peek is skipped for the image combo, so an image response is never read as an empty chat stream.
const peeked = [];
const imageCombo = comboFactory({ hk: () => ({ shouldFallback: true, cooldownMs: 0 }) }, { h_: () => null }, { Xh: () => ({ provider: 'p' }) }, async () => { peeked.push(1); return { outcome: 'empty', response: new Response('') }; });
const imageOut = await imageCombo({ body: { prompt: 'fixture' }, models: ['p/one', 'p/two'], handleSingleModel: async () => new Response('event: done\ndata: {}\n\n', { headers: { 'content-type': 'text/event-stream' } }),
  log: { info() {}, warn() {} }, comboName: 'amadeus-image', autoSwitch: false });
assert.equal(imageOut.status, 200);
assert.deepEqual(peeked, []);
console.log('IMAGE_COMBO_SAFETY_PATCH_0_6_2=passed');
