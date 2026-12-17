import assert from 'node:assert/strict';
import { patch } from './patch-openai-stream.mjs';

const source = 'let aQ=!0===a.stream||false,aR=o.xq[ax]?.forceStream===!0,aS=!!aR||!1!==a.stream;if(!aS){return "json"}return aR&&!aQ?"aggregate":"sse"';
const fixed = patch(source);
assert.equal(patch(fixed), fixed);
assert.throws(() => patch(source + source), /drift/);
assert.throws(() => patch(''), /drift/);
const dispatch = new Function('ax', 'a', 'o', fixed);
const providers = { xq: { openai: { forceStream: true }, codex: { forceStream: true } } };
for (const stream of [undefined, false, true]) {
  assert.equal(dispatch('openai', { stream }, providers), stream ? 'sse' : 'json');
  assert.equal(dispatch('codex', { stream }, providers), stream ? 'sse' : 'aggregate');
}
assert.equal(dispatch('other', { stream: false }, providers), 'json');
console.log('OPENAI_STREAM_DISPATCH=passed');
