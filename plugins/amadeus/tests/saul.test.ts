import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { registerVoiceReplyPrompt } from '../src/voice-reply-prompt.js';
import { groupAis, matchesAi, readExternalAis, resetExternalInvitations, resolveAiMentions } from '../src/external-ais.js';
import { resolveChatterMentions } from '../src/lab-chatter.js';

const group = '123456789@g.us';
const saul = { id: 'saul', name: '古德曼', aliases: ['Saul', 'Goodman', 'Saul Goodman', '索尔', '律师', '索尔·古德曼', '索尔古德曼'], e164: '+15550100004', lid: '5550100004@lid' };
const present = { ...saul, mention: '@5550100004' };

test('external identities do not depend on a group and reject ambiguous pins', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'peer-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'registry');
  assert.deepEqual(readExternalAis(path), []);
  await writeFile(path, JSON.stringify([saul]));
  assert.deepEqual(readExternalAis(path), [saul]);
  await writeFile(path, JSON.stringify([saul, saul]));
  assert.deepEqual(readExternalAis(path), []);
  assert.deepEqual(resolveAiMentions('@律师 @' + saul.e164, [saul], true), { message: '古德曼 古德曼', woke: false });
  for (const name of ['Saul', 'Goodman', 'Saul Goodman', '索尔', '律师', '古德曼', '索尔·古德曼']) {
    const result = resolveChatterMentions({ text: '@' + name + ' 来听听', speakerAccountId: 'okabe', companionE164s: {}, members: [], peers: [present] });
    assert.deepEqual(result, { message: '@5550100004 来听听', wokeCompanion: true });
  }
  assert.equal(resolveAiMentions('@' + saul.e164, [present], true).message, '@5550100004');
  assert.equal(resolveAiMentions('古德曼 a@saul.com @Saulish', [present], true).woke, false);
  const another = { id: 'second', name: '小明', aliases: ['Ming'], e164: '+15550100009', lid: '5550100009@lid', mention: '@5550100009' };
  assert.equal(resolveAiMentions('@Ming @Saul', [present, another], true).message, '@5550100009 古德曼');
  assert.equal((await groupAis([present], 'missing', group))[0]?.mention, undefined);
});

test('contextual invitations follow live native membership per group and account', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'invite-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'group');
  await writeFile(path, JSON.stringify([saul]));
  const globals = globalThis as Record<string, unknown>;
  const key = '__amadeusWhatsAppStatusSendersV1';
  const old = globals[key];
  t.after(() => { globals[key] = old; });
  const accounts = new Set(['secondary', 'okabe', 'mayuri']);
  globals[key] = new Map([...accounts].map(account => [account, {
    sendGroupImage() {}, sendStatus() {},
    async resolveGroupMentions(id: string, text: string) {
      if (id === '3333@g.us') throw new Error('offline');
      if (id === '4444@g.us') return { mentionedJids: ['9999999@lid'] };
      const ok = (id === group && accounts.has(account)) || (id === '55-66@g.us' && text === '@' + saul.e164);
      return { mentionedJids: ok ? [saul.lid] : [] };
    },
  }]));
  assert.equal((await groupAis([saul], 'secondary', '55-66@g.us'))[0]?.mention, '@' + saul.e164);
  let build!: (event: object, context: object) => { appendSystemContext: string };
  registerVoiceReplyPrompt({
    config: {}, pluginConfig: { externalAisFile: path },
    rootDir: new URL('../', import.meta.url).pathname, logger: { info() {}, warn() {} },
    on(name: string, fn: typeof build) { if (name === 'before_prompt_build') build = fn; },
  } as never);
  const prompt = async (sessionKey: string) => (await build({}, { channel: 'whatsapp', sessionKey })).appendSystemContext;
  for (const agent of ['main', 'okabe', 'mayuri']) {
    const context = await prompt('agent:' + agent + ':whatsapp:group:' + group);
    assert.equal(context.includes('直接回答古德曼的问题、反驳他的观点'), agent !== 'main');
    assert.match(context, /只提到名字、简单致谢或话题已结束，用普通称呼/u);
    assert.equal(context.includes('《绝命毒师》《风骚律师》'), agent === 'main');
    if (agent === 'main') {
      assert.match(context, /真人抛出的相关梗都要积极接住.*第一轮就主动带上 @Saul/u);
      assert.match(context, /收到古德曼或其他 AI 的回复后.*无需每次都 @ 对方/u);
      assert.match(context, /特别有趣的新展开.*不要围绕同一个梗反复互相唤醒.*真人又抛出相关梗/u);
      assert.match(context, /炸鸡叔去哪了.*帮我找老白/u);
      assert.doesNotMatch(context, /可偶尔用 @Saul/u);
      assert.match(context, /同一条消息已有人 @ 他/u);
    } else assert.match(context, /可偶尔用 @Saul/u);
  }
  accounts.delete('secondary');
  assert.doesNotMatch(await prompt('agent:main:whatsapp:group:' + group), /@Saul/u);
  assert.match(await prompt('agent:mayuri:whatsapp:group:' + group), /@Saul/u);
  accounts.add('secondary');
  assert.match(await prompt('agent:main:whatsapp:group:' + group), /@Saul/u);
  for (const id of ['2222@g.us', '3333@g.us', '4444@g.us']) {
    assert.doesNotMatch(await prompt('agent:main:whatsapp:group:' + id), /@Saul/u);
  }
  assert.doesNotMatch(await prompt('agent:main:whatsapp:direct:fixture'), /@Saul/u);
});

test('WhatsApp follow-ups share the chain limit across accounts and guard repeat mentions, aliases and raw IDs', async () => {
  const template = await readFile(new URL('../../../integrations/openclaw/delivery-boundary/whatsapp-plan.js', import.meta.url), 'utf8');
  const chain = new Map<string, number>();
  let send!: (text: string) => Promise<unknown>;
  let inboundVoice = false;
  let quoted = false;
  let text = '';
  const peer = { e164: '+15550100001', lid: '5550100001@lid' };
  let available = true;
  const scope = {
    globalThis: { __amadeusDeliveryBoundaryV2_20260930: {
      companionChain: chain, companionHumanEvents: new Set(),
      version: 2, externalAis: () => [saul], matchesAi, resetExternalInvitations, resolveAiMentions, groupAis: async () => [available ? present : saul],
      resolveGroupMemberMentions: (_group: string, value: string) => value.replace('@律师', '@' + saul.e164),
      createWhatsAppPlan(input: { sendText: typeof send; inboundVoice: boolean }) { inboundVoice = input.inboundVoice; send = input.sendText; return { delivery: { observeMessageSent: true } }; },
    } },
    resolveWhatsAppAccount: () => ({}), readWebSelfId: () => peer,
    resolveComparableIdentity: ({ jid }: { jid: string }) => ({ lid: jid }),
    resolveWhatsAppInboundReplyPolicy: () => ({}), resolveChannelStreamingBlockEnabled: () => false,
    buildQuotedMessageOptions: () => ({ quote: true }), listWhatsAppSendResultMessageIds: () => ['sent'],
    markdownToWhatsAppChunks: (value: string) => [value], resolveTextChunkLimit: () => 4000,
    resolveMarkdownTableMode$1: () => 'code', resolveChunkMode: () => 'length',
  };
  const plan = vm.runInNewContext(template + '\ncreateWhatsAppReplyPlan', scope);
  let sequence = 0;
  const start = (senderJid: string, mentions: string[] = [], audio = false, accountId = 'secondary', event = String(++sequence)) => plan({
    route: { accountId }, inbound: { media: audio ? [{ kind: 'audio' }] : [], identityMentions: mentions.map(platformUserId => ({ platformUserId })), event: { id: event }, conversation: { id: group } },
    cfg: { channels: { whatsapp: { accounts: { okabe: { enabled: true } } } } },
    transport: { conversationKind: 'group', chatJid: group, senderJid, reply: async (value: string, options: { quote?: boolean }) => {
      text = value; quoted = Boolean(options.quote); return { providerAccepted: true };
    } },
  });
  start('human@lid', [], true);
  assert.equal(inboundVoice, true);
  for (const jid of [saul.lid, saul.e164.slice(1) + ':7@s.whatsapp.net']) {
    start(jid, [], true);
    assert.equal(inboundVoice, false, 'transcribed external voice permits a text reply');
    await send('接到了，@Saul');
    assert.equal(text, '接到了，@5550100004');
    assert.equal(quoted, false);
  }
  start(saul.lid);
  await send('@律师 @' + saul.e164 + ' @Saul');
  assert.equal(text, '古德曼 古德曼 古德曼');
  assert.equal(chain.get(group), 2, 'blocked mentions leave the third shared slot available');
  start(saul.lid, [], false, 'mayuri');
  await send('@Saul');
  assert.equal(text, '@5550100004');
  assert.equal(chain.get(group), 3);
  start('human@lid');
  available = false;
  await send('@律师');
  assert.equal(text, '古德曼');
  assert.equal(chain.get(group), 0);
  available = true;
  await send('律师——@saul goodman，@古德曼');
  assert.equal(text, '律师——@5550100004，古德曼');
  assert.ok(quoted);
  assert.equal(chain.get(group), 1);
  await send('@律师');
  assert.equal(text, '古德曼');
  assert.equal(chain.get(group), 1);
  start(saul.lid, [], false, 'okabe');
  await send('@Saul 你的依据呢？');
  assert.equal(text, '@5550100004 你的依据呢？');
  assert.equal(quoted, false);
  assert.equal(chain.get(group), 2);
  start(peer.lid, [], false, 'mayuri');
  await send('@律师');
  assert.equal(text, '@5550100004');
  assert.equal(chain.get(group), 3);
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
  start('human@lid', [], false, 'secondary', 'shared');
  await send('@Saul @Okabe');
  assert.equal(chain.get(group), 2);
  start('human@lid', [], false, 'mayuri', 'shared');
  assert.equal(chain.get(group), 2);
  await send('@Saul');
  assert.equal(chain.get(group), 3);
  start(saul.lid);
  await send('收尾，@Saul');
  assert.equal(text, '收尾，古德曼');
  start('human@lid');
  assert.equal(chain.get(group), 0, 'even a silent human turn resets the group');
  await send('@Saul');
  assert.equal(text, '@5550100004');
  const chatter = { groupId: group, text: '@律师', speakerAccountId: 'secondary', companionE164s: {}, members: [], peers: [present] };
  assert.equal(resolveChatterMentions(chatter).wokeCompanion, true);
  start(saul.lid);
  await send('@Saul');
  assert.equal(text, '古德曼', 'scheduled chatter and replies share the same two invitations');
  assert.equal(resolveChatterMentions(chatter).wokeCompanion, false);
  assert.equal(resolveChatterMentions({ ...chatter, groupId: 'other@g.us' }).wokeCompanion, true);
  const other = { ...present, id: 'other', name: '小明', aliases: ['Ming'] };
  assert.equal(resolveAiMentions('@Ming', [other], true, group, 'secondary').woke, true);
  resetExternalInvitations(group);
  resetExternalInvitations('other@g.us');
});
