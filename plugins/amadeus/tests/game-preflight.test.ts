import assert from 'node:assert/strict';
import { test } from 'node:test';
import { installedTarget, planTimeout } from '../src/capabilities/ibm5100/game-preflight.js';

const library = [{ appId: 9, name: 'Orbit' }];
test('the supplied Steam key must identify one installed game', () => {
  assert.equal(installedTarget('9', library), library[0]);
  assert.equal(installedTarget('Orbit', library), library[0]);
  assert.equal(installedTarget('10', library), 'not_installed');
  assert.equal(installedTarget('Orbit', [...library, ...library]), 'ambiguous');
});

test('owner and members share startup budgets, with extra time only for an explicit update', () => {
  assert.equal(planTimeout(['wake', 'boost_start', 'launch'], 0), 480_000);
  assert.equal(planTimeout(['wake', 'update', 'launch'], 0), 600_000);
  assert.equal(planTimeout(['launch'], 0), 360_000);
  assert.equal(planTimeout(['boost_pause', 'boost_exit'], 210_000), 210_000);
});
