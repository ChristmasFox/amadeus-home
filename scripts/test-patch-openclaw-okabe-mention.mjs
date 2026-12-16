import assert from 'node:assert/strict';
import vm from 'node:vm';
import { HELPER, MARKER, SAUL_HELPER, patch } from './patch-openclaw-okabe-mention.mjs';
const scope = {};
vm.runInNewContext(`${HELPER}\nglobalThis.allow = amadeusOkabeNativeMentionAllowed`, scope);
const overlap = (a, b) => a?.id != null && a.id === b?.id;
assert.equal(scope.allow('secondary', {id:'bot'}, [], overlap), true);
assert.equal(scope.allow('okabe', {id:'bot'}, [], overlap), false);
assert.equal(scope.allow('okabe', {id:'bot'}, [], overlap, true), true);
assert.equal(scope.allow('okabe', {id:'bot'}, [{id:'other'}], overlap), false);
assert.equal(scope.allow('okabe', {id:'bot'}, [{id:'bot'}], overlap), true);
assert.equal(scope.allow('okabe', {}, [{id:'bot'}], overlap), false);
const fixture = 'async function applyGroupGating(params) {\n\tconst shouldBypassMention = owner && hasControlCommand(commandBody, params.cfg);\n\treturn { shouldProcess: true };\n}';
const result = patch(fixture);
assert.ok(result.includes(MARKER));
assert.equal(patch(result), result);
assert.throws(() => patch(fixture.replace('shouldBypassMention', 'unknown')), /anchor mismatch/u);
console.log('OKABE_NATIVE_MENTION_TEST=passed');

const peer = { lid: 'saul@lid', e164: '+15550100004' };
const locals = { secondary: { lid: 'kurisu@lid' }, mayuri: { lid: 'mayuri@lid' }, okabe: { lid: 'okabe@lid' } };
const visitor = { lid: 'human@lid' };
const accounts = Object.fromEntries(Object.keys(locals).map(id => [id, { enabled: true }]));
const gate = vm.runInNewContext(SAUL_HELPER + '\namadeusSaulAdmission', {
  __amadeusDeliveryBoundaryV2_20260930: { saulForGroup: id => id === 'main' ? peer : undefined },
  identitiesOverlap: (a, b) => ['lid','e164'].some(k => a[k] && a[k] === b[k]),
  getMentionIdentities: msg => msg.mentions,
  resolveWhatsAppAccount: ({ accountId }) => ({ authDir: accountId }),
  readWebSelfId: id => locals[id],
});
const admit = (id, sender, account = 'secondary', mentions = [], timestamp = 100, group = 'main') =>
  gate({ cfg: { channels: { whatsapp: { accounts } } }, msg: { event: { id, timestamp }, platform: {}, mentions } },
    group, sender, locals[account], account);
assert.equal(admit('a', peer, 'secondary', [], 100, 'other'), undefined);
assert.equal(admit('human', visitor), undefined);
assert.equal(admit('audio', peer, 'mayuri'), false);
const first = admit('audio', peer);
const simultaneous = admit('audio', { e164: peer.e164 }, 'okabe', [locals.okabe]);
assert.equal(first(), true);
assert.equal(simultaneous(), false);
assert.equal(admit('text', peer), false);
for (const [id, local] of Object.entries(locals)) {
  assert.equal(admit(id, local), undefined);
  assert.equal(admit('followup', peer, id, [local]), false);
}
assert.equal(admit('human', visitor, 'mayuri'), undefined);
assert.equal(admit('old', visitor, 'secondary', [], 99), undefined);
assert.equal(admit('unknown', {}), undefined);
assert.equal(admit('blocked', peer), false);
assert.equal(admit('new', visitor), undefined);
assert.equal(admit('audio', peer), false);
assert.equal(admit('again', peer, 'mayuri', [locals.mayuri])(), true);
assert.equal(admit('last', peer), false);
assert.ok(result.indexOf('claimSaulReply === false') < result.indexOf('const shouldBypassMention'));
assert.ok(result.indexOf('!claimSaulReply()') < result.indexOf('return { shouldProcess: true }'));
console.log('SAUL_SINGLE_REPLY_TEST=passed');
