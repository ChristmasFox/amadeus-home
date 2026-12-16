import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import vm from 'node:vm';
import { main, patch, MARKER } from './patch-openclaw-whatsapp-status.mjs';

const anchor = 'function createWebSendApi(params) {';
const sample = `
${anchor}
\tconst resolveOutboundJid = (recipient) => recipient;
\tconst resolveMentions = async (jid, text) => params.resolveOutboundMentions ? await params.resolveOutboundMentions({
\t\tjid,
\t\ttext
\t}) : { text, mentionedJids: [] };
\treturn { ok: true };
}
`;
const patched = patch(sample);
assert.ok(patched.includes(MARKER));
assert.equal(patch(patched), patched, 'patch is idempotent');
assert.throws(() => patch('function other() {}'), /anchor mismatch/);

// Persisted v1 modules must upgrade in place. Unknown edits must not be overwritten.
const legacy = sample.replace(anchor, `function createWebSendApi(params) {
\t// amadeus-whatsapp-status-v1
\tif (params?.defaultAccountId && params?.sock?.sendMessage) {
\t\t(globalThis.__amadeusWhatsAppStatusSendersV1 ??= new Map()).set(params.defaultAccountId, {
\t\t\tselfJid: () => {
\t\t\t\tconst raw = String(params.sock?.user?.id ?? '').split(/[:@]/u)[0].replace(/\\D/gu, '');
\t\t\t\treturn raw ? \`\${raw}@s.whatsapp.net\` : undefined;
\t\t\t},
\t\t\tsendStatus: async (content, statusJidList) => params.sock.sendMessage('status@broadcast', content, { statusJidList }),
\t\t\tsendGroupImage: async (groupId, image, caption, mentions = []) => params.sock.sendMessage(groupId, {
\t\t\t\timage,
\t\t\t\tmimetype: 'image/png',
\t\t\t\t...(caption ? { caption } : {}),
\t\t\t\t...(Array.isArray(mentions) && mentions.length ? { mentions } : {}),
\t\t\t}),
\t\t});
\t}`);
assert.equal(patch(legacy), patched);
assert.throws(() => patch(legacy.replace('image/png', 'image/jpeg')), /unrecognized/);
assert.throws(() => patch(patched.replace('await resolveMentions', 'await missing')), /unrecognized/);
assert.throws(() => patch(sample.replace('const resolveMentions', 'const missing')), /anchor mismatch/);
assert.throws(() => patch(sample + sample), /anchor mismatch/);

const root = await mkdtemp(join(tmpdir(), 'whatsapp-send-api-'));
try {
  const path = join(root, 'send-api-fixture.js');
  await writeFile(path, legacy);
  await assert.rejects(main(root, true), /needs an upgrade/);
  assert.equal(await readFile(path, 'utf8'), legacy, 'verification is read-only');
  await main(root);
  await main(root, true);
  assert.equal(await readFile(path, 'utf8'), patched);
} finally {
  await rm(root, { recursive: true, force: true });
}

const sent = [];
const lookups = [];
const sandbox = { globalThis: {} };
const create = vm.runInNewContext(`${patched}\ncreateWebSendApi`, sandbox);
const sock = {
  user: { id: '15550100001:1@s.whatsapp.net' },
  sendMessage: async (...args) => { sent.push(args); return { key: { id: 'MSG1' } }; },
};
const groupId = 'lab@g.us';
const image = Buffer.from('png');
const phoneCaption = 'hello @+15550100002';
const nameCaption = 'hello @小明';
const lidCaption = 'hello @100000000000002';
const lid = '100000000000002@lid';
let resolution = { text: lidCaption, mentionedJids: [lid] };
create({
  defaultAccountId: 'secondary',
  sock,
  resolveOutboundMentions: async ({ jid, text }) => {
    lookups.push({ jid, text });
    return resolution;
  },
});
const registry = sandbox.globalThis.__amadeusWhatsAppStatusSendersV1;
const sender = registry.get('secondary');
assert.equal(sender.selfJid(), '15550100001@s.whatsapp.net');
assert.equal(await sender.resolveGroupMentions(groupId, phoneCaption), resolution);
assert.equal(sent.length, 0);
lookups.length = 0;
const statusRes = await sender.sendStatus({ image, caption: 'hi' }, ['15550100002@s.whatsapp.net']);
assert.equal(statusRes.key.id, 'MSG1');
assert.equal(sent[0][0], 'status@broadcast');
assert.deepEqual([...sent[0][2].statusJidList], ['15550100002@s.whatsapp.net']);
assert.equal(lookups.length, 0);

const result = await sender.sendGroupImage(groupId, image, phoneCaption, nameCaption);
assert.deepEqual(lookups, [{ jid: groupId, text: phoneCaption }]);
assert.equal(result.key.id, 'MSG1');
assert.equal(sent[1][0], groupId);
assert.equal(sent[1][1].image, image);
assert.equal(sent[1][1].mimetype, 'image/png');
assert.equal(sent[1][1].caption, lidCaption);
assert.deepEqual([...sent[1][1].mentions], [lid]);

// No participant match, or only a phone JID. Never publish the intermediate phone token.
for (const mentionedJids of [[], ['15550100002@s.whatsapp.net']]) {
  resolution = { text: phoneCaption, mentionedJids };
  await sender.sendGroupImage(groupId, image, phoneCaption, nameCaption);
  assert.equal(sent.at(-1)[1].caption, nameCaption);
  assert.ok(!('mentions' in sent.at(-1)[1]));
}

create({ defaultAccountId: 'okabe', sock });
const other = registry.get('okabe');
await other.sendGroupImage(groupId, image, '普通配文');
assert.equal(sent.at(-1)[1].caption, '普通配文');
assert.ok(!('mentions' in sent.at(-1)[1]));
await other.sendGroupImage(groupId, image);
assert.ok(!('caption' in sent.at(-1)[1]));
assert.ok(!('mentions' in sent.at(-1)[1]));
await other.sendGroupImage(groupId, image, phoneCaption);
assert.equal(sent.at(-1)[1].caption, 'hello 群友');
assert.ok(!('mentions' in sent.at(-1)[1]));
assert.equal(sent.length, 7);
console.log('WHATSAPP_STATUS_PATCH_TEST=passed');
