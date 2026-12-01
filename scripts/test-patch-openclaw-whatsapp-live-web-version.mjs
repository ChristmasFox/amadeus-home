#!/usr/bin/env node
import assert from 'node:assert/strict';
import { MARKER, patchSessionRuntimeSource } from './patch-openclaw-whatsapp-live-web-version.mjs';

const fixture = [
  'import { t as __exportAll } from "./rolldown-runtime.js";',
  'import { BufferJSON, DEFAULT_CONNECTION_CONFIG, fetchLatestBaileysVersion, makeCacheableSignalKeyStore, makeWASocket, useMultiFileAuthState } from "baileys";',
  '//#region extensions/whatsapp/src/session.runtime.ts',
  'var session_runtime_exports = __exportAll({',
  '\tfetchLatestBaileysVersion: () => fetchLatestBaileysVersion,',
  '});',
  'export { makeWASocket as a, fetchLatestBaileysVersion as r };',
].join('\n');

const patched = patchSessionRuntimeSource(fixture);
assert.ok(patched.includes(MARKER));
assert.ok(patched.includes('DEFAULT_CONNECTION_CONFIG, fetchLatestWaWebVersion, makeCacheableSignalKeyStore'));
assert.ok(patched.includes('fetchLatestBaileysVersion: () => fetchLatestWaWebVersion'));
assert.ok(patched.includes('fetchLatestWaWebVersion as r'));
assert.equal(patchSessionRuntimeSource(patched), patched, 'patch is idempotent');
assert.throws(() => patchSessionRuntimeSource('unexpected source'), /anchor count=0/u);

console.log('OPENCLAW_WHATSAPP_LIVE_WEB_VERSION_PATCH_TEST=passed');
