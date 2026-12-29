import { readFileSync } from 'node:fs';
import { contracts } from './lab-text-contracts.mjs';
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
const file = 'plugins/amadeus/src/steam/domain.ts';
const source = 'const VANITY = /^[A-Za-z0-9_-]{2,32}$/u; function parseSteamReference(text) { return VANITY.test(text); }';
const rules = [{ audit: '74', file, scope: 'parseSteamReference', purpose: 'Steam vanity identifier syntax',
  checks: [['VANITY.test(text)', '/^[A-Za-z0-9_-]{2,32}$/u']] }];
const sample = inspect(file, source);
assert.deepEqual(compare(sample, rules), []);
assert.equal(compare([...sample, ...sample], rules).length, 1);
assert.equal(compare([], rules).length, 1);
assert.throws(() => compare(sample, [{ ...rules[0], purpose: '' }]));
for (const altered of [
  source.replace('parseSteamReference', 'chooseTool'),
  source.replace('[A-Za-z0-9_-]{2,32}', '查一下|帮我查'),
  source.replace('VANITY.test(text)', 'text.includes("查")'),
]) assert.equal(compare(inspect(file, altered), rules).length, 2);
assert.equal(compare(inspect('other.ts', source), rules).length, 2);

// Ensure every historic finding has a disposition and every live constraint
// links back to the reviewed source, including checks sharing a line.
const audit = readFileSync(new URL('../docs/LAB_TEXT_AUDIT.md', import.meta.url), 'utf8');
const reviewed = new Set();
const entries = new Map();
for (const line of audit.split('\n')) {
  if (!/^\| \d/.test(line)) continue;
  const [, ids, path, kind, reason] = line.split('|').map(s => s.trim());
  assert.ok(reason);
  entries.set(ids, path.replaceAll('`', ''));
  let count = 0;
  for (const span of ids.split(',')) {
    const [start, end = start] = span.split('-').map(Number);
    for (let id = start; id <= end; id++) {
      assert.ok(!reviewed.has(id), 'duplicate review ' + id);
      reviewed.add(id);
      count++;
    }
  }
  if (kind !== '整改') assert.equal(contracts.filter(c => c.audit === ids)
    .reduce((sum, c) => sum + c.checks.length, 0), count, ids);
}
for (let id = 1; id <= 99; id++) assert.ok(reviewed.has(id), 'missing review ' + id);
for (const c of contracts) assert.equal(entries.get(c.audit), c.file.split('/src/')[1]);
