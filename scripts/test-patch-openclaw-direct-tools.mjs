#!/usr/bin/env node
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { MARKER, PIN, patchDirectToolsSource } from './patch-openclaw-direct-tools.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const modulePath = path.join(root, 'plugins/amadeus/node_modules/openclaw/dist', PIN.module);
const original = fs.readFileSync(modulePath, 'utf8');
const digest = createHash('sha256').update(original).digest('hex');
assert.equal(digest, PIN.moduleSha256, 'pinned module sha256 must match');

const patched = patchDirectToolsSource(original);
assert.ok(patched.includes(MARKER));
assert.ok(patched.includes('AMADEUS_DIRECT_UTILITY_TOOLS.has(tool.name)'));
assert.equal(patchDirectToolsSource(patched), patched, 'patch must be idempotent');
assert.throws(() => patchDirectToolsSource('unrelated source'), /anchor count=0/u);

console.log('OPENCLAW_DIRECT_TOOLS_TEST=passed');
