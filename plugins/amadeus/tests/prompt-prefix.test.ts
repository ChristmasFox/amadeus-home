import assert from 'node:assert/strict';
import test from 'node:test';
import { prefixStats } from '../src/prompt-prefix.js';

test('compare only the common prefix in one session and never emit contents', () => {
  const first = { systemPrompt: 'private', tools: [{name:'a'}, {name:'b'}], historyMessages: ['private', 'two'] };
  const next = { ...first, tools: [...first.tools, {name:'c'}], historyMessages: [...first.historyMessages, 'three'] };
  assert.equal(prefixStats('one', first).cold, true);
  assert.equal(prefixStats('two', next).cold, true);
  assert.deepEqual(prefixStats('one', next), {
    cold: false, systemSame: true, systemChars: 7, tools: 3, commonTools: 2, history: 3, commonHistory: 2,
  });
  const changed = prefixStats('one', { ...next, systemPrompt:'other', historyMessages: ['new', 'two', 'three'] });
  assert.equal(changed.commonHistory, 0);
  assert.equal(changed.systemSame, false);
});
