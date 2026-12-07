import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { IdentityStore } from '@agent/identity';
import {
  buildLabChatterPrompt,
  isWithinActiveHours,
  LAB_CHATTER_SCENES,
  LAB_SPEAKERS,
  LabChatterController,
  localClockParts,
  pickLabScene,
  pickLabSpeaker,
  resolveChatterMentions,
  sanitizeChatterOutput,
} from '../src/lab-chatter.js';
import { groupMemberWhatsAppMentions, resolveGroupMemberMentions } from '../src/identity.js';
import type { AmadeusConfig } from '../src/config.js';

test('resolveGroupMemberMentions converts reviewed member @names to native E.164 mentions and ignores emails/unknowns', () => {
  const members = [
    { personId: 'p1', addressAs: 'Arthur', names: ['Arthur', '亚瑟'], e164: '+8613800138000' },
    { personId: 'p2', addressAs: '小猴', names: ['小猴'], e164: '+8613900139000' },
  ];
  assert.equal(
    resolveGroupMemberMentions('@Arthur 今天中午吃啥，顺便叫上 @小猴 一起啊', members),
    '@+8613800138000 今天中午吃啥，顺便叫上 @+8613900139000 一起啊',
  );
  // Email-like strings and unknown handles stay untouched.
  assert.equal(
    resolveGroupMemberMentions('test@Arthur.com 和 @Unknown 都不该被改', members),
    'test@Arthur.com 和 @Unknown 都不该被改',
  );
  // Excluded E.164 is skipped.
  assert.equal(
    resolveGroupMemberMentions('嘿 @Arthur', members, '+8613800138000'),
    '嘿 @Arthur',
  );
});

test('groupMemberWhatsAppMentions loads only verified E.164 identities for the requested group and skips @lid entries', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'lab-mentions-'));
  const dbPath = join(dir, 'identity.sqlite');
  const presets = join(dir, 'presets.json');
  const groupId = '120363000000000001@g.us';
  await writeFile(presets, JSON.stringify({
    persons: [
      { personId: 'arthur', displayName: 'Arthur', aliases: ['亚瑟'], addressing: [{ scope: 'group', scopeId: groupId, addressAs: 'Arthur' }] },
      { personId: 'lid-only', displayName: 'LidUser', addressing: [{ scope: 'group', scopeId: groupId, addressAs: 'LidUser' }] },
    ],
  }));
  const store = new IdentityStore(dbPath, { presetsFile: presets });
  store.bindChannel({
    personId: 'arthur',
    identity: { channel: 'whatsapp', accountId: 'secondary', platformUserId: '8613800138000@s.whatsapp.net', conversationId: groupId },
    source: 'confirmed',
    confidence: 1,
  });
  store.bindChannel({
    personId: 'lid-only',
    identity: { channel: 'whatsapp', accountId: 'secondary', platformUserId: '123456789@lid', conversationId: groupId },
    source: 'confirmed',
    confidence: 1,
  });
  try {
    const members = groupMemberWhatsAppMentions({ identityDatabasePath: dbPath, identityPresetsFile: presets } as AmadeusConfig, groupId);
    assert.equal(members.length, 1);
    assert.equal(members[0]?.addressAs, 'Arthur');
    assert.equal(members[0]?.e164, '+8613800138000');
    assert.deepEqual(groupMemberWhatsAppMentions({ identityDatabasePath: dbPath, identityPresetsFile: presets } as AmadeusConfig, 'not-a-group'), []);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('active hours, speaker rotation, scene rotation, and mention resolution behave cleanly', () => {
  const policy = { timezone: 'Asia/Shanghai', activeStartHour: 10, activeEndHour: 23, activeEndMinute: 30, minGapMs: 60_000, maxGapMs: 120_000, quietAfterActivityMs: 20_000, maxPerDay: 4, photoProbability: 0.65, povProbability: 0.7 };
  // 2026-12-07T01:30:00Z = 09:30 Asia/Shanghai (outside)
  assert.equal(isWithinActiveHours(localClockParts(Date.parse('2026-12-07T01:30:00Z')), policy), false);
  // 2026-12-07T07:00:00Z = 15:00 Asia/Shanghai (inside)
  assert.equal(isWithinActiveHours(localClockParts(Date.parse('2026-12-07T07:00:00Z')), policy), true);
  // 2026-12-07T15:45:00Z = 23:45 Asia/Shanghai (outside)
  assert.equal(isWithinActiveHours(localClockParts(Date.parse('2026-12-07T15:45:00Z')), policy), false);

  const nextSpeaker = pickLabSpeaker(LAB_SPEAKERS, 'okabe', () => 0.1);
  assert.notEqual(nextSpeaker?.id, 'okabe');
  const nextScene = pickLabScene(LAB_CHATTER_SCENES[0]!.id, () => 0);
  assert.notEqual(nextScene.id, LAB_CHATTER_SCENES[0]!.id);

  const prompt = buildLabChatterPrompt({
    speaker: LAB_SPEAKERS[0]!,
    scene: LAB_CHATTER_SCENES[2]!,
    clock: localClockParts(Date.parse('2026-12-07T07:00:00Z')),
    otherSpeakers: LAB_SPEAKERS.slice(1),
    memberNames: ['Arthur'],
  });
  assert.match(prompt, /打破第四面墙/u);
  assert.match(prompt, /@Arthur/u);
  assert.match(prompt, /@Okabe/u);

  assert.equal(sanitizeChatterOutput('「Okabe：フゥーハハハ！@Kurisu 快看！[react:😂]」'), 'フゥーハハハ！@Kurisu 快看！');
  assert.equal(sanitizeChatterOutput('{"version":2,"silent":false,"parts":[]}'), undefined);

  const resolved = resolveChatterMentions({
    text: '助手 @Kurisu 别装忙了，顺便问问 @Arthur 中午吃啥',
    speakerAccountId: 'okabe',
    companionE164s: { secondary: '+8610000000001', okabe: '+8610000000002' },
    members: [{ personId: 'arthur', addressAs: 'Arthur', names: ['Arthur'], e164: '+8613800138000' }],
  });
  assert.equal(resolved.wokeCompanion, true);
  assert.equal(resolved.message, '助手 @+8610000000001 别装忙了，顺便问问 @+8613800138000 中午吃啥');
});

test('LabChatterController enforces warmup, quiet window, daily cap, and marks companion chain when waking another AI', async () => {
  let nowMs = Date.parse('2026-12-07T04:00:00Z'); // 12:00 Asia/Shanghai
  const sent: Array<{ groupId: string; speakerId: string; message: string }> = [];
  const chains = new Map<string, number>();
  const controller = new LabChatterController({
    policy: { minGapMs: 60 * 60_000, maxGapMs: 60 * 60_000, quietAfterActivityMs: 20 * 60_000, maxPerDay: 2 },
    now: () => nowMs,
    random: () => 0.5,
    readMainGroupId: async () => 'main-lab@g.us',
    enabledSpeakers: () => [...LAB_SPEAKERS],
    companionE164s: async () => ({ secondary: '+8610000000001', okabe: '+8610000000002', mayuri: '+8610000000003' }),
    groupMembers: () => [{ personId: 'arthur', addressAs: 'Arthur', names: ['Arthur'], e164: '+8613800138000' }],
    groupMemberNames: () => ['Arthur'],
    complete: async () => 'フゥーハハハ！@Kurisu 和 @Arthur 你们是不是偷偷跳去另一条世界线了？',
    send: async ({ groupId, speaker, message }) => { sent.push({ groupId, speakerId: speaker.id, message }); },
    markCompanionChain: (groupId, depth) => { chains.set(groupId, depth); },
  });

  // First tick schedules initial warmup instead of firing immediately on boot.
  assert.equal((await controller.tick()).reason, 'initial_warmup_scheduled');
  // Advance past warmup, but record recent human activity -> defers.
  nowMs += 30 * 60_000;
  controller.noteGroupActivity(nowMs - 5 * 60_000);
  assert.equal((await controller.tick()).reason, 'group_recently_active');

  // Advance past quiet window -> sends first message and marks companion chain = 1.
  nowMs += 20 * 60_000;
  const first = await controller.tick();
  assert.equal(first.action, 'sent');
  assert.equal(sent.length, 1);
  assert.equal(chains.get('main-lab@g.us'), 1);
  assert.match(sent[0]!.message, /@\+8610000000001/u);
  assert.match(sent[0]!.message, /@\+8613800138000/u);

  // Immediately ticking again waits for next slot.
  assert.equal((await controller.tick()).reason, 'waiting_for_next_slot');

  // Advance 61m -> sends 2nd message, then hits daily cap (maxPerDay = 2).
  nowMs += 61 * 60_000;
  assert.equal((await controller.tick()).action, 'sent');
  nowMs += 61 * 60_000;
  assert.equal((await controller.tick()).reason, 'daily_cap_reached');
});
