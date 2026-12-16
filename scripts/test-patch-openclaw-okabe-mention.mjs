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
async function dispatch(admission, conversationId, msg, preflightAudioTranscript) {
  const conversationKind = 'group', hasAudioBody = true;
  const clearPreDispatchReaction = async () => {};
  const configuredRoute = { bindingResolution: true };
		const hasBroadcastTargets = !configuredRoute.bindingResolution && Array.isArray(cfg.broadcast?.[peerId]) && cfg.broadcast[peerId].length > 0;
  return true;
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
assert.throws(() => patch(result.replace('amadeus-group-voice-pair-v4', 'amadeus-group-voice-pair-v3')), /unexpected group voice pairing patch/);
assert.throws(() => patch(fixture.replace('shouldBypassMention', 'unknown')), /anchor mismatch/u);
console.log('OKABE_NATIVE_MENTION_TEST=passed');

const peer = { lid: 'saul@lid', e164: '+15550100004' };
const locals = { secondary: { lid: 'kurisu@lid' }, mayuri: { lid: 'mayuri@lid' }, okabe: { lid: 'okabe@lid' } };
const visitor = { lid: 'human@lid' };
const accounts = Object.fromEntries(Object.keys(locals).map(id => [id, { enabled: true }]));
let now = 10000;
const timers = new Set();
const pairs = vm.runInNewContext(result + '\n({ upsert, applyGroupGating, dispatch })', {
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
const receive = async (id, sender, { accountId = 'secondary', group = 'main', text, quote, seconds, timestamp = now, stale } = {}) => {
  const contextInfo = { stanzaId: quote };
  const message = text ? { extendedTextMessage: { text, contextInfo } } : { audioMessage: { contextInfo, seconds } };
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
const commit = (group, id, transcript) => pairs.dispatch({ accountId: 'secondary' }, group, { event: { id } }, transcript);
const spoken = 'This is a long enough statement with a few words to compare.';
const subtitles = '*English:*\n' + spoken + '\n*中文：*\n这是一句话。';
for (const gap of [6000, 9000, 14000]) {
  const group = 'delay' + gap;
  const text = await receive('t', peer, { group, text: subtitles });
  assert.equal(await text(), true, 'text goes through immediately');
  now += gap;
  assert.equal(await (await receive('v', peer, { group, seconds: 5 }))(), false, 'late speech skipped before ASR');
}
const release = async (group, transcript, extra = {}) => {
  const gate = await receive('v', peer, { group, ...extra });
  now += 4001;
  assert.equal(await gate(), true);
  return commit(group, 'v', transcript);
};
assert.equal(await release('voice', spoken), true);
now += 6000;
assert.equal(await (await receive('t', peer, { group: 'voice', text: subtitles }))(), false);
assert.equal(await release('other-voice', 'I am a separate message.'), true);
assert.equal(await (await receive('t', peer, { group: 'other-voice', text: subtitles }))(), true);
assert.equal(await release('linked', spoken, { quote: 'request' }), true);
now += 45000;
assert.equal(await (await receive('t', peer, { group: 'linked', text: '只有中文翻译', quote: 'v' }))(), false);
assert.equal(await (await receive('t', peer, { group: 'link2', text: '翻译', quote: 'request' }))(), true);
now += 50000;
assert.equal(await (await receive('v', peer, { group: 'link2', quote: 't' }))(), false);
assert.equal(await (await receive('t', peer, { group: 'plain', text: spoken }))(), true);
assert.equal(await release('plain', spoken.replace('few', 'new')), undefined, 'ASR duplicate does not reach model');
assert.equal(await (await receive('t', peer, { group: 'solo', text: subtitles }))(), true);
now += 8000;
assert.equal(await release('solo', 'Okay', { seconds: 1 }), true);
assert.equal(await (await receive('t', peer, { group: 'expired', text: subtitles }))(), true);
now += 31000;
assert.equal(await release('expired', spoken), true);
assert.equal(await (await receive('t', peer, { group: 'different', text: subtitles, quote: 'q1' }))(), true);
assert.equal(await release('different', spoken, { quote: 'q2' }), true);
const inFlight = await receive('v', peer, { group: 'in-flight' });
now += 5000;
assert.equal(await inFlight(), true);
const duringAsr = await receive('t', peer, { group: 'in-flight', text: subtitles });
assert.equal(await commit('in-flight', 'v', spoken), undefined);
assert.equal(await duringAsr(), true);
console.log('WHATSAPP_COMPANION_VOICE_PAIR=passed');
