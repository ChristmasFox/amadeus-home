import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { registerVoiceReplyPrompt } from '../src/voice-reply-prompt.js';
import { TEST_GROUP_IDS } from '../src/thinking-level.js';
import { resolveSaul, saulForGroup } from '../src/saul.js';
import { resolveChatterMentions } from '../src/lab-chatter.js';

const group = '123456789@g.us';
const saul = { e164: '+15550100004', lid: '5550100004@lid' };

test('only the pinned main group can wake the external AI in chatter', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'peer-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'group');
  await writeFile(path, group);
  assert.equal(saulForGroup(path, group), undefined);
  await writeFile(path + '.saul.json', JSON.stringify({ group, ...saul }));
  assert.deepEqual(saulForGroup(path, group), saul);
  const [testGroup] = TEST_GROUP_IDS;
  assert.ok(testGroup);
  assert.equal(saulForGroup(path, testGroup), undefined);
  assert.deepEqual(saulForGroup(path, testGroup, 'voice-pair'), saul);
  assert.deepEqual(saulForGroup(path, testGroup, 'reply'), saul);
  assert.equal(saulForGroup(path, '2222@g.us', 'reply'), undefined);
  assert.equal(saulForGroup(path, '2222@g.us', 'voice-pair'), undefined);
  assert.equal(saulForGroup(path, '2222@g.us'), undefined);
  await writeFile(path, '2222@g.us');
  assert.equal(saulForGroup(path, testGroup, 'voice-pair'), undefined);
  assert.equal(saulForGroup(path, group), undefined);
  for (const name of ['Saul', 'Goodman', 'Saul Goodman', '索尔', '律师', '古德曼', '索尔·古德曼']) {
    const result = resolveChatterMentions({ text: '@' + name + ' 来听听', speakerAccountId: 'okabe', companionE164s: {}, members: [], saul });
    assert.deepEqual(result, { message: '@5550100004 来听听', wokeCompanion: true });
  }
  assert.equal(resolveSaul('@' + saul.e164, saul, true).message, '@5550100004');
  assert.equal(resolveSaul('古德曼 a@saul.com @Saulish', saul, true).woke, false);
});

test('only Kurisu gets contextual Saul invitations in main and test groups', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'invite-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'group');
  await writeFile(path, group);
  await writeFile(path + '.saul.json', JSON.stringify({ group, ...saul }));
  let build!: (event: object, context: object) => { appendSystemContext: string };
  registerVoiceReplyPrompt({
    config: {}, pluginConfig: { labChatterGroupTargetFile: path },
    rootDir: new URL('../', import.meta.url).pathname, logger: { info() {}, warn() {} },
    on(name: string, fn: typeof build) { if (name === 'before_prompt_build') build = fn; },
  } as never);
  const prompt = (sessionKey: string) => build({}, { channel: 'whatsapp', sessionKey }).appendSystemContext;
  for (const agent of ['main', 'okabe', 'mayuri']) {
    const context = prompt('agent:' + agent + ':whatsapp:group:' + group);
    assert.match(context, /@Saul/u);
    assert.equal(context.includes('《绝命毒师》《风骚律师》'), agent === 'main');
  }
  assert.match(prompt('agent:main:whatsapp:group:' + [...TEST_GROUP_IDS][0]), /@Saul/u);
  assert.doesNotMatch(prompt('agent:main:whatsapp:group:2222@g.us'), /@Saul/u);
  assert.doesNotMatch(prompt('agent:main:whatsapp:direct:fixture'), /@Saul/u);
});

test('real WhatsApp plan blocks return mentions, quotes, roster aliases, raw IDs and repeat pings', async () => {
  const template = await readFile(new URL('../../../integrations/openclaw/delivery-boundary/whatsapp-plan.js', import.meta.url), 'utf8');
  const chain = new Map<string, number>();
  let send!: (text: string) => Promise<unknown>;
  let quoted = false;
  let text = '';
  const peer = { e164: '+15550100001', lid: '5550100001@lid' };
  const scope = {
    globalThis: { __amadeusCompanionChainV1: chain, __amadeusDeliveryBoundaryV2_20260930: {
      version: 2, saulForGroup: () => saul, resolveSaul,
      resolveGroupMemberMentions: (_group: string, value: string) => value.replace('@律师', '@' + saul.e164),
      createWhatsAppPlan(input: { sendText: typeof send }) { send = input.sendText; return { delivery: { observeMessageSent: true } }; },
    } },
    resolveWhatsAppAccount: () => ({}), readWebSelfId: () => peer,
    resolveComparableIdentity: ({ jid }: { jid: string }) => ({ lid: jid }),
    resolveWhatsAppInboundReplyPolicy: () => ({}), resolveChannelStreamingBlockEnabled: () => false,
    buildQuotedMessageOptions: () => ({ quote: true }), listWhatsAppSendResultMessageIds: () => ['sent'],
    markdownToWhatsAppChunks: (value: string) => [value], resolveTextChunkLimit: () => 4000,
    resolveMarkdownTableMode$1: () => 'code', resolveChunkMode: () => 'length',
  };
  const plan = vm.runInNewContext(template + '\ncreateWhatsAppReplyPlan', scope);
  const start = (senderJid: string, mentions: string[] = []) => plan({
    route: { accountId: 'secondary' }, inbound: { identityMentions: mentions.map(platformUserId => ({ platformUserId })), event: { id: 'request' }, conversation: { id: group } },
    cfg: { channels: { whatsapp: { accounts: { okabe: { enabled: true } } } } },
    transport: { conversationKind: 'group', chatJid: group, senderJid, reply: async (value: string, options: { quote?: boolean }) => {
      text = value; quoted = Boolean(options.quote); return { providerAccepted: true };
    } },
  });
  start('human@lid');
  await send('律师——@saul goodman，@古德曼');
  assert.equal(text, '律师——@5550100004，古德曼');
  assert.ok(quoted);
  assert.equal(chain.get(group), 1);
  await send('@律师');
  assert.equal(text, '古德曼');
  assert.equal(chain.get(group), 1);
  for (const depth of [2, 3]) {
    start(saul.lid);
    await send('@Saul @Okabe');
    assert.equal(text, '古德曼 @' + peer.e164);
    assert.equal(quoted, false);
    assert.equal(chain.get(group), depth);
  }
  for (const sender of [saul.lid, saul.e164.slice(1) + '@s.whatsapp.net', peer.lid]) {
    start(sender);
    await send('@Saul @律师 @' + saul.e164 + ' @' + saul.lid.split('@')[0] + ' @Okabe');
    assert.equal(text, '古德曼 古德曼 古德曼 古德曼 Okabe');
    assert.equal(chain.get(group), 3);
    if (sender !== peer.lid) assert.equal(quoted, false);
  }
  start('human@lid');
  await send('@Saul');
  assert.equal(text, '@5550100004');
  assert.equal(chain.get(group), 1);
  for (const mentioned of [saul.lid, saul.e164.slice(1) + ':1@s.whatsapp.net']) {
    start('human@lid', [mentioned]);
    await send('@Saul');
    assert.equal(text, '古德曼');
    assert.equal(chain.get(group), 0);
  }
});
