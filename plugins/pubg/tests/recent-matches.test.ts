import assert from 'node:assert/strict';
import test from 'node:test';
import { getToolPluginMetadata } from 'openclaw/plugin-sdk/tool-plugin';
import entry from '../src/index.js';
import { IGNORED_RECENT_MATCHES, recentMatchesIgnored, statsSelector } from '../src/recent-matches.js';

test('recentMatches only stands in for a missing selector: an explicit date range is never replaced by the last N matches', () => {
  const yesterday = { type: 'relative_period', value: 'yesterday', label: '昨日' };
  assert.equal(statsSelector(yesterday, 15), yesterday, 'the 昨日战绩 loop: recentMatches=15 must not override yesterday');
  assert.deepEqual(statsSelector(undefined, 7), { type: 'last_n_matches', count: 7 });
  assert.equal(statsSelector(yesterday, undefined), yesterday);
  assert.throws(() => statsSelector(undefined, undefined), /selector or recentMatches/);
  assert.throws(() => statsSelector(undefined, 0), /selector or recentMatches/, 'an out-of-range count is not honoured');
});

test('the tool schema exposes recentMatches as a bounded integer and keeps selector optional', () => {
  const tool = getToolPluginMetadata(entry)!.tools.find((item) => item.name === 'pubg_query_stats')!;
  const properties = tool.parameters.properties as Record<string, { type?: string; minimum?: number; maximum?: number; description?: string }>;
  assert.equal(properties.recentMatches?.type, 'integer');
  assert.equal(properties.recentMatches?.minimum, 1);
  assert.equal(properties.recentMatches?.maximum, 100);
  assert.match(properties.recentMatches?.description ?? '', /NO date/);
  assert.ok(!(tool.parameters.required as string[] | undefined)?.includes('selector'));
  assert.match(tool.description, /recentMatches=N and no selector/);
  assert.match(properties.recentMatches?.description ?? '', /Mutually exclusive with selector/);
});

test('recentMatches and selector are mutually exclusive: the conflicting recentMatches is dropped and reported', () => {
  const yesterday = { type: 'relative_period', value: 'yesterday', label: '昨日' };
  assert.equal(recentMatchesIgnored(yesterday, 15), true);
  assert.equal(recentMatchesIgnored(undefined, 15), false);
  assert.equal(recentMatchesIgnored(yesterday, undefined), false);
  assert.match(IGNORED_RECENT_MATCHES, /Send either one/);
});
