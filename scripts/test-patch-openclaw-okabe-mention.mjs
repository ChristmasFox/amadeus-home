import assert from 'node:assert/strict';
import vm from 'node:vm';
import { HELPER, MARKER, patch } from './patch-openclaw-okabe-mention.mjs';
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
const v2 = result.replace('amadeus-group-voice-pair-v3', 'amadeus-group-voice-pair-v2').replace(`  const peers = globalThis.__amadeusDeliveryBoundaryV2_20260930?.externalAis?.() ?? [];
  for (const peer of peers) if (identitiesOverlap(sender, peer)) return "external:" + peer.id;
`, `  const saul = globalThis.__amadeusDeliveryBoundaryV2_20260930?.saulForGroup?.(group, "voice-pair");
  if (saul && identitiesOverlap(sender, saul)) return "saul";
`);
assert.equal(patch(v2), result);
const v1 = v2.replace('amadeus-group-voice-pair-v2', 'amadeus-group-voice-pair-v1').replace('(group, "voice-pair")', '(group)');
assert.equal(patch(v1), result);
assert.throws(() => patch(fixture.replace('shouldBypassMention', 'unknown')), /anchor mismatch/u);
console.log('OKABE_NATIVE_MENTION_TEST=passed');

const peer = { lid: 'saul@lid', e164: '+15550100004' };
const locals = { secondary: { lid: 'kurisu@lid' }, mayuri: { lid: 'mayuri@lid' }, okabe: { lid: 'okabe@lid' } };
const visitor = { lid: 'human@lid' };
const accounts = Object.fromEntries(Object.keys(locals).map(id => [id, { enabled: true }]));
let now = 10000;
const timers = new Set();
const pairs = vm.runInNewContext(result + '\n({ upsert, applyGroupGating })', {
  __amadeusDeliveryBoundaryV2_20260930: {
    externalAis: () => [{ ...peer, id: 'saul' }],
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
const third = await receive('third-audio', peer, { group: 'new-group', accountId: 'okabe' });
await receive('third-text', peer, { group: 'new-group', accountId: 'okabe', text: caption });
assert.equal(await third(), false);
const testAudio = await receive('test-audio', peer, { group: 'test' });
const testText = await receive('test-text', peer, { group: 'test', text: '*English:* Hello!\n*中文：*你好' });
assert.equal(await testAudio(), false, 'test group must not transcribe Saul’s paired voice');
assert.equal(await testText(), true);
assert.equal(await (await receive('test-next', peer, { group: 'test', text: 'next' }))(), true);
const saulAudio = await receive('saul-audio', peer);
const waiting = saulAudio();
const saulText = await receive('saul-text', peer, { text: '*English:* hi\n*中文：*你好' });
assert.equal(await waiting, false);
assert.equal(await saulText(), true, 'keep the paired text for normal processing');
assert.equal(await (await receive('saul-more', peer, { text: 'more' }))(), true, 'subsequent Saul text follows normal group gating');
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
