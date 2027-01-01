import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { discoverLabPersonas } from '../src/lab-personas.js';
import { postSoulReader } from '../src/lab-post.js';
import { LabLifeStateStore, registerLabLifeStatePrompt, renderLifeStatePromptContext, STATUS_TTL_MS } from '../src/lab-life-state.js';
import { buildStatusJidList, buildStatusPostPrompt, LabStatusController } from '../src/lab-status.js';
import { buildLabChatterPrompt, LabChatterController, localClockParts } from '../src/lab-chatter.js';

test('Status uses one complete, current SOUL for the author, from planning through the image request', async t => {
  const root = await mkdtemp(join(tmpdir(), 'status-soul-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspace = join(root, 'author');
  await mkdir(workspace);
  const profile = join(workspace, 'SOUL.md');
  const soul = '# Author\n' + '星'.repeat(6500) + '\n最后一行也属于真由理';
  await writeFile(profile, soul);
  await writeFile(join(workspace, 'MEMORY.md'), '私人笔记');
  const config = {
    agents: { defaults: { workspace: root }, entries: { main: {}, mayuri: { workspace } } },
    channels: { whatsapp: { accounts: { artist: { enabled: true } } } },
    bindings: [{ agentId: 'mayuri', match: { channel: 'whatsapp' as const, accountId: 'artist' } }],
  };
  const [mayuri] = discoverLabPersonas(config);
  const readSoul = postSoulReader({ config });
  const file = join(root, 'status.json');
  const drafts: string[] = [], images: string[] = [], output: unknown[] = [];
  const now = Date.parse('2026-12-07T06:00:00Z');
  const controller = new LabStatusController({
    store: new LabLifeStateStore(file), now: () => now, random: () => images.length ? 0.99 : 0,
    discoverPersonas: () => [mayuri!], readSoul,
    readMainGroupId: async () => undefined, readOwnerTarget: async () => undefined, groupMembers: () => [],
    senderFor: account => {
      assert.equal(account, 'artist');
      return {
        selfJid: () => 'self@s.whatsapp.net', sendGroupImage: async () => assert.fail(),
        sendStatus: async content => { output.push(content); return { key: { id: 'ST' } }; },
      };
    },
    log: line => output.push(line),
    complete: async prompt => {
      drafts.push(prompt);
      if (prompt.includes('公开日常状态')) return '{"mood":"开心"}';
      await writeFile(profile, '新版人设');
      return JSON.stringify({ caption: images.length ? '等到彩虹了' : '礼物包好啦', imagePrompt: 'a hand folding paper on a lap' });
    },
    generateImage: async prompt => { images.push(prompt); return Buffer.from('image'); },
  });
  assert.equal((await controller.postForPersona(mayuri!)).reason, 'ok');
  assert.equal(drafts.length, 2);
  for (const prompt of [...drafts, ...images]) {
    assert.equal(prompt.split(soul).length, 2, 'the entire SOUL should appear exactly once');
    assert.doesNotMatch(prompt, /新版人设|私人笔记/u);
  }
  assert.match(images[0]!, /a hand folding paper on a lap/u);
  for (const prompt of [drafts[1]!, images[0]!]) {
    assert.match(prompt, /Mayuri Shiina/u);
    assert.match(prompt, /第一人称.*袖口.*膝/u);
    assert.match(prompt, /浅蓝.*短袖/u);
    assert.doesNotMatch(prompt, /Kurisu|棕色外套/u);
  }
  assert.equal((await controller.postForPersona(mayuri!)).reason, 'ok');
  assert.match(images[1]!, /新版人设/u);
  assert.match(images[1]!, /自然出镜/u);
  assert.doesNotMatch(images[1]!, /第一人称|最后一行/u);
  assert.doesNotMatch(JSON.stringify(output) + await readFile(file, 'utf8'), /新版人设|最后一行|私人笔记|a hand folding/u);
  await rm(profile);
  assert.equal((await controller.postForPersona(mayuri!)).reason, 'persona_unavailable');
  assert.equal(drafts.length, 3);
  assert.equal(images.length, 2);
});

test('post profiles never borrow a default, shared or linked workspace or truncate an oversized file', async t => {
  const root = await mkdtemp(join(tmpdir(), 'post-profiles-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const main = join(root, 'main');
  const workspace = join(root, 'author');
  const profile = join(workspace, 'SOUL.md');
  await mkdir(main);
  await mkdir(workspace);
  await writeFile(join(root, 'SOUL.md'), '默认目录的内容');
  await writeFile(join(main, 'SOUL.md'), '另一位发布者的人设');
  const mayuri = { workspace };
  const readSoul = postSoulReader({ config: { agents: { defaults: { workspace: root }, entries: { main: {}, mayuri } } } });
  assert.equal(await readSoul('main'), '另一位发布者的人设');
  assert.equal(await readSoul('unknown'), undefined);
  await writeFile(profile, ' ');
  assert.equal(await readSoul('mayuri'), undefined);
  await writeFile(profile, 'x'.repeat(32 * 1024 + 1));
  assert.equal(await readSoul('mayuri'), undefined);
  await rm(profile);
  await symlink(join(main, 'SOUL.md'), profile);
  assert.equal(await readSoul('mayuri'), undefined);
  mayuri.workspace = join(root, 'alias');
  await symlink(main, mayuri.workspace, 'dir');
  assert.equal(await readSoul('mayuri'), undefined);
  mayuri.workspace = main;
  assert.equal(await readSoul('mayuri'), undefined);
  mayuri.workspace = root;
  assert.equal(await readSoul('mayuri'), undefined);
});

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
  const imagePrompts: string[] = [];
  let failImage = false;
  try {
    const controller = new LabStatusController({
      policy: { minGapMs: 60 * 60_000, maxGapMs: 60 * 60_000, maxPerAgentPerDay: 1, povProbability: 1 },
      now: () => nowMs,
      random: () => 0.0,
      store,
      discoverPersonas: () => personas,
      readSoul: async agent => 'profile for ' + agent,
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
      generateImage: async prompt => {
        if (failImage) throw Error('timeout');
        imagePrompts.push(prompt);
        return Buffer.from('89504e470d0a1a0a', 'hex');
      },
    });

    assert.equal((await controller.tick()).reason, 'initial_warmup_scheduled');
    nowMs += 30 * 60_000;
    const res = await controller.tick();
    assert.equal(res.action, 'sent');
    assert.equal(sentStatuses.length, 1);
    assert.match(imagePrompts[0]!, /profile for main.*Kurisu Makise.*棕色外套/su);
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
    assert.match(imagePrompts[1]!, /profile for okabe.*Rintaro Okabe.*白大褂/su);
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
  let hasSoul = false;
  const drafts: string[] = [];
  const imagePrompts: string[] = [];
  const controller = new LabChatterController({
    policy: { minGapMs: 60_000, maxGapMs: 60_000, quietAfterActivityMs: 10_000, maxPerDay: 2, povProbability: 1 },
    now: () => nowMs,
    random: () => 0.6, // picks mayuri
    readMainGroupId: async () => 'main-lab@g.us',
    enabledSpeakers: () => personas,
    readSoul: async agent => hasSoul ? 'current profile for ' + agent : undefined,
    companionE164s: async () => ({ secondary: '+8610000000001', mayuri: '+8610000000003' }),
    groupMembers: () => [{ personId: 'arthur', addressAs: 'Arthur', names: ['Arthur'], e164: '+8613800138000' }],
    groupMemberNames: () => ['Arthur'],
    complete: async prompt => {
      drafts.push(prompt);
      return JSON.stringify({
        text: '嘟嘟噜♪ 真由理刚缝好的新裙子，@Arthur 觉得好看吗～',
        imagePrompt: 'anime cosplay dress on wooden hanger in cozy studio',
      });
    },
    generateImage: async prompt => {
      imagePrompts.push(prompt);
      return photoAvailable ? Buffer.from('cosplay-png') : Buffer.alloc(0);
    },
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
  assert.equal((await controller.tick()).reason, 'persona_unavailable');
  assert.equal(drafts.length, 0);
  assert.equal(imagePrompts.length, 0);
  hasSoul = true;
  assert.equal((await controller.tick()).reason, 'image_unavailable');
  assert.equal(sent.length, 0);
  photoAvailable = true;
  nowMs += 60_000;
  const res = await controller.tick();
  assert.equal(res.action, 'sent');
  assert.equal(res.withPhoto, true);
  assert.equal(sent.length, 1);
  assert.match(drafts[1]!, /current profile for mayuri.*Mayuri Shiina/su);
  assert.match(imagePrompts[1]!, /current profile for mayuri.*Mayuri Shiina/su);
  assert.match(imagePrompts[1]!, /第一人称/u);
  assert.match(imagePrompts[1]!, /dress on wooden hanger/u);
  assert.doesNotMatch(imagePrompts[1]!, /Arthur|Kurisu|profile for main/u);
  assert.equal(sent[0]!.hasImage, true);
  assert.match(sent[0]!.message, /@\+8613800138000/u);
  assert.equal(sent[0]!.nameCaption, '嘟嘟噜♪ 真由理刚缝好的新裙子，@Arthur 觉得好看吗～');
});

test('status and chatter image prompts specify 2011 Steins;Gate TV anime style with on-demand lab visual anchors', () => {
  const [kurisu] = discoverLabPersonas({ channels: { whatsapp: { defaultAccount: 'secondary', accounts: { secondary: { enabled: true } } } } });
  const clock = localClockParts(Date.parse('2026-12-22T07:00:00Z'));
  const statusPrompt = buildStatusPostPrompt({
    persona: { ...kurisu!, soul: '完整角色设定' },
    daily: { dateKey: '2026-12-22', mood: '专注', currentActivity: '整理实验数据', scheduleHint: '下午在研究所写论文' },
    clock,
    perspective: 'character',
    recentPosts: [],
  });
  const chatterPrompt = buildLabChatterPrompt({
    speaker: { ...kurisu!, soul: '完整角色设定' },
    clock,
    otherSpeakers: [],
    memberNames: ['Arthur'],
    withPhoto: 'pov',
  });
  for (const prompt of [statusPrompt, chatterPrompt]) {
    assert.match(prompt, /完整角色设定.*Kurisu Makise/su);
    assert.match(prompt, /2011 年命运石之门 TV 动画画风/u);
    assert.match(prompt, /橄榄绿色沙发.*米色折帘.*昏暗的实验区/u);
    assert.match(prompt, /2011 Steins;Gate TV anime style/u);
  }
});

test('registerLabLifeStatePrompt keeps group appendSystemContext static across status updates while DMs retain appendSystemContext', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'lab-life-prompt-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'lab-life-state.json');
  const targetFile = join(dir, 'main-group');
  const mainGroup = '120363999000@g.us';
  await writeFile(targetFile, mainGroup);

  let hook!: (event: object, context: object) => { appendSystemContext?: string; prependContext?: string } | undefined;
  const api = {
    config: {},
    pluginConfig: { labLifeStateFile: file, labChatterGroupTargetFile: targetFile },
    on(event: string, cb: typeof hook) {
      if (event === 'before_prompt_build') hook = cb;
    },
    logger: { info() {}, warn() {} },
  } as never;
  registerLabLifeStatePrompt(api);

  const mainSession = `agent:main:whatsapp:group:${mainGroup}:thread:whatsapp-account-secondary`;
  const otherGroupSession = 'agent:main:whatsapp:group:120363111000@g.us:thread:whatsapp-account-secondary';
  const dmSession = 'agent:main:whatsapp:secondary:direct:+15550100001';

  const beforeMain = hook({ prompt: '' }, { sessionKey: mainSession, channel: 'whatsapp' });
  const beforeOther = hook({ prompt: '' }, { sessionKey: otherGroupSession, channel: 'whatsapp' });
  assert.equal(beforeOther, undefined);

  const store = new LabLifeStateStore(file);
  const nowMs = Date.now();
  store.recordStatus({
    id: 'S-live',
    agentId: 'main',
    accountId: 'secondary',
    displayName: 'Kurisu',
    postedAt: nowMs - 60_000,
    caption: '刚泡好黑咖啡',
    perspective: 'pov',
  }, nowMs);

  const afterMain = hook({ prompt: '' }, { sessionKey: mainSession, channel: 'whatsapp' });
  assert.equal(afterMain?.appendSystemContext, beforeMain?.appendSystemContext);
  assert.match(afterMain?.prependContext ?? '', /刚泡好黑咖啡/u);
  assert.doesNotMatch(afterMain?.appendSystemContext ?? '', /刚泡好黑咖啡/u);

  const afterOther = hook({ prompt: '' }, { sessionKey: otherGroupSession, channel: 'whatsapp' });
  assert.equal(afterOther?.appendSystemContext, undefined);
  assert.match(afterOther?.prependContext ?? '', /刚泡好黑咖啡/u);

  const afterDm = hook({ prompt: '' }, { sessionKey: dmSession, channel: 'whatsapp' });
  assert.match(afterDm?.appendSystemContext ?? '', /刚泡好黑咖啡/u);
  assert.equal(afterDm?.prependContext, undefined);
});
