import assert from 'node:assert/strict';
import { runInNewContext } from 'node:vm';
import { EventEmitter } from 'node:events';
import { patch, patchStartup } from './patch-whatsapp-reconnect.mjs';

const fixture = `const DEFAULT_RECONNECT_POLICY = { maxAttempts: 12 };
function resolveReconnectPolicy(overrides) {
 const overrideConfig = overrides ?? {};
 const merged = {
\t\t...DEFAULT_RECONNECT_POLICY,
\t\t...overrideConfig
 };
 return merged;
}
// Preserve the upstream checks for logged-out and non-retryable status.
if (normalized.isLoggedOut) return {
if (this.isNonRetryableStatus(normalized.statusCode)) return {
this.reconnectPolicy.maxAttempts > 0 && this.reconnectAttempts >= this.reconnectPolicy.maxAttempts`;
const result = patch(fixture);
assert.match(result, /maxAttempts: 0, \/\/ amadeus-whatsapp-transient-reconnect-v1/);
assert.match(result, /maxAttempts: 12/); // Outbound retry fallback stays bounded.
const resolve = runInNewContext(`${result.slice(0, result.indexOf('// Preserve'))}; resolveReconnectPolicy`);
assert.equal(resolve().maxAttempts, 0);
assert.equal(resolve({ maxAttempts: 7 }).maxAttempts, 7);
assert.equal(patch(result), result);
assert.throws(() => patch(fixture.replace('if (normalized.isLoggedOut)', 'if (other)')), /unsupported/);
assert.throws(() => patch(fixture.replace('...overrideConfig', '...other')), /unsupported/);
console.log('WhatsApp reconnect patch tests passed');

const controller = `class Controller {
  async connect(sock) {
    try {
      await this.waitForSetupStep(waitForWaConnection(sock, { timeoutMs: this.socketTiming.connectTimeoutMs }));
      attach(sock);
    } catch (err) {
\t\t\tthrow err;
\t\t}
\t}
\tasync waitForClose() {}
}`;
const patched = patchStartup(controller);
assert.equal(patchStartup(patched), patched);
assert.throws(() => patchStartup(controller.replace('waitForWaConnection', 'other')));
const delivered = [];
const Controller = runInNewContext(patched + '\nController', {
  waitForWaConnection(sock) {
    sock.ev.emit('messages.upsert', { type: 'append', messages: ['early'] });
    sock.ev.emit('messages.upsert', { type: 'notify', messages: ['opening'] });
    if (sock.fail) throw Error('connect failed');
  },
  attach(sock) {
    const receive = batch => delivered.push(...batch.messages);
    sock.ev.on('messages.upsert', receive);
    for (const batch of sock.amadeusTakeStartupMessages()) receive(batch);
  },
});
const instance = Object.assign(new Controller(), { socketTiming: {}, waitForSetupStep: async () => {} });
const failed = { ev: new EventEmitter(), fail: true };
await assert.rejects(instance.connect(failed), /connect failed/);
assert.equal(failed.ev.listenerCount('messages.upsert'), 0);
const sock = { ev: new EventEmitter() };
await instance.connect(sock);
assert.equal(sock.ev.listenerCount('messages.upsert'), 1);
assert.equal(sock.amadeusTakeStartupMessages, undefined);
sock.ev.emit('messages.upsert', { type: 'notify', messages: ['live'] });
assert.deepEqual(delivered, ['early', 'opening', 'live']);
console.log('WhatsApp startup handoff tests passed');
