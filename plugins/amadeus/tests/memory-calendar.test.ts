import assert from 'node:assert/strict';
import test from 'node:test';
import { shanghaiDay, shanghaiMinute } from '../src/memory-calendar.js';

test('Shanghai day and minute roll over together at local midnight', () => {
  const midnight = Date.parse('2026-01-01T00:00:00+08:00');
  assert.equal(shanghaiDay(midnight - 1), '2025-12-31');
  assert.equal(shanghaiMinute(midnight - 1), 1439);
  assert.equal(shanghaiDay(midnight), '2026-01-01');
  assert.equal(shanghaiMinute(midnight), 0);
});
