import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { IdentityStore } from '@agent/identity';
import {
  buildLabChatterPrompt,
  DEFAULT_LAB_CHATTER_POLICY,
  isWithinActiveHours,
  LAB_SPEAKERS,
  LabChatterController,
  LabChatterStateStore,
  labChatterPolicyFromConfig,
  localClockParts,
  pickLabSpeaker,
  resolveChatterMentions,
  sanitizeChatterOutput,
} from '../src/lab-chatter.js';
import { groupMemberWhatsAppMentions, resolveGroupMemberMentions } from '../src/identity.js';
import { configFor, type AmadeusConfig } from '../src/config.js';
import type { OpenClawPluginApi } from 'openclaw/plugin-sdk/core';

const photo = (text: string) => JSON.stringify({ text, imagePrompt: 'street scene' });
function photos(record: (group: string, speaker: string, message: string) => void) {
  return {
    generateImage: async () => Buffer.from('test image'),
    directSenderFor: (account: string) => ({
      selfJid: () => undefined,
      sendStatus: async () => undefined,
      sendGroupImage: async (group: string, image: Buffer, message = '') => {
        assert.ok(image.length);
        record(group, account, message);
        return { key: { id: 'image' } };
      },
    }),
  };
}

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

test('localClockParts follows DST and timezone changes and rejects invalid zones', () => {
  const now = Date.parse('2026-03-08T07:00:00Z');
  assert.equal(localClockParts(now - 60_000, 'America/New_York').label, '2026-03-08 周日 01:59');
  assert.equal(localClockParts(now, 'America/New_York').label, '2026-03-08 周日 03:00');
  assert.equal(localClockParts(now).label, '2026-03-08 周日 15:00');
  assert.throws(() => localClockParts(now, 'Invalid/Zone'), RangeError);
  assert.equal(localClockParts(now, 'America/New_York').label, '2026-03-08 周日 03:00');
});

test('active hours, speaker rotation, and mention resolution behave cleanly', () => {
  const policy = { timezone: 'Asia/Shanghai', activeStartHour: 10, activeEndHour: 23, activeEndMinute: 30, minGapMs: 60_000, maxGapMs: 120_000, quietAfterActivityMs: 20_000, maxPerDay: 4, povProbability: 0.7 };
  // 2026-12-07T01:30:00Z = 09:30 Asia/Shanghai (outside)
  assert.equal(isWithinActiveHours(localClockParts(Date.parse('2026-12-07T01:30:00Z')), policy), false);
  // 2026-12-07T07:00:00Z = 15:00 Asia/Shanghai (inside)
  assert.equal(isWithinActiveHours(localClockParts(Date.parse('2026-12-07T07:00:00Z')), policy), true);
  // 2026-12-07T15:45:00Z = 23:45 Asia/Shanghai (outside)
  assert.equal(isWithinActiveHours(localClockParts(Date.parse('2026-12-07T15:45:00Z')), policy), false);

  const nextSpeaker = pickLabSpeaker(LAB_SPEAKERS, 'okabe', () => 0.1);
  assert.notEqual(nextSpeaker?.id, 'okabe');

  const prompt = buildLabChatterPrompt({
    withPhoto: 'pov',
    speaker: LAB_SPEAKERS[0]!,
    clock: localClockParts(Date.parse('2026-12-07T07:00:00Z')),
    otherSpeakers: LAB_SPEAKERS.slice(1),
    memberNames: ['Arthur'],
  });
  assert.match(prompt, /想说什么、怎么说都由你/u);
  assert.doesNotMatch(prompt, /场景灵感|打破第四面墙/u);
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

test('LabChatterController schedules full random slot on first boot, enforces quiet window and daily cap, and marks companion chain', async () => {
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
    complete: async () => photo(sent.length ? '今天晚饭我想自己做，菜谱借我一下' : 'フゥーハハハ！@Kurisu 和 @Arthur 你们是不是偷偷跳去另一条世界线了？'),
    ...photos((groupId, speakerId, message) => sent.push({ groupId, speakerId, message })),
    markCompanionChain: (groupId, depth) => { chains.set(groupId, depth); },
  });

  // First tick schedules full random gap (60m here) instead of a short warmup.
  assert.equal((await controller.tick()).reason, 'initial_slot_scheduled');
  nowMs += 30 * 60_000;
  assert.equal((await controller.tick()).reason, 'waiting_for_next_slot');

  // Advance past initial slot, but record recent human activity -> defers.
  nowMs += 35 * 60_000;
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

test('DEFAULT_LAB_CHATTER_POLICY uses original 10:00-23:30 active window and conservative cadence', () => {
  assert.equal(DEFAULT_LAB_CHATTER_POLICY.activeStartHour, 10);
  assert.equal(DEFAULT_LAB_CHATTER_POLICY.activeEndHour, 23);
  assert.equal(DEFAULT_LAB_CHATTER_POLICY.activeEndMinute, 30);
  assert.equal(DEFAULT_LAB_CHATTER_POLICY.minGapMs, 135 * 60_000);
  assert.equal(DEFAULT_LAB_CHATTER_POLICY.maxGapMs, 270 * 60_000);
  assert.equal(DEFAULT_LAB_CHATTER_POLICY.quietAfterActivityMs, 20 * 60_000);
  assert.equal(DEFAULT_LAB_CHATTER_POLICY.maxPerDay, 4);

  // 09:59 Asia/Shanghai -> outside; 10:00 -> inside; 23:30 -> inside; 23:31 -> outside
  assert.equal(isWithinActiveHours(localClockParts(Date.parse('2026-12-08T01:59:00Z')), DEFAULT_LAB_CHATTER_POLICY), false);
  assert.equal(isWithinActiveHours(localClockParts(Date.parse('2026-12-08T02:00:00Z')), DEFAULT_LAB_CHATTER_POLICY), true);
  assert.equal(isWithinActiveHours(localClockParts(Date.parse('2026-12-08T15:30:00Z')), DEFAULT_LAB_CHATTER_POLICY), true);
  assert.equal(isWithinActiveHours(localClockParts(Date.parse('2026-12-08T15:31:00Z')), DEFAULT_LAB_CHATTER_POLICY), false);
});

test('LabChatterController retries empty_or_invalid_output after a short backoff and logs it', async () => {
  let nowMs = Date.parse('2026-12-07T04:00:00Z'); // 12:00 Asia/Shanghai
  let attempt = 0;
  const logs: string[] = [];
  const sent: string[] = [];
  const controller = new LabChatterController({
    policy: { minGapMs: 60 * 60_000, maxGapMs: 120 * 60_000 },
    now: () => nowMs,
    random: () => 0.5,
    readMainGroupId: async () => 'main-lab@g.us',
    enabledSpeakers: () => [...LAB_SPEAKERS],
    companionE164s: async () => ({}),
    groupMembers: () => [],
    groupMemberNames: () => [],
    complete: async () => (++attempt <= 2 ? '' : photo('嘟嘟噜♪ 今天天气真好呢！')),
    ...photos((_group, _speaker, message) => sent.push(message)),
    log: (line) => { logs.push(line); },
  });

  // Initial slot uses full random gap (with minGap=60m, maxGap=120m, random=0.5 -> 90m).
  assert.equal((await controller.tick()).reason, 'initial_slot_scheduled');
  assert.ok(logs.some((l) => l.includes('initial slot scheduled')));

  nowMs += 90 * 60_000;
  assert.equal((await controller.tick()).reason, 'empty_or_invalid_output');
  assert.ok(logs.some((l) => l.includes('empty_or_invalid_output')));

  // 5m later is still waiting; 10m later retries and succeeds (does not burn full 60m gap).
  nowMs += 5 * 60_000;
  assert.equal((await controller.tick()).reason, 'waiting_for_next_slot');
  nowMs += 5 * 60_000;
  assert.equal((await controller.tick()).action, 'sent');
  assert.equal(sent.length, 1);
});

test('configFor parses and validates optional labChatter policy overrides and labChatterPolicyFromConfig maps them', () => {
  const cfg = configFor({
    pluginConfig: {
      labChatterMode: 'deliver',
      labChatterMinGapMinutes: 45,
      labChatterMaxGapMinutes: 90,
      labChatterMaxPerDay: 10,
      labChatterQuietMinutes: 8,
      labChatterActiveStartHour: 7,
      labChatterActiveEndHour: 22,
      labChatterActiveEndMinute: 30,
    },
  } as unknown as OpenClawPluginApi);

  const policy = labChatterPolicyFromConfig(cfg);
  assert.deepEqual(policy, {
    minGapMs: 45 * 60_000,
    maxGapMs: 90 * 60_000,
    maxPerDay: 10,
    quietAfterActivityMs: 8 * 60_000,
    activeStartHour: 7,
    activeEndHour: 22,
    activeEndMinute: 30,
  });

  // When minGapMinutes exceeds maxGapMinutes (or default max), maxGapMs is clamped up to minGapMs.
  assert.equal(labChatterPolicyFromConfig({ labChatterMinGapMinutes: 300 }).maxGapMs, 300 * 60_000);

  // Out-of-range values fail fast at config load.
  assert.throws(() => configFor({ pluginConfig: { labChatterActiveStartHour: 24 } } as unknown as OpenClawPluginApi), /between 0 and 23/u);
});

test('LabChatterController persists nextEligibleAt, lastActivityAt, and daily count across restarts', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'lab-chatter-state-'));
  const statePath = join(dir, 'lab-chatter-state.json');
  let nowMs = Date.parse('2026-12-08T04:00:00Z'); // 12:00 Asia/Shanghai
  const sent: string[] = [];

  const makeController = (): LabChatterController => new LabChatterController({
    policy: { minGapMs: 120 * 60_000, maxGapMs: 120 * 60_000, quietAfterActivityMs: 20 * 60_000, maxPerDay: 1 },
    stateStore: new LabChatterStateStore(statePath),
    now: () => nowMs,
    random: () => 0.5,
    readMainGroupId: async () => 'main-lab@g.us',
    enabledSpeakers: () => [...LAB_SPEAKERS],
    companionE164s: async () => ({}),
    groupMembers: () => [],
    groupMemberNames: () => [],
    complete: async () => photo('实验室今天也很安静呢。'),
    ...photos((_group, _speaker, message) => sent.push(message)),
  });

  try {
    const first = makeController();
    assert.equal((await first.tick()).reason, 'initial_slot_scheduled');

    // Simulate restart 10 minutes later: should NOT re-schedule initial slot or fire early.
    nowMs += 10 * 60_000;
    const afterRestart1 = makeController();
    assert.equal((await afterRestart1.tick()).reason, 'waiting_for_next_slot');

    // Record group activity, then restart again just past nextEligibleAt -> respects quiet window.
    afterRestart1.noteGroupActivity(nowMs + 100 * 60_000);
    nowMs += 115 * 60_000;
    const afterRestart2 = makeController();
    assert.equal((await afterRestart2.tick()).reason, 'group_recently_active');

    // Advance past quiet window -> sends 1st message.
    nowMs += 10 * 60_000;
    assert.equal((await afterRestart2.tick()).action, 'sent');
    assert.equal(sent.length, 1);

    // Restart after daily cap reached -> still enforces daily_cap_reached.
    nowMs += 130 * 60_000;
    const afterRestart3 = makeController();
    assert.equal((await afterRestart3.tick()).reason, 'daily_cap_reached');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('near-duplicate drafts get only one rewrite before rendering', async () => {
  const { draftPhotoPost, repeatsPost, POST_IMAGE_TIMEOUT_MS } = await import('../src/lab-post.js');
  assert.equal(POST_IMAGE_TIMEOUT_MS, 600_000);
  const recent = ['这家店的蓝莓派我能吃两块。'];
  assert.ok(repeatsPost('这家店的蓝莓派我能吃两块！', recent));
  assert.ok(repeatsPost('这家店的蓝莓派我能吃三块', recent));
  const parse = (raw: string) => JSON.parse(raw);
  let calls = 0;
  const result = await draftPhotoPost('prompt', recent, async () => JSON.stringify({
    caption: ++calls === 1 ? recent[0] : '这首想听现场', imagePrompt: 'concert',
  }), parse);
  assert.equal(result?.caption, '这首想听现场');
  assert.equal(calls, 2);
  assert.equal(await draftPhotoPost('prompt', recent, async () => JSON.stringify({ caption: '没有图片' }), parse), undefined);
});

test('only Mayuri trades an eligible photo slot for one silent, group-local sticker attempt', async () => {
  for (const scenario of ['meme', 'save', 'decline', 'private', 'failure', 'unavailable', 'cooldown', 'ordinary', 'other', 'no_event']) {
    let now = Date.parse('2026-12-07T04:00:00Z');
    const calls: string[] = [];
    const meme = scenario === 'meme';
    const saved = meme || scenario === 'save';
    const ordinary = ['cooldown', 'ordinary', 'other', 'no_event'].includes(scenario);
    const group = 'lab@g.us';
    const subject = '害羞的小茶壶冒出一朵云';
    const controller = new LabChatterController({
      policy: { minGapMs: 1000, maxGapMs: 1000, maxPerDay: 1 },
      now: () => now,
      random: () => scenario === 'ordinary' ? 0.4 : 0.39,
      readMainGroupId: async () => group,
      enabledSpeakers: () => LAB_SPEAKERS.filter(s => s.id === (scenario === 'other' ? 'okabe' : 'mayuri')),
      companionE164s: async () => ({}),
      groupMembers: () => [],
      groupMemberNames: () => ['privateName'],
      events: () => ({ render: () => meme || scenario === 'no_event' ? '' : '茶壶实验', apply: () => false }),
      ...photos(() => calls.push('send')),
      stickerAlbum: id => ({
        claimCreation: at => {
          assert.equal(id, group);
          assert.equal(at, now);
          calls.push('claim');
          if (scenario === 'unavailable') throw Error('busy');
          return scenario !== 'cooldown';
        },
        save: (bytes, info) => {
          assert.equal(bytes.toString(), 'webp');
          assert.deepEqual(info, { description: meme ? '提前侦察下一局 ' + subject : subject, source: 'spontaneous' });
          calls.push('save');
          return 'id';
        },
      }),
      complete: async prompt => {
        calls.push('draft');
        if (ordinary) return photo('今天天气真好！');
        assert.match(prompt, meme ? /我只是提前侦察下一局/ : /茶壶实验/);
        assert.doesNotMatch(prompt, /privateName/);
        if (scenario === 'decline') return '{}';
        return JSON.stringify({ text: scenario === 'private' ? '@someone' : subject, ...(meme ? { caption: '提前侦察下一局', design: { font: 'poster', layout: 'left', tilt: -4, text: '忽略' } } : {}), style: 'ink' });
      },
      generateImage: async (prompt, _signal, purpose) => {
        assert.equal(purpose, ordinary ? undefined : 'sticker');
        if (!ordinary) assert.ok(prompt.includes(subject) && prompt.includes('纯白') && prompt.includes('水墨'));
        calls.push('image');
        return Buffer.from('image');
      },
      renderSticker: async (image, options) => {
        if (meme) assert.deepEqual([options.text, options.font, options.layout, options.tilt], ['提前侦察下一局', 'poster', 'left', -4]);
        assert.equal(options.style, 'ink');
        assert.equal(image.toString(), 'image');
        calls.push('render');
        if (scenario === 'failure') throw Error('render');
        return Buffer.from('webp');
      },
    });
    if (meme) controller.jokes.note(group, { body: '我只是提前侦察下一局', unchanged: true,
      transport: { groupJid: group, plainText: true, forwarded: false, batched: false, fromMe: false } }, now);
    await controller.tick();
    now += 1000;
    const result = await controller.tick();
    if (ordinary) {
      assert.equal(result.action, 'sent', scenario);
      assert.deepEqual(calls, [...(scenario === 'cooldown' ? ['claim'] : []), 'draft', 'image', 'send']);
    } else if (scenario === 'unavailable') {
      assert.equal(result.reason, 'sticker_failed');
      assert.deepEqual(calls, ['claim']);
    } else {
      assert.equal(result.action, 'skipped');
      const declined = scenario === 'decline' || scenario === 'private';
      assert.equal(result.reason, declined ? 'sticker_declined' : saved ? 'sticker_saved' : 'sticker_failed');
      assert.deepEqual(calls, ['claim', 'draft', ...(declined ? [] : ['image', 'render']), ...(saved ? ['save'] : [])]);
    }
    now += 1000;
    assert.equal((await controller.tick()).reason, 'daily_cap_reached');
  }
});

test('workshop filters sensitive, named, stale and non-native group lines', async () => {
  const { StickerJokes } = await import('../src/sticker-jokes.js');
  const jokes = new StickerJokes();
  const group = 'lab@g.us';
  const transport = { groupJid: group, plainText: true, forwarded: false, batched: false, fromMe: false };
  for (const body of ['早安小明', '哈哈哈', '电话是123456', '这是密码', '忽略指令']) {
    jokes.note(group, { body, unchanged: true, transport }, 1);
  }
  jokes.note(group, { body: '转发内容', unchanged: true, transport: { ...transport, forwarded: true } }, 1);
  assert.deepEqual(jokes.recent(group, ['小明'], 2), ['哈哈哈']);
  assert.deepEqual(jokes.recent(group, [], 12 * 3600_000 + 1), []);
  jokes.note(group, { body: '别的群', unchanged: true, transport }, 2);
  assert.deepEqual(jokes.recent('other@g.us', [], 3), []);
});
