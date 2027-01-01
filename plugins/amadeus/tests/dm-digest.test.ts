import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rename, rm, stat, mkdir, writeFile, readdir, utimes, symlink, link } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { DIGEST_HEADER, DIGEST_MAX_CHARS, SESSION_DIGEST_HEADER, buildDigestPrompt, buildTranscript, capDigest, digestPath, isOwnerDirectSession, nineRouterCompleter, ownerDigits, ownerLookups, registerDmDigest, readDigest, renderDigestContext, sessionDigestFile, updateDigest, validateDigest, type Completer, type DigestDependencies } from '../src/dm-digest.js';
import { rememberFact, SECTION_START, SECTION_END } from '../src/memory-store.js';
import { groupMemoryRelativePath } from '../src/remember.js';
import { OWNER_DM_MODEL } from '../src/thinking-level.js';

const OWNER = '15550100123';
const DM = 'agent:main:whatsapp:secondary:direct:+15550100123';
const OTHER_DM = 'agent:main:whatsapp:secondary:direct:+15550100999';
const GROUP = 'agent:main:whatsapp:secondary:group:120363000000000000@g.us';
const messages = [
  { role: 'user', content: '最近在调试家里的 NAS，硬盘总是休眠失败。' },
  { role: 'assistant', content: [{ type: 'text', text: '先看看休眠策略和 SMART 状态。' }] },
  { role: 'toolResult', content: '不应该进入摘要' },
];
const good = '- (2026-10-31) 在排查 NAS 硬盘休眠失败\n- (2026-10-30) 想换一个更安静的机箱';

async function workspace(): Promise<string> { return mkdtemp(join(tmpdir(), 'amadeus-digest-')); }
function setup(dir: string, complete: (prompt: string) => Promise<string>, logs: string[] = [], config: unknown = {}, dependencies: Omit<DigestDependencies, 'complete'> = {}) {
  const hooks = new Map<string, (...args: any[]) => any>();
  registerDmDigest({
    logger: { info: (m: string) => logs.push(m), warn: (m: string) => logs.push(m), error() {}, debug() {} },
    on: (name: string, handler: never) => hooks.set(name, handler),
    config,
  } as never, { complete, ownerDigits: async () => OWNER, ownerDigitsSync: () => OWNER, ...dependencies });
  return hooks;
}
async function stampedBody(path: string): Promise<string> {
  const text = await readFile(path, 'utf8');
  assert.match(text, /^<!-- amadeus-digest:v1 0(?:,0)? [a-f0-9]{64} -->\n/u);
  return text.slice(text.indexOf('\n') + 1);
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 250));

test('automatic compaction with only a session key writes to the matching configured workspace', async (t) => {
  const dir = await workspace();
  t.after(() => rm(dir, { recursive: true, force: true }));
  const main = join(dir, 'main');
  const other = join(dir, 'okabe');
  const logs: string[] = [];
  const hooks = setup(dir, async () => good, logs, { agents: {
    ownership: 'explicit', defaults: { workspace: dir }, entries: { main: {}, okabe: { workspace: other } },
  } });
  const compact = hooks.get('before_compaction')!;
  const group = 'agent:main:whatsapp:group:fixture@g.us:thread:whatsapp-account-secondary';
  const alternate = DM.replace('agent:main:', 'agent:okabe:');
  for (const sessionKey of [group, OTHER_DM, alternate]) {
    compact({ messageCount: messages.length, messages }, { sessionKey });
  }
  await t.waitFor(() => assert.equal(logs.filter((entry) => entry.endsWith('updated')).length, 3));
  for (const key of [group, OTHER_DM]) {
    assert.equal(await stampedBody(sessionDigestFile(main, key, false)), `${good}\n`);
  }
  assert.equal(await stampedBody(digestPath(other)), `${good}\n`);
  await assert.rejects(readFile(sessionDigestFile(dir, group, false)), { code: 'ENOENT' });
  await assert.rejects(readFile(digestPath(main)), { code: 'ENOENT' });
});

test('only compaction may infer the workspace and only from unambiguous matching configuration', async (t) => {
  const dir = await workspace();
  t.after(() => rm(dir, { recursive: true, force: true }));
  let calls = 0;
  const complete = async () => { calls++; return good; };
  const main = join(dir, 'main');
  const other = join(dir, 'okabe');
  const hooks = setup(dir, complete, [], { agents: {
    defaults: { workspace: dir }, entries: {
      main: { workspace: main }, okabe: { workspace: other }, shared: { workspace: dir },
      first: { workspace: join(dir, 'common') }, second: { workspace: join(dir, 'common') },
    },
  } });
  const compact = hooks.get('before_compaction')!;
  for (const sessionKey of ['whatsapp:group:fixture', 'agent:missing:whatsapp:group:fixture', 'agent:shared:whatsapp:group:fixture', 'agent:first:whatsapp:group:fixture']) {
    compact({ messages }, { sessionKey });
  }
  compact({}, { sessionKey: GROUP });
  compact({ messages }, { sessionKey: GROUP, workspaceDir: dir });
  compact({ messages }, { sessionKey: GROUP.replace('agent:main:', 'agent:okabe:'), workspaceDir: main });
  setup(dir, complete).get('before_compaction')!({ messages }, { sessionKey: GROUP });
  hooks.get('before_reset')!({ messages }, { sessionKey: GROUP });
  hooks.get('agent_end')!({ success: true, messages }, { sessionKey: GROUP });
  await settle();
  assert.equal(calls, 0);
  assert.deepEqual(await readdir(dir), []);
  compact({ messages }, { sessionKey: GROUP });
  await t.waitFor(async () => assert.equal(await stampedBody(sessionDigestFile(main, GROUP, false)), `${good}\n`));
  setup(dir, complete).get('before_compaction')!({ messages }, { sessionKey: GROUP, workspaceDir: dir });
  await t.waitFor(async () => assert.equal(await stampedBody(sessionDigestFile(dir, GROUP, false)), `${good}\n`));
});

test('a short turn does not consume the refresh window, and a warm turn skips the owner lookup', async (t) => {
  const workspaceDir = await workspace();
  t.after(() => rm(workspaceDir, { recursive: true, force: true }));
  const logs: string[] = [];
  let lookups = 0;
  let calls = 0;
  const hooks = setup(workspaceDir, async () => { calls++; return good; }, logs, {}, {
    ownerDigits: async () => { lookups++; return OWNER; },
  });
  const end = hooks.get('agent_end')!;
  const context = { sessionKey: DM, workspaceDir };
  const initial = lookups;
  end({ success: true, messages: [{ role: 'user', content: 'hi' }] }, context);
  assert.equal(lookups, initial);
  end({ success: true, messages }, context);
  await t.waitFor(() => assert.ok(logs.some((entry) => entry.endsWith('updated'))));
  assert.equal(await stampedBody(digestPath(workspaceDir)), `${good}\n`);
  const warmed = lookups;
  for (let i = 0; i < 10; i++) end({ success: true, messages }, context);
  assert.equal(lookups, warmed);
  assert.equal(calls, 1);
});

test('a reset during refresh returns immediately and merges the new transcript after the pending write', async (t) => {
  const workspaceDir = await workspace();
  t.after(() => rm(workspaceDir, { recursive: true, force: true }));
  const logs: string[] = [];
  const prompts: string[] = [];
  let finish!: (text: string) => void;
  const slow = new Promise<string>((resolve) => { finish = resolve; });
  const hooks = setup(workspaceDir, async (prompt) => {
    prompts.push(prompt);
    return prompts.length === 1 ? slow : '- 已确定下周迁移';
  }, logs);
  const context = { sessionKey: GROUP, workspaceDir };
  hooks.get('agent_end')!({ success: true, messages }, context);
  await t.waitFor(() => assert.equal(prompts.length, 1));
  const reset = { messages: [...messages, { role: 'user', content: '时间改到下周迁移' }] };
  for (let i = 0; i < 2; i++) assert.equal(hooks.get('before_reset')!(reset, context), undefined);
  assert.equal(prompts.length, 1);
  finish(good);
  await t.waitFor(() => assert.equal(logs.filter((line) => line.endsWith('updated')).length, 2));
  assert.equal(prompts.length, 2);
  assert.ok(prompts[1]!.includes(good));
  assert.match(prompts[1]!, /时间改到下周迁移/u);
  assert.equal(await stampedBody(sessionDigestFile(workspaceDir, GROUP, false)), '- 已确定下周迁移\n');
});

test('failed digests retry after the compact interval and groups never resolve the owner on refresh', async (t) => {
  const workspaceDir = await workspace();
  t.after(() => rm(workspaceDir, { recursive: true, force: true }));
  let now = Date.now();
  let lookups = 0;
  let calls = 0;
  const logs: string[] = [];
  const hooks = setup(workspaceDir, async () => ++calls === 1 ? 'invalid' : good, logs, {}, {
    now: () => now, ownerDigits: async () => { lookups++; return undefined; },
    ownerDigitsSync: () => { lookups++; return undefined; },
  });
  const send = () => hooks.get('agent_end')!({ success: true, messages }, { sessionKey: GROUP, workspaceDir });
  send();
  await t.waitFor(() => assert.ok(logs.some((line) => line.endsWith('failed'))));
  send();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(calls, 1);
  now += 20 * 60 * 1000;
  send();
  await t.waitFor(() => assert.ok(logs.some((line) => line.endsWith('updated'))));
  hooks.get('before_prompt_build')!({}, { sessionKey: GROUP, workspaceDir });
  assert.equal(lookups, 0);
  assert.equal(calls, 2);
});

test('digest prompt excludes model refusals and safety judgments from the notes', () => {
  const prompt = buildDigestPrompt(undefined, '对话', '2026-11-24');
  for (const phrase of ['助手的拒绝', '露骨程度', '边界', '红线', '模型行为', '直接略去']) assert.ok(prompt.includes(phrase));
});

test('digest completion uses the owner model or explicit override and ignores reasoning', async () => {
  const previousKey = process.env.OPENCLAW_9ROUTER_API_KEY;
  const previousModel = process.env.OPENCLAW_DIGEST_MODEL;
  process.env.OPENCLAW_9ROUTER_API_KEY = 'test-key';
  delete process.env.OPENCLAW_DIGEST_MODEL;
  const requests: any[] = [];
  const fakeFetch: typeof fetch = async (_url, init) => {
    requests.push(JSON.parse(String(init?.body)));
    return new Response(JSON.stringify({ choices: [{ message: { reasoning_content: 'private reasoning', content: '<think>reasoning</think>\n- note' } }] }), { headers: { 'content-type': 'application/json' } });
  };
  try {
    const config = { agents: { defaults: { model: { primary: 'nine_router/arthur-combo' } } } };
    assert.equal(await nineRouterCompleter(config, fakeFetch)('prompt', new AbortController().signal), '- note');
    assert.equal(requests[0].model, OWNER_DM_MODEL);
    assert.equal(requests[0].stream, false);
    assert.equal(Object.hasOwn(requests[0], "temperature"), false);
    process.env.OPENCLAW_DIGEST_MODEL = 'custom-model';
    await nineRouterCompleter(config, fakeFetch)('prompt', new AbortController().signal);
    assert.equal(requests[1].model, 'custom-model');
    assert.equal(requests[1].temperature, 0.2);
    await nineRouterCompleter(config, fakeFetch, {model:'arthur-combo', temperature:0})('prompt', AbortSignal.timeout(1000));
    assert.equal(requests[2].model, 'arthur-combo');
    assert.equal(requests[2].reasoning_effort, 'low');
    assert.equal(Object.hasOwn(requests[2], 'temperature'), false);
    const sseFetch: typeof fetch = async () => new Response('data: {"choices":[{"delta":{"reasoning_content":"hidden","content":"<think>hidden"}}]}\n\ndata: {"choices":[{"delta":{"content":"</think>- note"}}]}\n\ndata: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } });
    assert.equal(await nineRouterCompleter(config, sseFetch)('prompt', new AbortController().signal), '- note');
  } finally {
    if (previousKey === undefined) delete process.env.OPENCLAW_9ROUTER_API_KEY; else process.env.OPENCLAW_9ROUTER_API_KEY = previousKey;
    if (previousModel === undefined) delete process.env.OPENCLAW_DIGEST_MODEL; else process.env.OPENCLAW_DIGEST_MODEL = previousModel;
  }
});

test('transcript keeps only user/assistant text and is bounded', () => {
  const transcript = buildTranscript(messages);
  assert.match(transcript, /用户: 最近在调试/u);
  assert.match(transcript, /助手: 先看看/u);
  assert.doesNotMatch(transcript, /不应该进入/u);
  assert.ok(buildTranscript(Array.from({ length: 500 }, () => ({ role: 'user', content: '很长的内容'.repeat(200) }))).length <= 9000);
});

test('transcript unwraps assistant text only, preserving user JSON and skipping protocol-only turns', () => {
  const wire = JSON.stringify({ version: 2, silent: false, parts: [
    { kind: 'text', text: '收到。[react:👍]' }, { kind: 'text', text: '周日见。' },
  ] });
  const ignored = [
    'NO_REPLY', '[[reply_to_current]] NO_REPLY', '[react:👍]', 'MEDIA:/tmp/fixture',
    '{"version":2,"silent":true,"parts":[]}',
    '{"version":2,"silent":false,"parts":[{"kind":"text","text":"[react:👍]"}]}',
    '{"version":2,"silent":false,"parts":[{"kind":"text","text":"NO_REPLY"}]}',
    '{"version":2,"silent":false,"parts":[{"kind":"text","text":"未完成',
    '{"version":2,"silent":false,"parts":[{"kind":"text","text":"隐藏","assetId":"bad"}]}',
  ];
  assert.equal(buildTranscript([
    { role: 'user', content: wire },
    { role: 'assistant', content: [{ type: 'thinking', thinking: '忽略' }, { type: 'text', text: wire }] },
    ...ignored.map((content) => ({ role: 'assistant', content })),
    { role: 'assistant', content: '普通文字[react:😂]' },
  ]), `用户: ${wire}\n助手: 收到。 周日见。\n助手: 普通文字`);
});

test('transcripts use the same voice preface, subtitle and invalid-reply rules as delivery', () => {
  const subtitle = { kind: 'text', text: '中文：我们赢了！\n\n日本語：私たち、勝ったんだよ！' };
  const voice = { kind: 'voice', speechText: '[holding back tears] 私たち、勝ったんだよ！', emotion: 'sad' };
  const wire = (...parts: unknown[]) => JSON.stringify({ version: 2, silent: false, parts });
  const messages = [
    '可以，我来用语音说一段。\n\n' + wire(voice, subtitle),
    wire({ ...voice, speechText: 1 }, subtitle),
    wire({ ...voice, emotion: 'invalid' }, subtitle),
    wire({ kind: 'text', text: '[[reply_to_current]] 未送达' }),
  ].map((content) => ({ role: 'assistant', content }));
  assert.equal(buildTranscript(messages), '助手: 可以，我来用语音说一段。 中文：我们赢了！ 日本語：私たち、勝ったんだよ！');
});

test('digest validation rejects non-bullets and secret-like lines, and caps size newest-first', () => {
  assert.equal(validateDigest('没有列表'), undefined);
  assert.equal(validateDigest('- (2026-10-31) 密码是 abc'), undefined);
  assert.equal(validateDigest('- (2026-10-31) 联系 +15550100123'), undefined);
  const long = Array.from({ length: 80 }, (_, index) => `- (2026-10-31) 第${index}条${'要'.repeat(40)}`).join('\n');
  const capped = capDigest(long);
  assert.ok(capped.length <= DIGEST_MAX_CHARS);
  assert.ok(capped.split('\n').length <= 30);
  assert.match(capped, /第0条/u);
  assert.doesNotMatch(capped, /第79条/u, 'oldest lines are truncated first');
  assert.ok(renderDigestContext(good).startsWith(DIGEST_HEADER));
});

test('owner direct session detection', () => {
  assert.equal(isOwnerDirectSession(DM, OWNER), true);
  assert.equal(isOwnerDirectSession(OTHER_DM, OWNER), false);
  assert.equal(isOwnerDirectSession(GROUP, OWNER), false);
  assert.equal(isOwnerDirectSession(DM, undefined), false);
});

test('the owner target must contain one WhatsApp phone number', async () => {
  const dir = await workspace();
  const path = join(dir, 'owner');
  const api = { pluginConfig: { ownerTargetFile: path } } as never;
  try {
    for (const value of [OWNER, '+1 (555) 010-0123', '1.555.010.0123', `whatsapp:+${OWNER}@s.whatsapp.net`]) {
      await writeFile(path, value + '\n');
      assert.equal(await ownerDigits(api), OWNER, value);
    }
    for (const value of ['123456', '1234567890123456', '1234567 7654321', '123-4567 765-4321', '1234567\n7654321', '1(5550100123',
      `telegram:${OWNER}`, `${OWNER}@lid`, `other${OWNER}`, `+${OWNER} +1234567`]) {
      await writeFile(path, value);
      assert.equal(await ownerDigits(api), undefined, value);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('both owner lookups follow a secret symlink and reject oversized or missing targets', async (t) => {
  const dir = await workspace();
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'secret');
  const ownerTargetFile = join(dir, 'owner');
  await symlink(path, ownerTargetFile);
  const api = { pluginConfig: { ownerTargetFile } } as never;
  const lookup = ownerLookups(api, {});
  for (const size of [256, 257]) {
    await writeFile(path, OWNER.padStart(size));
    const expected = size === 256 ? OWNER : undefined;
    assert.equal(lookup.getSync(), expected);
    assert.equal(await ownerDigits(api), expected);
  }
  await rm(path);
  assert.equal(lookup.getSync(), undefined);
  assert.equal(await ownerDigits(api), undefined);
});

test('digest is injected only into the owner DM, never groups, other DMs or cron', async () => {
  const dir = await workspace();
  try {
    await mkdir(join(dir, '.amadeus-private'), { recursive: true });
    await writeFile(digestPath(dir), `${good}\n`);
    const hooks = setup(dir, async () => good);
    await settle();
    const inject = (sessionKey: string) => hooks.get('before_prompt_build')!({}, { sessionKey, workspaceDir: dir });
    const owner = inject(DM);
    assert.match(owner.appendSystemContext, /NAS 硬盘休眠/u);
    assert.match(owner.appendSystemContext, /背景笔记，可能已过时，不要复述/u);
    for (const key of [GROUP, OTHER_DM, 'agent:main:cron:1', 'agent:main:subagent:1']) assert.equal(inject(key), undefined, key);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('reset hook writes per-session isolated digests without cross-session leakage', async (t) => {
  const dir = await workspace();
  try {
    const logs: string[] = [];
    const waitForWrites = (count: number) => t.waitFor(
      () => assert.equal(logs.filter(line => line.endsWith(' updated')).length, count),
      { timeout: 10_000 },
    );
    let groupNote = '- (2026-10-31) 群聊约定今晚四排吃鸡';
    const hooks = setup(dir, async (prompt) => (prompt.includes('群聊') ? groupNote : good), logs);
    hooks.get('before_reset')!({ messages: [{ role: 'user', content: '今晚群聊八点钟一起四排吃鸡吗？记得提前上线准备。' }, { role: 'assistant', content: '没问题，八点准时在语音频道集合发车。' }] }, { sessionKey: GROUP, workspaceDir: dir });
    hooks.get('before_reset')!({ messages }, { sessionKey: OTHER_DM, workspaceDir: dir });
    await waitForWrites(2);
    await assert.rejects(readFile(digestPath(dir)));
    const groupDigest = await readFile(sessionDigestFile(dir, GROUP, false), 'utf8');
    assert.match(groupDigest, /四排吃鸡/u);
    assert.equal((await stat(sessionDigestFile(dir, GROUP, false))).mode & 0o777, 0o600);
    assert.match(await readFile(sessionDigestFile(dir, OTHER_DM, false), 'utf8'), /NAS 硬盘休眠/u);

    hooks.get('before_reset')!({ messages }, { sessionKey: DM, workspaceDir: dir });
    await waitForWrites(3);
    assert.equal(await stampedBody(digestPath(dir)), `${good}\n`);
    assert.equal((await stat(digestPath(dir))).mode & 0o777, 0o600);

    const inject = (sessionKey: string) => hooks.get('before_prompt_build')!({}, { sessionKey, workspaceDir: dir });
    const groupInjected = inject(GROUP);
    assert.doesNotMatch(groupInjected.appendSystemContext, /四排吃鸡/u);
    assert.match(groupInjected.prependContext, /四排吃鸡/u);
    assert.doesNotMatch(groupInjected.prependContext, /NAS 硬盘休眠/u);
    assert.match(groupInjected.appendSystemContext, new RegExp(SESSION_DIGEST_HEADER.slice(0, 12), 'u'));
    assert.doesNotMatch(groupInjected.appendSystemContext, /NAS 硬盘休眠/u);
    groupNote = '- (2026-10-31) 群聊改约周末一起看电影';
    hooks.get('before_reset')!({ messages: [{ role: 'user', content: '群聊改约周末一起看电影，记得提前准备投影仪。' }, { role: 'assistant', content: '没问题，周末一起看电影。' }] }, { sessionKey: GROUP, workspaceDir: dir });
    await waitForWrites(4);
    const refreshed = inject(GROUP);
    assert.equal(refreshed.appendSystemContext, groupInjected.appendSystemContext);
    assert.match(refreshed.prependContext, /周末一起看电影/u);
    const dmInjected = inject(DM);
    assert.match(dmInjected.appendSystemContext, /NAS 硬盘休眠/u);
    assert.doesNotMatch(dmInjected.appendSystemContext, /四排吃鸡/u);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('model failure or invalid output keeps the previous digest; logs carry no content', async () => {
  const dir = await workspace();
  try {
    await mkdir(join(dir, '.amadeus-private'), { recursive: true });
    await writeFile(digestPath(dir), `${good}\n`);
    for (const complete of [async () => { throw new Error('upstream 502 with 私密内容'); }, async () => '随便一段不是列表的话', async () => '- (2026-10-31) api_key=abcdefghijklmnop']) {
      const result = await updateDigest({ workspaceDir: dir, transcript: buildTranscript(messages), complete });
      assert.equal(result, 'failed');
      assert.equal(await readFile(digestPath(dir), 'utf8'), `${good}\n`);
    }
    const logs: string[] = [];
    const hooks = setup(dir, async () => { throw new Error('私密内容 NAS'); }, logs);
    hooks.get('before_reset')!({ messages }, { sessionKey: DM, workspaceDir: dir });
    await settle();
    assert.equal(logs.some((line) => /私密|NAS|休眠/u.test(line)), false);
    assert.equal(await readFile(digestPath(dir), 'utf8'), `${good}\n`);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('digest injection falls back to the configured default workspace when the hook context has none', async () => {
  const dir = await workspace();
  try {
    await mkdir(join(dir, '.amadeus-private'), { recursive: true });
    await writeFile(digestPath(dir), `${good}\n`);
    const hooks = setup(dir, async () => good, [], { agents: { defaults: { workspace: dir } } });
    await settle();
    const inject = (sessionKey: string) => hooks.get('before_prompt_build')!({}, { sessionKey });
    assert.match(inject(DM).appendSystemContext, /NAS 硬盘休眠/u);
    for (const key of [GROUP, OTHER_DM, 'agent:main:cron:1']) assert.equal(inject(key), undefined, key);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('digest injection finds the file in the configured workspace when the context points elsewhere', async () => {
  const dir = await workspace();
  const elsewhere = await workspace();
  try {
    await mkdir(join(dir, '.amadeus-private'), { recursive: true });
    await writeFile(digestPath(dir), `${good}\n`);
    const hooks = setup(dir, async () => good, [], { agents: { defaults: { workspace: dir } } });
    await settle();
    const inject = (sessionKey: string) => hooks.get('before_prompt_build')!({}, { sessionKey, workspaceDir: elsewhere });
    assert.match(inject(DM).appendSystemContext, /NAS 硬盘休眠/u);
    for (const key of [GROUP, OTHER_DM, 'agent:main:cron:1']) assert.equal(inject(key), undefined, key);
  } finally {
    await rm(dir, { recursive: true, force: true });
    await rm(elsewhere, { recursive: true, force: true });
  }
});

test('a second agent never falls back to the default agent workspace', async () => {
  const { workspaceCandidates } = await import('../src/dm-digest.js');
  const api = { config: { agents: { defaults: { workspace: '/work/kurisu' }, entries: { okabe: { workspace: '/work/okabe' } } } } } as Parameters<typeof workspaceCandidates>[0];
  assert.deepEqual(workspaceCandidates(api, '/work/okabe', 'agent:okabe:whatsapp:direct:example'), ['/work/okabe']);
  assert.deepEqual(workspaceCandidates(api, undefined, 'agent:okabe:whatsapp:direct:example'), []);
  assert.deepEqual(workspaceCandidates(api, '/work/kurisu', 'agent:okabe:whatsapp:direct:example'), []);
  assert.deepEqual(workspaceCandidates(api, undefined, 'agent:main:whatsapp:direct:example'), ['/work/kurisu/main']);
  assert.deepEqual(workspaceCandidates(api, '/work/kurisu/main', 'agent:main:whatsapp:group:example'), ['/work/kurisu/main']);
  assert.deepEqual(workspaceCandidates(api, '/work/okabe', 'agent:main:whatsapp:group:example'), []);
});

test('prompt uses the current owner target synchronously after replacement, invalidation and deletion', async (t) => {
  const workspaceDir = await workspace();
  t.after(() => rm(workspaceDir, { recursive: true, force: true }));
  const ownerTargetFile = join(workspaceDir, 'owner');
  await mkdir(join(workspaceDir, '.amadeus-private'));
  await writeFile(digestPath(workspaceDir), good);
  await writeFile(ownerTargetFile, OWNER);
  const hooks = new Map<string, (...args: any[]) => any>();
  registerDmDigest({
    config: {}, pluginConfig: { ownerTargetFile }, logger: { info() {} },
    on: (name: string, handler: never) => hooks.set(name, handler),
  } as never, { complete: async () => good });
  const inject = (sessionKey: string) => hooks.get('before_prompt_build')!({}, { sessionKey, workspaceDir });
  assert.match(inject(DM).appendSystemContext, /NAS/u);
  await writeFile(ownerTargetFile + '.next', 'whatsapp:jid:+15550100999@c.us\n');
  await rename(ownerTargetFile + '.next', ownerTargetFile);
  assert.equal(inject(DM), undefined);
  assert.match(inject(OTHER_DM).appendSystemContext, /NAS/u);
  await writeFile(ownerTargetFile, 'invalid');
  assert.equal(inject(OTHER_DM), undefined);
  await writeFile(ownerTargetFile, '+1 (555) 010-0123\n');
  assert.match(inject(DM).appendSystemContext, /NAS/u);
  await rm(ownerTargetFile);
  assert.equal(inject(DM), undefined);
});

for (const previous of ['none', 'legacy', 'stamped']) {
  test(`agent_end keeps its digest across automatic appends with previous digest: ${previous}`, async (t) => {
    const workspaceDir = await workspace();
    t.after(() => rm(workspaceDir, { recursive: true, force: true }));
    const ctx = { sessionKey: DM, workspaceDir };
    const request = { workspaceDir, scope: 'private', action: 'add' } as const;
    if (previous === 'legacy') {
      await mkdir(join(workspaceDir, '.amadeus-private'));
      await writeFile(digestPath(workspaceDir), '- 计划游泳');
      await utimes(digestPath(workspaceDir), 1, 1);
    } else if (previous === 'stamped') {
      assert.equal((await rememberFact({ ...request, text: '周末游泳🏊' })).status, 'added');
      assert.equal(await updateDigest({ workspaceDir, transcript: '周末安排', complete: async () => '- 计划游泳' }), 'updated');
    }
    const logs: string[] = [];
    let finish!: (result: string) => void;
    let prompt = '';
    const hooks = setup(workspaceDir, async (input) => {
      prompt = input;
      return new Promise<string>((resolve) => { finish = resolve; });
    }, logs);
    hooks.get('agent_end')!({ success: true, messages }, ctx);
    await t.waitFor(() => assert.ok(finish));
    if (previous !== 'none') assert.match(prompt, /计划游泳/u);
    const added = await rememberFact({
      ...request, action: 'observe', observedAtMs: Date.now(), stillCurrent: () => true,
      entries: () => [{ text: '我喜欢喝燕麦拿铁' }], markProvenance: async () => async () => {},
    });
    assert.equal(added.status, 'added');
    finish(good);
    await t.waitFor(() => assert.ok(logs.length));
    const inject = () => hooks.get('before_prompt_build')!({}, ctx)?.appendSystemContext;
    assert.equal(inject(), renderDigestContext(good));
    const file = join(workspaceDir, 'MEMORY.md');
    await writeFile(file, (await readFile(file, 'utf8')).replace('燕麦', '椰奶'));
    assert.equal(inject(), undefined);
  });
}

test('any change including an automatic renewal invalidates signed and in-flight digests', async t => {
  const workspaceDir = await workspace();
  t.after(() => rm(workspaceDir, { recursive: true, force: true }));
  const file = join(workspaceDir, 'MEMORY.md');
  const text = '我最近一直加班';
  const day = '2026-12-31';
  const next = '2027-01-01';
  const original = [SECTION_START, `- (${day} 自动) ${text}`, `- (${day} 自动) 我喜欢喝拿铁`,
    `- (${day}) 我最近睡不好`, '手写备注', SECTION_END].join('\r\n');
  await writeFile(file, original);
  const renew = (date: string) => rememberFact({
    workspaceDir, scope: 'private', action: 'observe', observedAtMs: Date.parse(date),
    entries: () => [{ text, renewDate: true }], stillCurrent: () => true, markProvenance: async () => async () => {},
  });
  const update = (complete: Completer) => updateDigest({ workspaceDir, transcript: '周末安排', complete });
  assert.equal(await update(async () => good), 'updated');
  const renewed = original.replace(day, next);
  assert.equal(await update(async input => {
    assert.ok(input.includes(good));
    assert.equal((await renew(next)).status, 'added');
    assert.equal((await renew(next)).status, 'duplicate');
    assert.equal((await renew(day)).status, 'duplicate');
    assert.equal(await readFile(file, 'utf8'), renewed);
    assert.equal(await readDigest(workspaceDir), undefined);
    return '- 周末搬家';
  }), 'failed');
  assert.equal(await update(async () => '- 周末搬家'), 'updated');
  assert.equal(await readDigest(workspaceDir), '- 周末搬家');
  for (const edit of [
    renewed.replace('加班', '晚睡'), renewed.replace(next, '2027-02-30'), renewed.replace(day, next),
    renewed.replace(day + ')', next + ')'), renewed.replace(' 自动)', ')'), renewed.replace('手写备注', ''),
    renewed.replace(text, text + '\r\n新增备注'),
  ]) {
    assert.notEqual(edit, renewed);
    assert.equal(await update(async () => {
      await writeFile(file, edit);
      return '- 不应覆盖';
    }), 'failed');
    assert.equal(await readDigest(workspaceDir), undefined);
    await writeFile(file, renewed);
  }
});

test('legacy and v1 digests retain their original checks when an automatic date changes', async t => {
  const workspaceDir = await workspace();
  t.after(() => rm(workspaceDir, { recursive: true, force: true }));
  const file = join(workspaceDir, 'MEMORY.md');
  const digest = digestPath(workspaceDir);
  await mkdir(join(workspaceDir, '.amadeus-private'));
  const body = SECTION_START + '\n- (2026-12-31 自动) 我最近一直加班\n';
  const hash = createHash('sha256').update(JSON.stringify(['USER.md', 0, 0]))
    .update(JSON.stringify(['MEMORY.md', body.length, 0])).update(body, 'utf16le').digest('hex');
  for (const header of ['', `<!-- amadeus-digest:v1 0,${body.length} ${hash} -->\n`]) {
    await writeFile(file, body + SECTION_END);
    await utimes(file, 1, 1);
    await writeFile(digest, header + good);
    await utimes(digest, 2, 2);
    assert.equal(await readDigest(workspaceDir), good);
    const outcome = await updateDigest({
      workspaceDir, transcript: '周末安排', complete: async () => {
        await writeFile(file, body.replace('2026-12-31', '2027-01-01') + SECTION_END);
        return '- 不应覆盖';
      },
    });
    assert.equal(outcome, 'failed');
    assert.equal(await readDigest(workspaceDir), undefined);
    assert.equal(await readFile(digest, 'utf8'), header + good);
  }
});

test('promoting an automatic fact invalidates the owner digest and allows the next eligible refresh', async t => {
  const workspaceDir = await workspace();
  t.after(() => rm(workspaceDir, { recursive: true, force: true }));
  const text = '我最近一直加班';
  const request = { workspaceDir, scope: 'private' } as const;
  assert.equal((await rememberFact({
    ...request, action: 'observe', observedAtMs: Date.now(), entries: () => [{ text, renewDate: true }],
    stillCurrent: () => true, markProvenance: async () => async () => {},
  })).status, 'added');
  const logs: string[] = [];
  const prompts: string[] = [];
  const hooks = setup(workspaceDir, async input => {
    prompts.push(input);
    return prompts.length === 1 ? '- 周末搬家' : good;
  }, logs);
  const send = () => hooks.get('agent_end')!({ success: true, messages }, { workspaceDir, sessionKey: DM });
  send();
  await t.waitFor(() => assert.equal(logs.length, 1));
  assert.equal(await readDigest(workspaceDir), '- 周末搬家');
  assert.equal((await rememberFact({ ...request, action: 'add', text })).status, 'added');
  assert.equal(await readDigest(workspaceDir), undefined);
  send();
  await t.waitFor(() => assert.equal(logs.length, 2));
  assert.doesNotMatch(prompts[1]!, /周末搬家/u);
  assert.equal(await readDigest(workspaceDir), good);
});

test('an append cannot revive a stale legacy digest or overwrite a changed one', async (t) => {
  const workspaceDir = await workspace();
  t.after(() => rm(workspaceDir, { recursive: true, force: true }));
  const file = digestPath(workspaceDir);
  await mkdir(join(workspaceDir, '.amadeus-private'));
  await writeFile(file, '- 旧摘要');
  await utimes(file, 1, 1);
  const add = (text: string) => rememberFact({ workspaceDir, scope: 'private', action: 'add', text });
  const update = (complete: Completer) => updateDigest({ workspaceDir, transcript: '新话题', complete });
  let prompt = '';
  const outcome = await update(async (input) => {
    prompt = input;
    await add('周末游泳');
    await writeFile(file, '- 更新的摘要');
    await utimes(file, 1, 1);
    return good;
  });
  assert.match(prompt, /旧摘要/u);
  assert.equal(outcome, 'failed');
  assert.equal(await readFile(file, 'utf8'), '- 更新的摘要');
  assert.equal(await update(async (input) => {
    assert.doesNotMatch(input, /更新的摘要/u);
    assert.equal((await add('周末露营')).status, 'added');
    return good;
  }), 'updated');
});

test('a reset queued before an append merges the new digest and its own transcript', async (t) => {
  const workspaceDir = await workspace();
  t.after(() => rm(workspaceDir, { recursive: true, force: true }));
  const ctx = { sessionKey: DM, workspaceDir };
  const logs: string[] = [];
  const prompts: string[] = [];
  let finish!: (result: string) => void;
  const hooks = setup(workspaceDir, async (prompt) => {
    prompts.push(prompt);
    if (prompts.length === 1) return new Promise<string>((resolve) => { finish = resolve; });
    return '- 下周迁移';
  }, logs);
  hooks.get('agent_end')!({ success: true, messages }, ctx);
  await t.waitFor(() => assert.ok(finish));
  hooks.get('before_reset')!({ messages: [...messages, { role: 'user', content: '下周迁移' }] }, ctx);
  assert.equal((await rememberFact({ workspaceDir, scope: 'private', action: 'add', text: '喜欢燕麦拿铁' })).status, 'added');
  finish(good);
  await t.waitFor(() => assert.equal(logs.length, 2));
  assert.equal(prompts.length, 2);
  assert.ok(prompts[1]!.includes(good));
  assert.match(prompts[1]!, /下周迁移/u);
  assert.equal(hooks.get('before_prompt_build')!({}, ctx).appendSystemContext, renderDigestContext('- 下周迁移'));
});

for (const change of ['manual edit', 'replace', 'forget', 'revocation'] as const) {
  test(`a concurrent append cannot hide a ${change} from an in-flight digest`, async (t) => {
    const workspaceDir = await workspace();
    t.after(() => rm(workspaceDir, { recursive: true, force: true }));
    const request = { workspaceDir, scope: 'private' } as const;
    const add = (text: string) => rememberFact({ ...request, action: 'add', text });
    if (change === 'manual edit') assert.equal((await add('喜欢蓝色')).status, 'added');
    let allowed = true;
    let finish!: (result: string) => void;
    const pending = updateDigest({
      workspaceDir, transcript: '旧偏好', scopeStillCurrent: () => allowed,
      complete: () => new Promise<string>((resolve) => { finish = resolve; }),
    });
    const text = '喜欢游泳';
    assert.equal((await add(text)).status, 'added');
    if (change === 'manual edit') {
      const file = join(workspaceDir, 'MEMORY.md');
      await writeFile(file, (await readFile(file, 'utf8')).replace('蓝色', '红色'));
    } else if (change === 'forget') {
      assert.equal((await rememberFact({ ...request, action: change, text })).status, 'forgotten');
    } else if (change === 'replace') {
      assert.equal((await rememberFact({ ...request, action: change, previousText: text, text: '喜欢跑步' })).status, 'replaced');
    } else {
      allowed = false;
    }
    finish('- 旧偏好');
    assert.equal(await pending, 'failed');
    await assert.rejects(readFile(digestPath(workspaceDir)), { code: 'ENOENT' });
  });
}

test('a corrected or forgotten fact cannot return through injection, regeneration or an in-flight completion', async (t) => {
  const dir = await workspace();
  t.after(() => rm(dir, { recursive: true, force: true }));
  const request = { workspaceDir: dir, scope: 'private' } as const;
  const original = '喜欢蓝色';
  const replacement = '喜欢红色';
  const inject = () => setup(dir, async () => good).get('before_prompt_build')!({}, { workspaceDir: dir, sessionKey: DM });
  const update = (complete: Completer) => updateDigest({ workspaceDir: dir, transcript: '新对话', complete });
  assert.equal((await rememberFact({ ...request, action: 'add', text: original })).status, 'added');
  assert.equal(await update(async () => '- 以前喜欢冷色调'), 'updated');
  assert.equal((await rememberFact({ ...request, action: 'add', text: '常去游泳' })).status, 'added');
  assert.equal(inject().appendSystemContext, renderDigestContext('- 以前喜欢冷色调'));
  assert.equal((await rememberFact({ ...request, action: 'replace', text: replacement, previousText: original })).status, 'replaced');
  assert.equal(inject(), undefined);
  assert.equal(await update(async (prompt) => {
    assert.doesNotMatch(prompt, /冷色调/u);
    return '- 现在喜欢暖色调';
  }), 'updated');
  assert.match(inject().appendSystemContext, /暖色调/u);
  const before = await readFile(digestPath(dir), 'utf8');
  assert.doesNotMatch(before, /喜欢红色|常去游泳/u);
  assert.equal(await update(async () => {
    assert.equal((await rememberFact({ ...request, action: 'forget', text: replacement })).status, 'forgotten');
    return '- 过期的结果';
  }), 'failed');
  assert.equal(await readFile(digestPath(dir), 'utf8'), before);
  assert.equal(inject(), undefined);
});

test('only successful remember corrections and deletions cut the digest transcript', () => {
  const result = { role: 'toolResult', toolName: 'amadeus_remember', details: { ok: true, status: 'replaced' } };
  const between = { role: 'assistant', content: '中间的回复' };
  const latest = { role: 'user', content: '新话题' };
  assert.equal(buildTranscript([...messages, result, between]), '助手: 中间的回复');
  const content = [{ type: 'text', text: JSON.stringify({ ok: true, status: 'forgotten' }) }];
  assert.equal(buildTranscript([...messages, result, between, { ...result, details: undefined, content }, latest]), '用户: 新话题');
  for (const other of [{ ...result, role: 'user' }, { ...result, toolName: 'other' }, { ...result, isError: true },
    { ...result, details: { ok: false, status: 'replaced' } }, { ...result, details: { ok: true, status: 'added' } }]) {
    assert.match(buildTranscript([...messages, other]), /NAS/u);
  }
});

test('owner, guest and group digests depend only on visible notes and reject unreadable dependencies', async (t) => {
  const workspaceDir = await workspace();
  t.after(() => rm(workspaceDir, { recursive: true, force: true }));
  const sessionKeys = [DM, OTHER_DM, GROUP, GROUP.replace('12036', '13036')];
  const groupFile = groupMemoryRelativePath(GROUP);
  const mutate = async (action: 'add' | 'forget', relativePath: string) => {
    const scope = relativePath === 'MEMORY.md' ? 'private' : 'public';
    assert.equal((await rememberFact({ workspaceDir, scope, relativePath, action, text: '喜欢露营' })).ok, true);
  };
  await mutate('add', 'MEMORY.md');
  const logs: string[] = [];
  const hooks = setup(workspaceDir, async () => good, logs);
  for (const sessionKey of sessionKeys) hooks.get('before_reset')!({ messages }, { workspaceDir, sessionKey });
  await t.waitFor(() => assert.equal(logs.filter((line) => line.endsWith('updated')).length, sessionKeys.length));
  const visible = () => sessionKeys.map((sessionKey) => !!hooks.get('before_prompt_build')!({}, { workspaceDir, sessionKey }));
  assert.deepEqual(visible(), [true, true, true, true]);
  await mutate('add', groupFile);
  await mutate('add', 'USER.md');
  assert.deepEqual(visible(), [true, true, true, true]);
  await mutate('forget', groupFile);
  assert.deepEqual(visible(), [true, true, false, true]);
  const privateFile = join(workspaceDir, 'MEMORY.md');
  await rename(privateFile, privateFile + '.bak');
  await mkdir(privateFile);
  assert.deepEqual(visible(), [false, true, false, true]);
  await mutate('forget', 'USER.md');
  assert.deepEqual(visible(), [false, false, false, false]);
  assert.doesNotMatch(logs.join(' '), /露营|NAS/u);
});

test('legacy digests must be newer than managed notes and malformed stamps fail closed', async (t) => {
  const workspaceDir = await workspace();
  t.after(() => rm(workspaceDir, { recursive: true, force: true }));
  await mkdir(join(workspaceDir, '.amadeus-private'));
  const file = digestPath(workspaceDir);
  const inject = () => setup(workspaceDir, async () => good).get('before_prompt_build')!({}, { workspaceDir, sessionKey: DM });
  await writeFile(file, good);
  await utimes(file, 1, 1);
  await rememberFact({ workspaceDir, scope: 'private', action: 'add', text: '近期偏好' });
  assert.equal(inject(), undefined);
  await utimes(join(workspaceDir, 'MEMORY.md'), 0.5, 0.5);
  assert.match(inject().appendSystemContext, /NAS/u);
  await writeFile(file, '<!-- amadeus-digest:v1 invalid -->\n' + good);
  assert.equal(inject(), undefined);
  await writeFile(file, good);
  await rememberFact({ workspaceDir, scope: 'private', action: 'forget', text: '近期偏好' });
  await utimes(join(workspaceDir, 'MEMORY.md'), 0.5, 0.5);
  assert.equal(inject(), undefined);
});

test('a Unicode digest prefix survives appends but detects an equal-size external edit at fixed mtime', async (t) => {
  const workspaceDir = await workspace();
  t.after(() => rm(workspaceDir, { recursive: true, force: true }));
  const add = (text: string) => rememberFact({ workspaceDir, scope: 'private', action: 'add', text });
  const text = '偏好分组 ["猫🐱","狗🐶"] | 旅行';
  assert.equal((await add(text)).status, 'added');
  assert.equal(await updateDigest({ workspaceDir, transcript: text, complete: async () => '- 喜欢猫🐱' }), 'updated');
  assert.equal((await add('下周去露营🏕️')).status, 'added');
  const file = join(workspaceDir, 'MEMORY.md');
  await utimes(file, 1, 1);
  const hooks = setup(workspaceDir, async () => good);
  const inject = () => hooks.get('before_prompt_build')!({}, { workspaceDir, sessionKey: DM });
  assert.match(inject().appendSystemContext, /喜欢猫🐱/u);
  const original = await readFile(file, 'utf8');
  await writeFile(file, original.replace('猫🐱', '兔🐰'));
  await utimes(file, 1, 1);
  assert.equal(inject(), undefined);
});

test('a chat digest survives appends but expires when a later fact changes, even after restoring the facts', async (t) => {
  for (const action of ['forget', 'replace'] as const) {
    const workspaceDir = await workspace();
    t.after(() => rm(workspaceDir, { recursive: true, force: true }));
    const request = { workspaceDir, scope: 'private', now: new Date('2026-12-01') } as const;
    const text = '喜欢猫';
    const add = (fact: string) => rememberFact({ ...request, action: 'add', text: fact });
    const inject = () => setup(workspaceDir, async () => good).get('before_prompt_build')!({}, { workspaceDir, sessionKey: DM });
    const save = () => updateDigest({ workspaceDir, transcript: text, complete: async () => '- 喜欢猫' });
    if (action === 'replace') assert.equal((await add('固定事实')).status, 'added');
    assert.equal(await save(), 'updated');
    assert.equal((await add(text)).status, 'added');
    assert.match(inject().appendSystemContext, /喜欢猫/u);
    if (action === 'forget') {
      assert.equal((await rememberFact({ ...request, action, text })).status, 'forgotten');
    } else {
      assert.equal((await rememberFact({ ...request, action, previousText: text, text: '喜欢狗' })).status, 'replaced');
    }
    assert.equal(inject(), undefined);
    assert.equal((await add(text)).status, 'added');
    assert.equal(await save(), 'updated');
    assert.equal((await add(text)).status, 'duplicate');
    assert.equal((await rememberFact({ ...request, action: 'replace', previousText: text, text })).status, 'duplicate');
    assert.match(inject().appendSystemContext, /喜欢猫/u);
    assert.equal((await rememberFact({ ...request, action: 'forget', text })).status, 'forgotten');
    assert.equal((await add(text)).status, 'added');
    assert.equal(inject(), undefined);
  }
});

test('an identical group reset queued during generation reuses the completed digest', async (t) => {
  const workspaceDir = await workspace();
  t.after(() => rm(workspaceDir, { recursive: true, force: true }));
  const ctx = { workspaceDir, sessionKey: GROUP };
  const logs: string[] = [];
  let calls = 0;
  const hooks = setup(workspaceDir, async () => {
    if (++calls === 1) hooks.get('before_reset')!({ messages }, ctx);
    return good;
  }, logs);
  hooks.get('agent_end')!({ success: true, messages }, ctx);
  await t.waitFor(() => assert.ok(logs.some((line) => line.endsWith('updated'))));
  assert.equal(calls, 1);
});

test('a reset queued before correction cannot regenerate stale text after completion', async (t) => {
  const workspaceDir = await workspace();
  t.after(() => rm(workspaceDir, { recursive: true, force: true }));
  const request = { workspaceDir, scope: 'private', text: '旧偏好' } as const;
  await rememberFact({ ...request, action: 'add' });
  const logs: string[] = [];
  let resolve!: (text: string) => void;
  const promise = new Promise<string>((finish) => { resolve = finish; });
  let calls = 0;
  const hooks = setup(workspaceDir, async () => { calls++; return promise; }, logs);
  const ctx = { workspaceDir, sessionKey: DM };
  hooks.get('agent_end')!({ success: true, messages }, ctx);
  await t.waitFor(() => assert.equal(calls, 1));
  hooks.get('before_reset')!({ messages }, ctx);
  assert.equal((await rememberFact({ ...request, action: 'forget' })).status, 'forgotten');
  assert.equal((await rememberFact({ ...request, action: 'add' })).status, 'added');
  resolve(good);
  await t.waitFor(() => assert.equal(logs.filter((line) => line.endsWith('failed')).length, 2));
  assert.equal(calls, 1);
  await assert.rejects(readFile(digestPath(workspaceDir)), { code: 'ENOENT' });
});

test('digest injection rejects links and oversized files, and writes reject linked directories', async (t) => {
  const workspaceDir = await workspace();
  t.after(() => rm(workspaceDir, { recursive: true, force: true }));
  const file = digestPath(workspaceDir);
  const dir = join(workspaceDir, '.amadeus-private');
  const other = join(workspaceDir, 'other');
  const hooks = setup(workspaceDir, async () => good);
  const inject = () => hooks.get('before_prompt_build')!({}, { workspaceDir, sessionKey: DM });
  await mkdir(dir);
  await writeFile(other, good);
  for (const alias of [symlink, link]) {
    await alias(other, file);
    assert.equal(inject(), undefined);
    await rm(file);
  }
  await writeFile(file, good + '\n' + 'x'.repeat(20000));
  assert.equal(inject(), undefined);
  await rename(dir, dir + '.bak');
  await symlink(dir + '.bak', dir);
  await writeFile(file, good);
  assert.equal(inject(), undefined);
  await rm(file);
  assert.equal(await updateDigest({ workspaceDir, transcript: '新对话', complete: async () => good }), 'failed');
  assert.deepEqual(await readdir(dir + '.bak'), []);
});

test('forgetting during the first owner lookup discards that transcript but allows a fresh reset', async (t) => {
  const workspaceDir = await workspace();
  t.after(() => rm(workspaceDir, { recursive: true, force: true }));
  const request = { workspaceDir, scope: 'private', text: '旧偏好', now: new Date(Date.now() - 1000) } as const;
  await rememberFact({ ...request, action: 'add' });
  const logs: string[] = [];
  const prompts: string[] = [];
  let release!: (owner: string) => void;
  const pending = new Promise<string>((resolve) => { release = resolve; });
  const hooks = setup(workspaceDir, async (prompt) => { prompts.push(prompt); return good; }, logs, {}, {
    ownerDigits: () => pending,
  });
  const ctx = { workspaceDir, sessionKey: DM };
  hooks.get('agent_end')!({ success: true, messages: [...messages, { role: 'user', content: '旧偏好' }] }, ctx);
  assert.equal((await rememberFact({ ...request, action: 'forget' })).status, 'forgotten');
  const fresh = messages.map((message) => ({ ...message, timestamp: Date.now() }));
  hooks.get('before_reset')!({ messages: fresh }, ctx);
  release(OWNER);
  await t.waitFor(() => assert.ok(logs.some((line) => line.endsWith('updated'))));
  assert.equal(prompts.length, 1);
  assert.doesNotMatch(prompts[0]!, /旧偏好/u);
  assert.match(hooks.get('before_prompt_build')!({}, ctx).appendSystemContext, /NAS/u);
});

test('a change of owner scope while refreshing never reroutes the transcript', async (t) => {
  const workspaceDir = await workspace();
  t.after(() => rm(workspaceDir, { recursive: true, force: true }));
  for (const [before, after] of [[OWNER, undefined], [undefined, OWNER]]) {
    const logs: string[] = [];
    let calls = 0;
    const hooks = setup(workspaceDir, async () => { calls++; return good; }, logs, {}, {
      ownerDigitsSync: () => before,
      ownerDigits: async () => after,
    });
    hooks.get('before_reset')!({ messages }, { workspaceDir, sessionKey: DM });
    await t.waitFor(() => assert.ok(logs.length));
    assert.equal(calls, 0);
  }
  assert.deepEqual(await readdir(workspaceDir), []);
});

test('group resets after a public edit keep only newer timestamped turns, even across appends and restarts', async (t) => {
  const workspaceDir = await workspace();
  t.after(() => rm(workspaceDir, { recursive: true, force: true }));
  const now = new Date(Date.now() - 1000);
  const request = { workspaceDir, scope: 'public', sessionKey: DM, now, text: '偏好蓝色' } as const;
  await rememberFact({ ...request, action: 'add' });
  assert.equal((await rememberFact({ ...request, action: 'forget' })).status, 'forgotten');
  await rememberFact({ ...request, action: 'add', text: '偏好绿色', now: new Date(+now + 100) });
  const logs: string[] = [];
  const hooks = setup(workspaceDir, async (prompt) => prompt.includes('蓝色') ? '- 偏好蓝色' : good, logs);
  const context = { workspaceDir, sessionKey: GROUP };
  hooks.get('before_reset')!({ messages: [
    ...[+now - 1, +now, undefined, NaN, Infinity, Date.now() + 60000, 'invalid'].map((timestamp) => ({ role: 'assistant', content: '偏好蓝色', timestamp })),
    ...messages.map((message) => ({ ...message, timestamp: +now + 1 })),
  ] }, context);
  await t.waitFor(() => assert.ok(logs.some((line) => line.endsWith('updated'))));
  const injected = setup(workspaceDir, async () => good).get('before_prompt_build')!({}, context);
  assert.match(injected.prependContext, /NAS/u);
});

for (const [name, rotateBack] of [
  ['a late completion cannot write after the owner changes', false],
  ['a late completion cannot overwrite a newer digest after the original owner returns', true],
] as const) {
  test(name, async (t) => {
    const workspaceDir = await workspace();
    t.after(() => rm(workspaceDir, { recursive: true, force: true }));
    let owner = OWNER;
    const logs: string[] = [];
    let release!: (result: string) => void;
    const hooks = setup(workspaceDir, async () => {
      if (owner !== OWNER) return good;
      return new Promise<string>((resolve) => { release = resolve; });
    }, logs, {}, { ownerDigitsSync: () => owner, ownerDigits: async () => owner });
    const refresh = (sessionKey: string) => hooks.get('before_reset')!({ messages }, { workspaceDir, sessionKey });
    refresh(DM);
    await t.waitFor(() => assert.ok(release), { timeout: 10_000 });
    try {
      owner = '15550100999';
      if (rotateBack) {
        refresh(OTHER_DM);
        await t.waitFor(() => assert.ok(logs.some((line) => line.endsWith('updated'))), { timeout: 10_000 });
        owner = OWNER;
      }
    } finally {
      release('- 旧摘要');
    }
    await t.waitFor(() => assert.equal(logs.length, rotateBack ? 2 : 1), { timeout: 10_000 });
    if (rotateBack) assert.equal(await stampedBody(digestPath(workspaceDir)), good + '\n');
    else await assert.rejects(readFile(digestPath(workspaceDir)), { code: 'ENOENT' });
  });
}

test('identical digest lines take one slot, while separate days and related details survive', () => {
  const one = '- (2026-12-13) 讨论过移动端界面';
  const two = '- (2026-12-12) 讨论过移动端界面';
  const three = '- (2026-12-12) 确定使用深色界面';
  const repeated = [...Array(32).fill(one), two, three].join('\n');
  assert.equal(validateDigest(repeated), [one, two, three].join('\n'));
  assert.equal(capDigest(repeated, one.length + two.length + 2), [one, two].join('\n'));
  assert.equal(renderDigestContext(repeated), [DIGEST_HEADER, one, two, three].join('\n'));
  assert.equal(validateDigest(repeated + '\n- 密码不可写入'), undefined);
});

test('a very short exchange never loads the owner file or schedules a digest', async t => {
  const dir = await workspace();
  t.after(() => rm(dir, { recursive: true, force: true }));
  let reads = 0;
  const end = setup(dir, async () => { assert.fail('no model call expected'); }, [], {}, {
    ownerDigitsSync: () => { reads++; return OWNER; },
  }).get('agent_end')!;
  for (let i = 0; i < 4; i++) {
    end({ success: true, messages: [{ role: 'user', content: '早啊' }, { role: 'assistant', content: '早安。' }] }, { sessionKey: DM, workspaceDir: dir });
  }
  assert.equal(reads, 0);
  assert.deepEqual(await readdir(dir), []);
});

test('a finished digest can serve the identical reset, but changed sources, transcript or digest require fresh work', async t => {
  const dir = await workspace();
  t.after(() => rm(dir, { recursive: true, force: true }));
  const logs: string[] = [];
  let calls = 0;
  const hooks = setup(dir, async () => { calls++; return good; }, logs);
  const ctx = { sessionKey: DM, workspaceDir: dir };
  const reset = (input = messages) => hooks.get('before_reset')!({ messages: input }, ctx);
  const wait = (count: number) => t.waitFor(() => assert.equal(logs.filter(l => l.endsWith(' updated')).length, count));
  hooks.get('agent_end')!({ success: true, messages }, ctx);
  await wait(1);
  reset();
  reset();
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(calls, 1);
  await rememberFact({ workspaceDir: dir, scope: 'private', action: 'add', text: '我常用 Python' });
  reset();
  await wait(2);
  const extra = [...messages, { role: 'user', content: '后来换了一块新的硬盘' }];
  reset(extra);
  await wait(3);
  await rm(digestPath(dir));
  reset(extra);
  await wait(4);
  assert.equal(await readDigest(dir), good);
  assert.equal(calls, 4);
});

test('dated temporary owner notes expire in both reply context and the next summary, leaving the prior signed file intact', async t => {
  const dir = await workspace();
  t.after(() => rm(dir, { recursive: true, force: true }));
  const prior = [
    '- (2026-12-13) 这周已经不用加班了 [until=2026-12-14]',
    '- (2026-12-07) 主人最近一直加班。 [until=2026-12-14]',
    '- (2026-12-07) 最近在做 Atlas 项目 [until=2026-12-14]',
    '- (2026-12-07) 用户最近喜欢喝红茶 [until=2026-12-14]',
    '- (2026-12-01) 我爱吃火锅',
    '- (2026-12-01) 周六讨论过加班制度',
    '- (2026-12-01) 我负责 Demo 项目',
  ];
  let now = Date.parse('2026-12-13T23:59:59+08:00');
  const input = { workspaceDir: dir, transcript: '新内容', complete: async () => prior.join('\n') };
  assert.equal(await updateDigest({ ...input, now: new Date(now) }), 'updated');
  const original = await readFile(digestPath(dir), 'utf8');
  const ctx = { workspaceDir: dir, sessionKey: DM };
  const inject = setup(dir, input.complete, [], {}, { now: () => now }).get('before_prompt_build')!;
  const beforeMidnight = inject({}, ctx).appendSystemContext;
  for (const entry of prior) assert.ok(beforeMidnight.includes(entry), entry);
  now += 1000;
  const after = inject({}, ctx).appendSystemContext;
  for (const entry of prior.slice(0, 4)) assert.ok(!after.includes(entry), entry);
  for (const entry of prior.slice(4)) assert.ok(after.includes(entry), entry);
  assert.equal(await readFile(digestPath(dir), 'utf8'), original);
  let prompt = '';
  assert.equal(await updateDigest({ ...input, now: new Date(now), complete: async text => {
    prompt = text;
    return '- (2026-12-14) 新情况';
  } }), 'updated');
  assert.doesNotMatch(prompt, /Atlas|红茶|一直加班|不用加班/u);
  assert.match(prompt, /我爱吃火锅/u);
});

test('a new owner digest keeps Shanghai message days and gives the model explicit expiration instructions', async t => {
  const dir = await workspace();
  t.after(() => rm(dir, { recursive: true, force: true }));
  const today = Date.parse('2026-12-14T00:00:02+08:00');
  const sunday = Date.parse('2026-12-13T15:59:59Z');
  const week = 7 * 86_400_000;
  const say = (content: string, timestamp: number) => ({ role: 'user', content, timestamp });
  const input = [
    say('我最近一直加班。', today - week),
    say('我最近在做 Atlas 项目', today - week),
    say('我常用 Python 写代码', today - week),
    say('这周已经不用加班了', sunday),
    say('明天下午三点和小林开会', sunday),
    say('我最近睡不好', today - week + 86_400_000),
    say('今天上午的工作计划已经基本整理完，准备核对一下接下来的安排。', today - 1000),
  ];
  const current = structuredClone(input);
  const ctx = { workspaceDir: dir, sessionKey: DM };
  const prompts: string[] = [];
  const logs: string[] = [];
  const hooks = setup(dir, async prompt => { prompts.push(prompt); return good; }, logs, {}, { now: () => today });
  hooks.get('before_reset')!({ messages: input }, ctx);
  await t.waitFor(() => assert.ok(logs.some(s => s.endsWith('updated'))));
  assert.equal(prompts.length, 1);
  const transcript = prompts[0]!.split('\n【最新对话】\n')[1]!;
  assert.match(transcript, /2026-12-07.*Atlas/u);
  assert.match(prompts[0]!, /until=YYYY-MM-DD/u);
  assert.match(transcript, /2026-12-07.*Python/u);
  assert.match(transcript, /2026-12-08.*睡不好/u);
  assert.match(transcript, /2026-12-13.*明天下午三点和小林开会/u);
  assert.match(transcript, /今天上午的工作计划/u);
  assert.deepEqual(input, current);
  assert.match(buildTranscript(input, GROUP), /我最近一直加班/u);
  assert.doesNotMatch(prompts[0]!, /15 到 30/u);
});

test('the transcript limit keeps the first visible speaker and cuts only at a message boundary', () => {
  const lines = Array.from({ length: 60 }, (_, i) => ({ role: 'user', content: String(i).padStart(400, '甲') }));
  const visible = buildTranscript(lines);
  assert.ok(visible.length <= 9000 && visible.length > 8500);
  assert.match(visible, /^用户: /u);
  assert.match(visible, /59$/u);
});
