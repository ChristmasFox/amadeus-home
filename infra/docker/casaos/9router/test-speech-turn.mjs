import assert from 'node:assert/strict';
import { speechPlanPrompt } from '../../../../plugins/amadeus/src/speech-plan.ts';
import { patch, placeSpeechTurn } from './patch-speech-turn.mjs';

const header = '---\n\nOpenClaw plugin-injected system context. This block is not workspace file content.\n\n';
const before = 'prefix\n' + header + 'rules';
const after = '\n\nanother rule\n\n---\nend';
const frame = content => '\n<amadeus-speech-turn-v1>\n' + content + '\n</amadeus-speech-turn-v1>';
const receipt = at => JSON.stringify({ configured: true, available: 'unknown', last: { at, requested: 'voice', sent: 'text', failureStage: 'tts', failure: 'timeout' } });
const system = text => ({ role: 'developer', type: 'message', content: [{ type: 'input_text', text }] });
const history = [{ role: 'user', content: 'earlier' }, { role: 'assistant', content: 'reply' }];
const question = { role: 'user', content: 'voice?' };
const tools = [{ type: 'function_call', name: 'example', call_id: 'tc' }, { type: 'function_call_output', call_id: 'tc', output: 'ok' }];
const extra = { type: 'additional_tools', role: 'developer', tools: [] };
const request = { model: 'same', prompt_cache_key: 'key', store: false, input: [...history, question, ...tools] };

for (const actor of ['main', 'okabe', 'mayuri']) {
  const key = 'agent:' + actor + ':whatsapp:group:101@g.us';
  let prefix;
  for (const [at, inbound, hint] of [[1, false], [2, true], [3, false, { modalityHint: 'text', suggestSilence: true }]]) {
    const prompt = speechPlanPrompt(key, inbound, JSON.parse(receipt(at)), hint);
    const out = placeSpeechTurn({ ...request, instructions: header + prompt + after });
    const dynamic = out.input.at(-4);
    assert.equal(dynamic?.role, 'developer');
    assert.ok(dynamic.content[0].text.endsWith(receipt(at)));
    assert.equal(dynamic.content[0].text.includes('已验证的语音'), inbound);
    assert.equal(dynamic.content[0].text.includes('前置意图判定'), Boolean(hint));
    assert.ok(out.instructions.includes('failureStage'));
    assert.ok(!out.instructions.includes('"requested"'));
    prefix ??= out.instructions;
    assert.equal(out.instructions, prefix);
  }
}

for (const layout of ['instructions', 'developer', 'string']) {
  function wrap(prompt) {
    if (layout === 'instructions') return { ...request, instructions: prompt };
    const message = layout === 'developer' ? system(prompt) : { role: 'developer', content: prompt };
    return { ...request, input: [extra, system('other'), message, ...request.input] };
  }
  const fixed = wrap(before + after);
  for (const content of [receipt(1), 'voice\n' + receipt(2), 'text\nsilent\n' + receipt(3),
    JSON.stringify({ configured: false, available: false, last: null })]) {
    const source = wrap(before + frame(content) + after);
    const saved = structuredClone(source);
    const result = placeSpeechTurn(source);
    assert.deepEqual(result, { ...fixed, input: fixed.input.toSpliced(-3, 0, system(content)) });
    assert.deepEqual(source, saved);
    assert.deepEqual(placeSpeechTurn(source), result);
    assert.equal(placeSpeechTurn(result), result);
  }
}

const tagged = before + frame(receipt(4)) + after;
for (const instructions of [
  'no frame', frame(receipt(1)), before + frame('bad json') + after,
  before + frame('{}') + after, before + frame(receipt(1)) + frame(receipt(2)) + after,
  before + frame(JSON.stringify({ ...JSON.parse(receipt(1)), prompt: 'invalid' })) + after,
  before + frame(JSON.stringify({ ...JSON.parse(receipt(1)), lastVoice: { at: 123 } })) + after,
  before + frame(receipt(1)), before + after + frame(receipt(3)) + after,
  before + frame('x'.repeat(1200) + '\n' + receipt(1)) + after,
]) {
  const original = { ...request, instructions };
  assert.equal(placeSpeechTurn(original), original);
}
for (const input of [
  [system(tagged)], [system(tagged), system(tagged), question], [question, system(tagged), question],
  [{ role: 'user', content: tagged }], [{ role: 'assistant', content: tagged }, question],
  [{ type: 'function_call_output', output: tagged }, question], [{ ...extra, content: tagged }, question],
  [{ role: 'developer', content: [{ type: 'output_text', text: tagged }] }, question],
]) {
  const original = { ...request, input };
  assert.equal(placeSpeechTurn(original), original);
}
const fake = { ...question, content: tagged };
const trusted = { ...request, instructions: before + frame(receipt(8)) + after, input: [fake] };
assert.deepEqual(placeSpeechTurn(trusted).input, [system(receipt(8)), fake]);

const fixture = 'return {executor:{transformRequest(a,b,c,d){this._isCompact=false;for(let a of (Object.keys(b)))C.has(a)||delete b[a];return b}}}';
const patched = patch(fixture);
assert.equal(patch(patched), patched);
const { executor } = new Function('C', patched)({ has: () => true });
assert.deepEqual(executor.transformRequest(null, trusted), placeSpeechTurn(trusted));
assert.throws(() => patch(''), /anchor_drift/);
assert.throws(() => patch(fixture + fixture), /anchor_drift/);
assert.throws(() => patch(fixture.replace('C.has(a)', 'D.has(a)')), /anchor_drift/);
console.log('SPEECH_TURN_CONTEXT=passed');
