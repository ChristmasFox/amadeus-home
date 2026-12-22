import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { discoverLabPersonas } from '../src/lab-personas.js';
import { LabLifeStateStore, renderLifeStatePromptContext, STATUS_TTL_MS } from '../src/lab-life-state.js';
import { buildStatusJidList, buildStatusPostPrompt, LabStatusController } from '../src/lab-status.js';
import { buildLabChatterPrompt, LabChatterController, localClockParts } from '../src/lab-chatter.js';

test('discoverLabPersonas automatically picks up built-in and future WhatsApp agents from OpenClaw config', () => {
  const personas = discoverLabPersonas({
    channels: {
      whatsapp: {
        defaultAccount: 'secondary',
        accounts: {
          secondary: { enabled: true },
          okabe: { enabled: true },
          mayuri: { enabled: true },
          daru: { enabled: true },
          disabled_agent: { enabled: false },
        },
      },
    },
    bindings: [
      { agentId: 'okabe', match: { channel: 'whatsapp', accountId: 'okabe' } },
      { agentId: 'mayuri', match: { channel: 'whatsapp', accountId: 'mayuri' } },
      { agentId: 'daru', match: { channel: 'whatsapp', accountId: 'daru' } },
    ],
    agents: {
      entries: {
        daru: { name: 'Daru', identity: { name: 'Daru' } },
      },
    },
  });
  assert.deepEqual(personas.map((p) => p.id), ['kurisu', 'okabe', 'mayuri', 'daru']);
  const daru = personas.find((p) => p.id === 'daru')!;
  assert.equal(daru.accountId, 'daru');
  assert.equal(daru.agentId, 'daru');
  assert.equal(daru.mentionTag, '@Daru');
});

test('life context filters daily state by agent and local date', () => {
  const nowMs = Date.parse('2026-12-07T15:59:00Z');
  const input = { agentId: 'main', isGroup: false, nowMs };
  const state = {
    version: 1 as const,
    daily: { main: { dateKey: '2026-12-07', mood: '开心', currentActivity: '看书', scheduleHint: '' } },
    statuses: [],
  };
  assert.equal(renderLifeStatePromptContext({ ...input, state: { ...state, daily: {} } }), undefined);
  assert.equal(renderLifeStatePromptContext({ ...input, state, agentId: 'okabe' }), undefined);
  assert.match(renderLifeStatePromptContext({ ...input, state }) ?? '', /今日心情：开心/u);
  assert.equal(renderLifeStatePromptContext({ ...input, state, nowMs: nowMs + 60_000 }), undefined);
});

test('LabLifeStateStore persists daily state and 24h Status history, and injects own/peer context cleanly', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'lab-life-'));
  const file = join(dir, 'lab-life-state.json');
  const nowMs = Date.parse('2026-12-07T09:00:00Z'); // 17:00 Asia/Shanghai
  try {
    const store = new LabLifeStateStore(file);
    store.setDaily('main', { dateKey: '2026-12-07', mood: '有点得意', currentActivity: '复现海马体论文', scheduleHint: '下午写代码' }, nowMs);
    store.recordStatus({
      id: 'S1',
      agentId: 'main',
      accountId: 'secondary',
      displayName: 'Kurisu',
      postedAt: nowMs - 30 * 60_000,
      caption: '下午的实验室意外地安静',
      imageSummary: '秋叶原实验室桌面和黑咖啡',
      perspective: 'pov',
    }, nowMs);
    store.recordStatus({
      id: 'S2',
      agentId: 'okabe',
      accountId: 'okabe',
      displayName: 'Okabe',
      postedAt: nowMs - 10 * 60_000,
      caption: '机关的阴谋开始了',
      perspective: 'character',
    }, nowMs);
    // Expired (> 24h) status should be pruned on read.
    store.recordStatus({
      id: 'OLD',
      agentId: 'main',
      accountId: 'secondary',
      displayName: 'Kurisu',
      postedAt: nowMs - STATUS_TTL_MS - 60_000,
      caption: '昨天的旧动态',
      perspective: 'text',
    }, nowMs);

    const dmContext = renderLifeStatePromptContext({ agentId: 'main', isGroup: false, state: store.read(nowMs), nowMs });
    assert.ok(dmContext);
    assert.match(dmContext, /复现海马体论文/u);
    assert.match(dmContext, /下午的实验室意外地安静/u);
    assert.match(dmContext, /秋叶原实验室桌面和黑咖啡/u);
    assert.doesNotMatch(dmContext, /昨天的旧动态/u);
    assert.doesNotMatch(dmContext, /机关的阴谋开始了/u, 'DM context only includes own statuses');

    const statusOnly = renderLifeStatePromptContext({ agentId: 'okabe', isGroup: false, state: store.read(nowMs), nowMs });
    assert.match(statusOnly ?? '', /\[16:50\] 「机关的阴谋开始了」/u);

    const groupContext = renderLifeStatePromptContext({ agentId: 'main', isGroup: true, state: store.read(nowMs), nowMs });
    assert.ok(groupContext);
    assert.match(groupContext, /机关的阴谋开始了/u, 'group context includes recent peer statuses');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('LabStatusController posts image Status to verified main-group audience and records it for prompt awareness', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'lab-status-'));
  const store = new LabLifeStateStore(join(dir, 'life.json'));
  let nowMs = Date.parse('2026-12-07T06:00:00Z'); // 14:00 Asia/Shanghai
  const sentStatuses: Array<{ accountId: string; content: Record<string, unknown>; jids: string[] }> = [];
  const personas = discoverLabPersonas({
    channels: { whatsapp: { defaultAccount: 'secondary', accounts: { secondary: { enabled: true }, okabe: { enabled: true }, mayuri: { enabled: true } } } },
    bindings: [
      { agentId: 'okabe', match: { channel: 'whatsapp', accountId: 'okabe' } },
      { agentId: 'mayuri', match: { channel: 'whatsapp', accountId: 'mayuri' } },
    ],
  });
  const postPrompts: string[] = [];
  let failImage = false;
  try {
    const controller = new LabStatusController({
      policy: { minGapMs: 60 * 60_000, maxGapMs: 60 * 60_000, maxPerAgentPerDay: 1, povProbability: 1 },
      now: () => nowMs,
      random: () => 0.0,
      store,
      discoverPersonas: () => personas,
      readMainGroupId: async () => 'main-lab@g.us',
      readOwnerTarget: async () => 'whatsapp:+8613800138000',
      groupMembers: () => [{ personId: 'arthur', addressAs: 'Arthur', names: ['Arthur'], e164: '+8613800138000' }],
      senderFor: (accountId) => ({
        selfJid: () => `${accountId === 'secondary' ? '8610000000001' : '8610000000002'}@s.whatsapp.net`,
        sendStatus: async (content, jids) => {
          sentStatuses.push({ accountId, content, jids });
          return { key: { id: `ST_${sentStatuses.length}` } };
        },
        sendGroupImage: async () => ({ key: { id: 'IMG1' } }),
      }),
      complete: async (prompt) => {
        if (prompt.includes('公开日常状态')) {
          return JSON.stringify({ mood: '专注', currentActivity: '整理实验数据', scheduleHint: '下午写报告' });
        }
        postPrompts.push(prompt);
        return postPrompts.length === 1
          ? JSON.stringify({ caption: '这张唱片只有背面合我口味', imageSummary: '试听机上没贴标签的唱片', imagePrompt: 'anime record shop listening booth' })
          : JSON.stringify({ caption: '折得最歪的那架飞赢了', imageSummary: '落在书架顶层的纸飞机', imagePrompt: 'anime paper plane on top shelf' });
      },
      generateImage: async () => { if (failImage) throw Error('timeout'); return Buffer.from('89504e470d0a1a0a', 'hex'); },
    });

    assert.equal((await controller.tick()).reason, 'initial_warmup_scheduled');
    nowMs += 30 * 60_000;
    const res = await controller.tick();
    assert.equal(res.action, 'sent');
    assert.equal(sentStatuses.length, 1);
    assert.ok(Buffer.isBuffer(sentStatuses[0]!.content.image));
    assert.equal(sentStatuses[0]!.content.caption, '这张唱片只有背面合我口味');
    assert.deepEqual(
      buildStatusJidList({ members: [{ personId: 'p1', addressAs: 'A', names: ['A'], e164: '+8613800138000' }], ownerTarget: 'whatsapp:+8613800138000', selfJid: '8610000000001@s.whatsapp.net' }),
      ['8613800138000@s.whatsapp.net', '8610000000001@s.whatsapp.net'],
    );
    const saved = store.recentStatuses(nowMs);
    assert.equal(saved.length, 1);
    assert.ok(saved[0]!.photo?.key);
    assert.equal(saved[0]!.caption, '这张唱片只有背面合我口味');
    assert.equal(saved[0]!.imageSummary, '试听机上没贴标签的唱片');
    assert.match(postPrompts[0]!, /想说什么、怎么说都由你/u);
    assert.doesNotMatch(postPrompts[0]!, /虚构日常的灵感|旧唱片店允许试听/u);

    nowMs += 25 * 60 * 60_000;
    assert.deepEqual(store.recentStatuses(nowMs), []);
    assert.equal((await controller.tick()).agentId, 'okabe');
    assert.equal(sentStatuses.length, 2);
    const secondPrompt = postPrompts[1]!;
    assert.match(secondPrompt, /试听机上没贴标签的唱片/u);
    assert.doesNotMatch(secondPrompt, /旧唱片店允许试听/u);
    failImage = true;
    nowMs += 8 * 24 * 60 * 60_000;
    assert.equal((await controller.postForPersona(personas[0]!)).reason, 'image_unavailable');
    assert.equal(sentStatuses.length, 2);
    assert.equal(store.recentStatuses(nowMs).length, 0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('LabChatterController attaches generated photo on every successful send', async () => {
  let nowMs = Date.parse('2026-12-07T06:00:00Z');
  const sent: Array<{ message: string; hasImage: boolean; nameCaption: string | undefined }> = [];
  const personas = discoverLabPersonas({
    channels: { whatsapp: { defaultAccount: 'secondary', accounts: { secondary: { enabled: true }, mayuri: { enabled: true } } } },
    bindings: [{ agentId: 'mayuri', match: { channel: 'whatsapp', accountId: 'mayuri' } }],
  });
  let photoAvailable = false;
  const controller = new LabChatterController({
    policy: { minGapMs: 60_000, maxGapMs: 60_000, quietAfterActivityMs: 10_000, maxPerDay: 2, povProbability: 1 },
    now: () => nowMs,
    random: () => 0.6, // picks mayuri
    readMainGroupId: async () => 'main-lab@g.us',
    enabledSpeakers: () => personas,
    companionE164s: async () => ({ secondary: '+8610000000001', mayuri: '+8610000000003' }),
    groupMembers: () => [{ personId: 'arthur', addressAs: 'Arthur', names: ['Arthur'], e164: '+8613800138000' }],
    groupMemberNames: () => ['Arthur'],
    complete: async () => JSON.stringify({
      text: '嘟嘟噜♪ 真由理刚缝好的新裙子，@Arthur 觉得好看吗～',
      imagePrompt: 'anime cosplay dress on wooden hanger in cozy studio',
    }),
    generateImage: async () => photoAvailable ? Buffer.from('cosplay-png') : Buffer.alloc(0),
    directSenderFor: () => ({
      selfJid: () => '8610000000003@s.whatsapp.net',
      sendStatus: async () => undefined,
      sendGroupImage: async (_group, image, message = '', nameCaption) => {
        sent.push({ message, hasImage: Boolean(image), nameCaption });
        return { key: { id: 'GIMG1' } };
      },
    }),
  });

  await controller.tick(); // warmup
  nowMs += 60_000;
  assert.equal((await controller.tick()).reason, 'image_unavailable');
  assert.equal(sent.length, 0);
  photoAvailable = true;
  nowMs += 60_000;
  const res = await controller.tick();
  assert.equal(res.action, 'sent');
  assert.equal(res.withPhoto, true);
  assert.equal(sent.length, 1);
  assert.equal(sent[0]!.hasImage, true);
  assert.match(sent[0]!.message, /@\+8613800138000/u);
  assert.equal(sent[0]!.nameCaption, '嘟嘟噜♪ 真由理刚缝好的新裙子，@Arthur 觉得好看吗～');
});

test('status and chatter image prompts specify 2011 Steins;Gate TV anime style with on-demand lab visual anchors', () => {
  const [kurisu] = discoverLabPersonas({ channels: { whatsapp: { defaultAccount: 'secondary', accounts: { secondary: { enabled: true } } } } });
  const clock = localClockParts(Date.parse('2026-12-22T07:00:00Z'));
  const statusPrompt = buildStatusPostPrompt({
    persona: kurisu!,
    daily: { dayKey: '2026-12-22', mood: '专注', currentActivity: '整理实验数据', plannedPosts: 2, updatedAt: Date.now() },
    clock,
    perspective: 'character',
    recentPosts: [],
  });
  const chatterPrompt = buildLabChatterPrompt({
    speaker: kurisu!,
    clock,
    otherSpeakers: [],
    memberNames: ['Arthur'],
    withPhoto: 'pov',
  });
  for (const prompt of [statusPrompt, chatterPrompt]) {
    assert.match(prompt, /2011 年命运石之门 TV 动画画风/u);
    assert.match(prompt, /橄榄绿色沙发.*米色折帘.*昏暗的实验区/u);
    assert.match(prompt, /2011 Steins;Gate TV anime style/u);
  }
});
