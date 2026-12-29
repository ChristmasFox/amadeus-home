import assert from 'node:assert/strict';
import { inspect, compare } from './check-lab-semantics.mjs';

for (const code of [
  'if (ctx.message.text.includes("段位")) run()',
  'const s = input.trim().toLowerCase(); if (/rank|tier/i.test(s)) run()',
  'if (["第二队", "亚军"].includes(query)) run()',
  'if (words.some(word => text.includes(word))) run()',
  'switch (userMessage) { case "查战绩": run() }',
  'if (modelFailed && body === "重试") retry()',
  'if (terms.has(event["text"])) run()',
  'const tool = routes[userInput]',
  'if (prompt.startsWith("show")) run()',
]) assert.ok(inspect('fixture.ts', code).length, code);
assert.deepEqual(inspect('fixture.ts', `
  if (result.status === 'ok' && allowed.has(team.id)) run();
  if (!modelResult) return;
  // query.includes("example")
  const example = 'text.match(pattern)';
`), []);
const sample = inspect('fixture.ts', 'text.includes("x")');
const baseline = [['fixture.ts', sample[0].expression]];
assert.equal(compare(sample, baseline).length, 0);
assert.equal(compare([...sample, ...sample], baseline).length, 1);
assert.equal(compare([], baseline).length, 1);
assert.equal(compare(inspect('fixture.ts', 'text.includes("y")'), baseline).length, 2);
