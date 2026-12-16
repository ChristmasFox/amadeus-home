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
const fixture = `
async function upsert(options, msg, skipStaleAppend = false) {
  finishPreparation(await normalizeInboundMessage(msg), true);
}
async function applyGroupGating(params) {
  const { admission, sender, self, conversationId } = params;
  const owner = false;
	const shouldBypassMention = owner && hasControlCommand(commandBody, params.cfg);
	return { shouldProcess: true };
}
`;
const result = patch(fixture);
assert.ok(result.includes(MARKER));
assert.equal(patch(result), result);
const v1 = result.replace('amadeus-group-voice-pair-v2', 'amadeus-group-voice-pair-v1').replace('(group, "voice-pair")', '(group)');
assert.equal(patch(v1), result);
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

let now = 10000;
const timers = new Set();
const pairs = vm.runInNewContext(result + '\n({ upsert, applyGroupGating })', {
  __amadeusDeliveryBoundaryV2_20260930: {
    saulForGroup: (id, purpose) => id === 'main' || (id === 'test' && purpose === 'voice-pair') ? peer : undefined,
  },
  identitiesOverlap: (a, b) => a.jid === b.lid || a.lid === b.lid || Boolean(a.e164 && a.e164 === b.e164),
  resolveWhatsAppAccount: ({ accountId }) => ({ authDir: accountId }),
  readWebSelfId: id => locals[id],
  getMentionIdentities: msg => msg.mentions,
  skipGroupMessageAndStoreHistory: () => ({ shouldProcess: false }),
  normalizeInboundMessage: msg => msg.inbound,
  finishPreparation() {},
  unwrapMessage: raw => raw.ephemeralMessage?.message ?? raw,
  extractContextInfo: content => (content.audioMessage ?? content.extendedTextMessage)?.contextInfo,
  Date: { now: () => now },
  setTimeout: resolve => { timers.add(resolve); return resolve; },
  clearTimeout: resolve => timers.delete(resolve),
});
const cfg = { channels: { whatsapp: { accounts } } };
const receive = async (id, sender, { accountId = 'secondary', group = 'main', text, quote, timestamp = now, stale } = {}) => {
  const contextInfo = { stanzaId: quote };
  const message = text ? { extendedTextMessage: { text, contextInfo } } : { audioMessage: { contextInfo } };
  await pairs.upsert({ accountId, cfg }, {
    key: {}, message: { ephemeralMessage: { message } },
    inbound: { id, group: group !== 'dm', remoteJid: group, participantJid: sender.lid, messageTimestampMs: timestamp },
  }, stale);
  return () => pairs.applyGroupGating({
    admission: { accountId }, conversationId: group, cfg, sender, self: locals[accountId],
    msg: { event: { id, timestamp }, platform: {}, mentions: [locals[accountId]] },
  }).then(g => g.shouldProcess);
};
const caption = '中文：好！\n日本語: はい！';
for (const [id, sender] of Object.entries(locals)) {
  for (const accountId of Object.keys(locals).filter(account => account !== id)) {
    const key = id + '-' + accountId;
    const voice = await receive(key, sender, { accountId });
    const pending = voice();
    const text = await receive(key + '-text', sender, { accountId, text: caption });
    assert.equal(await pending, false);
    assert.equal(await text(), true);
  }
}
const testAudio = await receive('test-audio', peer, { group: 'test' });
const testText = await receive('test-text', peer, { group: 'test', text: '*English:* Hello!\n*中文：*你好' });
assert.equal(await testAudio(), false, 'test group must not transcribe Saul’s paired voice');
assert.equal(await testText(), true);
assert.equal(await (await receive('test-next', peer, { group: 'test', text: 'next' }))(), true);
const saulAudio = await receive('saul-audio', peer);
const waiting = saulAudio();
const saulText = await receive('saul-text', peer, { text: '*English:* hi\n*中文：*你好' });
assert.equal(await waiting, false);
assert.equal(await saulText(), true, 'paired voice cannot spend the only reply');
assert.equal(await (await receive('saul-more', peer, { text: 'more' }))(), false);
assert.equal(await (await receive('person', visitor))(), true);
assert.equal(await (await receive('private', locals.mayuri, { group: 'dm' }))(), true);
assert.equal(timers.size, 0);
await receive('early', locals.mayuri, { text: 'plain', quote: 'request' });
assert.equal(await (await receive('late', locals.mayuri, { quote: 'request' }))(), false);
const solo = (await receive('solo', locals.okabe, { quote: 'q' }))();
await receive('different-group', locals.okabe, { group: 'other', quote: 'q', text: caption });
await receive('different-account', locals.okabe, { accountId: 'mayuri', quote: 'q', text: caption });
await receive('different-sender', locals.mayuri, { quote: 'q', text: caption });
await receive('different-quote', locals.okabe, { quote: 'q2', text: caption });
await receive('stale', locals.okabe, { quote: 'q', text: caption, stale: true });
await receive('old', locals.okabe, { quote: 'q', text: caption, timestamp: now - 5000 });
assert.equal(timers.size, 1);
now += 5000;
for (const finish of timers) finish();
assert.equal(await solo, true, 'standalone voice still reaches normal preflight');
console.log('WHATSAPP_COMPANION_VOICE_PAIR=passed');
