import assert from 'node:assert/strict';
import test from 'node:test';
import { prefixStats } from '../src/prompt-prefix.js';

test('compare only the common prefix in one session and never emit contents', () => {
  const first = { systemPrompt: 'private', tools: [{name:'hidden'}], amadeusVisibleNames: ['a', 'b'], historyMessages: ['private', 'two'] };
  const next = { ...first, amadeusVisibleNames: [...first.amadeusVisibleNames, 'c'], historyMessages: [...first.historyMessages, 'three'] };
  assert.equal(prefixStats('one', first).cold, true);
  assert.equal(prefixStats('two', next).cold, true);
  assert.deepEqual(prefixStats('one', next), {
    cold: false, firstChanged: 'visibleNames', systemSame: true, systemChars: 7, catalogInput: 1, commonCatalogInput: 1, visibleTools: 3, commonToolNames: 2, history: 3, commonHistory: 2,
  });
  const changed = prefixStats('one', { ...next, systemPrompt:'other', historyMessages: ['new', 'two', 'three'] });
  assert.equal(changed.commonHistory, 0);
  assert.equal(changed.systemSame, false);
  assert.equal(changed.firstChanged, 'system');
  assert.equal(prefixStats('one', { ...next, systemPrompt: 'other' }).firstChanged, 'history');
});

test('compare tool definitions even when visible names stay the same', () => {
  const tool = { name: 'private-tool', description: 'private-description', parameters: { type: 'string' } };
  const base = { tools: [tool], amadeusVisibleNames: [tool.name], historyMessages: [] };
  for (const changed of [{ ...tool, description: 'private-update' }, { ...tool, parameters: { type: 'number' } }]) {
    prefixStats('schema', base);
    const stats = prefixStats('schema', { ...base, tools: [changed] });
    assert.equal(stats.commonCatalogInput, 0);
    assert.equal(stats.commonToolNames, 1);
    assert.equal(stats.firstChanged, 'catalogInput');
    assert.doesNotMatch(JSON.stringify(stats), /private-|parameters|number|string/);
  }
});

test('distinguish a shorter visible list from an unchanged prefix and preserve tool order', () => {
  const a = { name: 'private-a' }, b = { name: 'private-b' };
  const base = { tools: [a, b], amadeusVisibleNames: [a.name, b.name], historyMessages: [] };
  const restricted = { ...base, amadeusVisibleNames: [a.name] };
  prefixStats('order', base);
  const narrowed = prefixStats('order', restricted);
  assert.equal(narrowed.commonCatalogInput, 2);
  assert.equal(narrowed.commonToolNames, 1);
  assert.equal(narrowed.firstChanged, 'visibleNames');
  assert.equal(prefixStats('order', restricted).firstChanged, undefined);
  const reordered = prefixStats('order', { ...base, tools: [b, a], amadeusVisibleNames: [b.name, a.name] });
  assert.equal(reordered.commonCatalogInput, 0);
  assert.equal(reordered.commonToolNames, 0);
  assert.equal(reordered.firstChanged, 'catalogInput');
});
