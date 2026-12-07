import assert from 'node:assert/strict';
import vm from 'node:vm';
import { patch, MARKER } from './patch-openclaw-whatsapp-status.mjs';

const sample = `
function createWebSendApi(params) {
  return { ok: true };
}
`;
const patched = patch(sample);
assert.ok(patched.includes(MARKER));
assert.equal(patch(patched), patched, 'patch is idempotent');
assert.throws(() => patch('function other() {}'), /anchor mismatch/);

const sent = [];
const sandbox = { globalThis: {} };
vm.runInNewContext(`${patched}\ncreateWebSendApi({ defaultAccountId: 'secondary', sock: { user: { id: '8618100000000:1@s.whatsapp.net' }, sendMessage: async (...args) => { sent.push(args); return { key: { id: 'MSG1' } }; } } });`, Object.assign(sandbox, { sent }));
const sender = sandbox.globalThis.__amadeusWhatsAppStatusSendersV1.get('secondary');
assert.ok(sender);
assert.equal(sender.selfJid(), '8618100000000@s.whatsapp.net');
const statusRes = await sender.sendStatus({ image: Buffer.from('x'), caption: 'hi' }, ['8613800138000@s.whatsapp.net']);
assert.equal(statusRes.key.id, 'MSG1');
assert.equal(sent[0][0], 'status@broadcast');
assert.equal(JSON.stringify(sent[0][2]), JSON.stringify({ statusJidList: ['8613800138000@s.whatsapp.net'] }));
await sender.sendGroupImage('lab@g.us', Buffer.from('y'), 'hello @+8613800138000', ['8613800138000@s.whatsapp.net']);
assert.equal(sent[1][0], 'lab@g.us');
assert.equal(JSON.stringify(sent[1][1].mentions), JSON.stringify(['8613800138000@s.whatsapp.net']));
console.log('WHATSAPP_STATUS_PATCH_TEST=passed');
