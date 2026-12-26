import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { link, mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile, chmod } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { AnyAgentTool, OpenClawPluginToolContext } from 'openclaw/plugin-sdk/core';
import { readDigest, updateDigest } from '../src/dm-digest.js';
import { projectMemoryPrompt, rememberFact, SECTION_BUDGET, SECTION_START, SECTION_END, FILE_BUDGET, MAX_ENTRY_CHARS, type ProvenanceMarker } from '../src/memory-store.js';
import { TurnTrustRegistry, authorizeRemember, chatKind, groupMemoryRelativePath, runRemember, registerRemember, REMEMBER_RULE } from '../src/remember.js';

const DM = 'agent:main:whatsapp:secondary:direct:+15550100123';
const GROUP = 'agent:main:whatsapp:secondary:group:120363000000000000@g.us';
const sha = (value: string): string => createHash('sha256').update(value).digest('hex');

function logger(lines: string[] = []) {
  return { info: (m: string) => lines.push(m), warn: (m: string) => lines.push(m), error: (m: string) => lines.push(m), debug() {} } as never;
}
function ctx(workspaceDir: string, sessionKey: string, senderIsOwner: boolean): OpenClawPluginToolContext {
  return { workspaceDir, sessionKey, senderIsOwner } as OpenClawPluginToolContext;
}
function trusted(sessionKey: string): TurnTrustRegistry {
  const registry = new TurnTrustRegistry();
  registry.begin(sessionKey, true);
  return registry;
}
async function workspace(): Promise<string> {
  return mkdtemp(join(tmpdir(), 'amadeus-remember-'));
}

/** Faithful model of the host store: recordMemoryArtifactWriteProvenance semantics + the patched agent-write marker. */
class ProvenanceModel {
  record: { originClass: 'agent' | 'untrusted'; fileHash: string } | undefined;
  readonly mark: ProvenanceMarker = async ({ contentAfter }) => {
    this.record = { originClass: 'agent', fileHash: sha(contentAfter) };
    return async () => undefined;
  };
  hostEdit(contentBefore: string, contentAfter: string): void {
    const clean = !this.record || (this.record.originClass === 'agent' && this.record.fileHash === sha(contentBefore));
    this.record = { originClass: clean ? 'agent' : 'untrusted', fileHash: sha(contentAfter) };
  }
  classify(): 'agent' | 'untrusted' { return this.record?.originClass ?? 'agent'; }
}

test('chat kind classification', () => {
  assert.equal(chatKind(DM), 'direct');
  assert.equal(chatKind('agent:main:main'), 'direct');
  assert.equal(chatKind(GROUP), 'group');
  assert.equal(chatKind('agent:main:cron:abc'), 'other');
  assert.equal(chatKind('agent:main:subagent:x'), 'other');
  assert.equal(chatKind(undefined), 'other');
});

test('scope routing: default private -> MEMORY.md, public -> USER.md, dated bullets in a managed section', async () => {
  const dir = await workspace();
  try {
    await writeFile(join(dir, 'MEMORY.md'), '# 记忆\n\n手写内容\n');
    const lines: string[] = [];
    const now = () => new Date('2026-10-31T01:00:00Z');
    const priv = await runRemember({ logger: logger(lines) }, { text: '喜欢黑咖啡不加糖' }, ctx(dir, DM, true), { registry: trusted(DM), markProvenance: async () => undefined, now });
    assert.equal(priv.ok, true);
    const pub = await runRemember({ logger: logger(lines) }, { text: '喜欢科幻小说', scope: 'public' }, ctx(dir, DM, true), { registry: trusted(DM), markProvenance: async () => undefined, now });
    assert.equal(pub.ok, true);
    const memory = await readFile(join(dir, 'MEMORY.md'), 'utf8');
    const user = await readFile(join(dir, 'USER.md'), 'utf8');
    assert.match(memory, /手写内容/u);
    assert.match(memory, /## 近期记住（由 remember 写入）/u);
    assert.match(memory, /- \(2026-10-31\) 喜欢黑咖啡不加糖/u);
    assert.doesNotMatch(memory, /科幻/u);
    assert.match(user, /- \(2026-10-31\) 喜欢科幻小说/u);
    assert.doesNotMatch(user, /黑咖啡/u);
    assert.equal(lines.some((line) => /黑咖啡|科幻/u.test(line)), false, 'memory text is never logged');
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('group refusal matrix', async () => {
  const dir = await workspace();
  try {
    const registryGroup = trusted(GROUP);
    const registryDm = trusted(DM);
    assert.equal(authorizeRemember(ctx(dir, GROUP, true), 'private', registryGroup), 'private_requires_owner_direct');
    assert.equal(authorizeRemember(ctx(dir, GROUP, false), 'private', registryGroup), 'private_requires_owner_direct');
    assert.equal(authorizeRemember(ctx(dir, GROUP, false), 'public', registryGroup), undefined, 'any group sender may write public memory');
    assert.equal(authorizeRemember(ctx(dir, DM, false), 'public', registryDm), 'public_requires_owner');
    assert.equal(authorizeRemember(ctx(dir, DM, true), 'public', registryDm), undefined);
    assert.equal(authorizeRemember(ctx(dir, GROUP, true), 'public', registryGroup), undefined);
    assert.equal(authorizeRemember(ctx(dir, DM, false), 'private', registryDm), 'private_requires_owner_direct');
    assert.equal(authorizeRemember(ctx(dir, DM, true), 'private', registryDm), undefined);
    assert.equal(authorizeRemember(ctx(dir, 'agent:main:cron:x', true), 'public', trusted('agent:main:cron:x')), 'public_requires_owner');
    const refused = await runRemember({ logger: logger() }, { text: '群里的私有事实' }, ctx(dir, GROUP, true), { registry: registryGroup, markProvenance: async () => undefined });
    assert.equal(refused.ok, false);
    assert.deepEqual(await readdir(dir), [], 'a refused call writes nothing');
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('injection guard: untrusted origin and tool-tainted turns cannot write', async () => {
  const dir = await workspace();
  try {
    const untrusted = new TurnTrustRegistry();
    untrusted.begin(DM, false);
    assert.equal(authorizeRemember(ctx(dir, DM, true), 'private', untrusted), 'untrusted_turn');
    assert.equal(authorizeRemember(ctx(dir, DM, true), 'private', new TurnTrustRegistry()), 'untrusted_turn', 'no recorded turn');
    const tainted = trusted(DM);
    tainted.taint(DM);
    assert.equal(authorizeRemember(ctx(dir, DM, true), 'private', tainted), 'tainted_turn');
    const stale = new TurnTrustRegistry();
    stale.begin(DM, true, Date.now() - 31 * 60 * 1000);
    assert.equal(authorizeRemember(ctx(dir, DM, true), 'private', stale), 'untrusted_turn');
    // Hook wiring: external user turn is trusted, a web tool taints it, the next turn is clean again.
    const hooks = new Map<string, (...args: any[]) => any>();
    const registry = new TurnTrustRegistry();
    registerRemember({ logger: logger(), on: (name: string, handler: never) => hooks.set(name, handler), registerTool() {}, config: {} } as never, { registry });
    const prompt = hooks.get('before_prompt_build')!({}, { sessionKey: DM, runId: 'r1', channel: 'whatsapp' });
    assert.match(prompt.appendSystemContext, /amadeus_remember/u);
    assert.equal(registry.check(DM), 'ok');
    hooks.get('after_tool_call')!({ toolName: 'web_fetch' }, { sessionKey: DM });
    assert.equal(registry.check(DM), 'tainted_turn');
    assert.equal(hooks.get('before_prompt_build')!({}, { sessionKey: DM, runId: 'r1', channel: 'whatsapp' }), undefined);
    assert.equal(registry.check(DM), 'tainted_turn', 'rebuilding the same prompt cannot restore write permission');
    assert.equal(hooks.get('before_prompt_build')!({}, { sessionKey: DM, runId: 'r2', channel: 'whatsapp', inputProvenance: { kind: 'inter_session' } }), undefined);
    assert.equal(registry.check(DM), 'untrusted_turn');
    hooks.get('before_prompt_build')!({}, { sessionKey: DM, runId: 'r3', channel: 'whatsapp' });
    assert.equal(registry.check(DM), 'ok');
    assert.equal(hooks.get('before_prompt_build')!({}, { sessionKey: 'agent:main:cron:z', runId: 'r3', trigger: 'cron' }), undefined, 'rule is not added to cron turns');
    assert.match(REMEMBER_RULE, /ok:true/u);
    assert.match(REMEMBER_RULE, /自主判断/u, 'writing memory is the model\'s own call');
    assert.doesNotMatch(REMEMBER_RULE, /必须在同一轮/u, 'no mandatory write-first rule');
    assert.match(REMEMBER_RULE, /不得声称已记住/u, 'honesty: no claim without a successful write');
    assert.match(REMEMBER_RULE, /scope=private/u);
    assert.match(REMEMBER_RULE, /密钥/u);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('registered memory tool can add, replace and forget one group fact without logging text', async (t) => {
  const dir = await workspace();
  t.after(() => rm(dir, { recursive: true, force: true }));
  const hooks = new Map<string, (...args: any[]) => any>();
  const logs: string[] = [];
  let createTool!: (context: OpenClawPluginToolContext) => AnyAgentTool;
  registerRemember({
    config: {},
    logger: logger(logs),
    on: (name: string, handler: never) => hooks.set(name, handler),
    registerTool: (factory: typeof createTool) => { createTool = factory; },
  } as never, { infer: async (_, state) => ({slots: (state as {facts:string[]}).facts.map(() => null)}),
    registry: new TurnTrustRegistry(), markProvenance: async () => undefined, now: () => new Date('2026-10-31') });
  const prompt = hooks.get('before_prompt_build')!({}, { sessionKey: GROUP, runId: 'memory-tool' });
  const tool = createTool(ctx(dir, GROUP, false));
  assert.equal(tool.name, 'amadeus_remember');
  const schema = tool.parameters as { properties: {text: {maxLength:number}; previousText: {anyOf: {maxLength?:number}[]}} };
  assert.equal(schema.properties.text.maxLength, MAX_ENTRY_CHARS);
  assert.equal(schema.properties.previousText.anyOf[0]?.maxLength, MAX_ENTRY_CHARS);
  for (const field of ['text', 'scope=public', 'action=forget', 'action=replace', 'previousText']) assert.ok(prompt.appendSystemContext.includes(field));
  const path = join(dir, groupMemoryRelativePath(GROUP));
  const added = await tool.execute('add', { text: '周五围棋活动', scope: 'public', action: 'add', previousText: null, event: null });
  assert.equal((added.details as { status: string }).status, 'added');
  const before = await readFile(path, 'utf8');
  assert.match(before, /周五围棋活动/u);
  const change = { scope: 'public', action: 'replace', previousText: '周五围棋活动', text: '周六围棋活动' };
  for (const update of [
    { action: '周五' }, { action: null }, { action: 'forget' }, { action: 'add' },
    { previousText: undefined }, { previousText: 3 }, { previousText: '围棋活动' },
    { previousText: '周五，围棋活动' }, { previousText: 'a@b.com' }, { text: 'a@b.com' },
    { text: null }, { text: '<!-- 周六 -->' }, { text: ' ' }, { scope: 'private' },
  ]) {
    const result = await tool.execute('invalid', { ...change, ...update });
    assert.equal((result.details as { status: string }).status, 'refused');
    assert.equal(await readFile(path, 'utf8'), before);
  }
  const replaced = await tool.execute('replace', change);
  assert.equal((replaced.details as { status: string }).status, 'replaced');
  assert.equal(await readFile(path, 'utf8'), before.replace('周五', '周六').replace(SECTION_START, SECTION_START + '\n<!--@mvvmww00-->'));
  assert.doesNotMatch(logs.join('\n'), /周五|周六|a@b/u);
  const partial = await tool.execute('forget', { text: '围棋活动', action: 'forget', scope: 'public' });
  assert.equal((partial.details as {status:string}).status,'refused');
  const forgotten = await tool.execute('forget', { text: '周六围棋活动', action: 'forget', scope: 'public' });
  assert.equal((forgotten.details as { status: string }).status, 'forgotten');
  assert.doesNotMatch(await readFile(path, 'utf8'), /围棋活动/u);
  assert.deepEqual(await readdir(dir), ['memory']);
});

test('invalid actions and scopes never default to a private add or replacement', async (t) => {
  const dir = await workspace();
  t.after(() => rm(dir, { recursive: true, force: true }));
  const deps = { registry: trusted(DM), markProvenance: async () => undefined };
  const run = (params: unknown) => runRemember({ logger: logger() }, params, ctx(dir, DM, true), deps);
  const text = '只喝红茶';
  for (const params of [{ text, scope: 'other' }, { text, scope: null }, { text, action: 'other' }, { text, previousText: '旧句' }, { text, action: 'replace' }]) {
    assert.equal((await run(params)).status, 'refused');
  }
  assert.deepEqual(await readdir(dir), []);
  await run({ text });
  const change = { action: 'replace', previousText: text, text: '只喝绿茶' };
  assert.equal((await run({ ...change, scope: 'other' })).status, 'refused');
  deps.registry.taint(DM);
  const tainted = await run(change);
  assert.equal(!tainted.ok && tainted.reason, 'tainted_turn');
  assert.match(await readFile(join(dir, 'MEMORY.md'), 'utf8'), /只喝红茶/u);
});

test('replace requires one complete fact and preserves compacted neighbours and existing targets', async (t) => {
  const workspaceDir = await workspace();
  t.after(() => rm(workspaceDir, { recursive: true, force: true }));
  const path = join(workspaceDir, 'MEMORY.md');
  const previousText = '喜欢红茶；不喝咖啡';
  const request = { workspaceDir, scope: 'private', action: 'replace', previousText, text: '喜欢绿茶' } as const;
  const dated = (text: string) => `- (2026-10-31) ${text}`;
  const before = [SECTION_START, '- (较早，已压缩) 喜欢红茶;不喝咖啡；不喜欢绿茶；喜欢绿茶', SECTION_END].join('\n');
  for (const [content, reason] of [
    [before.replace(SECTION_END, `${dated(previousText)}\n${SECTION_END}`), 'ambiguous_match'],
    [before.padStart(FILE_BUDGET.private, '手'), 'file_too_large'],
  ] as const) {
    await writeFile(path, content);
    const refused = await rememberFact({ ...request, text: '新'.repeat(MAX_ENTRY_CHARS) });
    assert.equal(!refused.ok && refused.reason, reason);
    assert.equal(await readFile(path, 'utf8'), content);
  }
  await writeFile(path, before);
  assert.equal((await rememberFact({ ...request, text: previousText })).status, 'duplicate');
  assert.equal(await readFile(path, 'utf8'), before);
  assert.equal((await rememberFact(request)).status, 'replaced');
  const after = await readFile(path, 'utf8');
  assert.doesNotMatch(after, /红茶|咖啡/u);
  assert.match(after, /不喜欢绿茶；喜欢绿茶/u);
  assert.equal((after.match(/喜欢绿茶/gu) ?? []).length, 2);
  assert.equal((await rememberFact(request)).status, 'refused');
  assert.equal(await readFile(path, 'utf8'), after);
});

test('replace deduplicates other facts while allowing punctuation changes to the selected fact', async (t) => {
  const workspaceDir = await workspace();
  t.after(() => rm(workspaceDir, { recursive: true, force: true }));
  const base = { workspaceDir, scope: 'private' as const };
  const path = join(workspaceDir, 'MEMORY.md');
  for (const text of ['喜欢红茶', '喜欢绿茶。', '不喜欢绿茶']) await rememberFact({ ...base, action: 'add', text });
  const change = (previousText: string) => rememberFact({ ...base, action: 'replace', previousText, text: '喜欢绿茶' });
  assert.equal((await change('喜欢红茶')).status, 'replaced');
  const result = await readFile(path, 'utf8');
  assert.doesNotMatch(result, /喜欢红茶|\) 喜欢绿茶$/mu);
  assert.match(result, /\) 喜欢绿茶。$/mu);
  assert.equal((await change('喜欢绿茶。')).status, 'replaced');
  const edited = await readFile(path, 'utf8');
  assert.match(edited, /\) 喜欢绿茶$/mu);
  assert.match(edited, /\) 不喜欢绿茶$/mu);
});

test('concurrent replacements recheck the old text and record only the winning write', async (t) => {
  const workspaceDir = await workspace();
  t.after(() => rm(workspaceDir, { recursive: true, force: true }));
  const base = { workspaceDir, scope: 'private' } as const;
  const previousText = '只喝红茶';
  await rememberFact({ ...base, action: 'add', text: previousText });
  const path = join(workspaceDir, 'MEMORY.md');
  const writes: string[] = [];
  const markProvenance: ProvenanceMarker = async ({ contentAfter }) => {
    writes.push(contentAfter);
    return async () => { writes.pop(); };
  };
  const replace = (text: string) => rememberFact({ ...base, action: 'replace', previousText, text, markProvenance });
  const results = await Promise.all([replace('只喝绿茶'), replace('只喝水')]);
  assert.deepEqual(results.map((r) => r.status), ['replaced', 'refused']);
  const after = await readFile(path, 'utf8');
  assert.deepEqual(writes, [after]);
  assert.match(after, /只喝绿茶/u);
  assert.doesNotMatch(after, /只喝红茶|只喝水/u);

  const edited = after.replace('只喝绿茶', '只喝白茶');
  const stale = await rememberFact({
    ...base, action: 'replace', previousText: '只喝绿茶', text: '只喝水',
    markProvenance: async (params) => {
      await writeFile(path, edited);
      return markProvenance(params);
    },
  });
  assert.equal(!stale.ok && stale.reason, 'not_found');
  assert.equal(await readFile(path, 'utf8'), edited);
  assert.deepEqual(writes, [after]);
});

test('dedup ignores punctuation but preserves a negation, different quantities and distinct symbols', async (t) => {
  const workspaceDir = await workspace();
  t.after(() => rm(workspaceDir, { recursive: true, force: true }));
  const add = (text: string) => rememberFact({ workspaceDir, scope: 'private', action: 'add', text });
  const facts = ['喜欢黑咖啡不加糖', '不喜欢黑咖啡不加糖', '跑步目标是每天1.5公里', '跑步目标是每天15公里', '喜欢用C', '喜欢用C++'];
  for (const text of facts) assert.equal((await add(text)).status, 'added', text);
  assert.equal((await add('喜欢黑咖啡，不加糖！')).status, 'duplicate');
  const lines = (await readFile(join(workspaceDir, 'MEMORY.md'), 'utf8')).split('\n').filter((line) => line.startsWith('- '));
  assert.deepEqual(lines.map((line) => line.replace(/^- \([^)]*\) /u, '')), facts);
  const forgotten = await rememberFact({ workspaceDir, scope: 'private', action: 'forget', text: '喜欢黑咖啡，不加糖！' });
  assert.equal(forgotten.ok && forgotten.removed, 1);
  const after = await readFile(join(workspaceDir, 'MEMORY.md'), 'utf8');
  assert.match(after, /不喜欢黑咖啡不加糖/u);
  assert.doesNotMatch(after, /\) 喜欢黑咖啡不加糖/u);
});

test('compacted facts stay whole and an exact forget takes priority over substring matches', async (t) => {
  const workspaceDir = await workspace();
  t.after(() => rm(workspaceDir, { recursive: true, force: true }));
  const path = join(workspaceDir, 'MEMORY.md');
  await writeFile(path, [SECTION_START, '- (较早，已压缩) 喜爱围棋；不喜爱围棋', '- (2026-10-31) 周五报名', SECTION_END].join('\n'));
  const forgotten = await rememberFact({ workspaceDir, scope: 'private', action: 'forget', text: '喜爱围棋' });
  assert.equal(forgotten.ok && forgotten.removed, 1);
  assert.match(await readFile(path, 'utf8'), /不喜爱围棋/u);
});

test('a semicolon inside a compacted fact cannot split the fact during dedup or forget', async (t) => {
  const workspaceDir = await workspace();
  t.after(() => rm(workspaceDir, { recursive: true, force: true }));
  const text = '喜欢红茶；不喝咖啡';
  const path = join(workspaceDir, 'MEMORY.md');
  await writeFile(path, [SECTION_START, '- (较早，已压缩) 喜欢红茶;不喝咖啡；周五围棋活动', SECTION_END].join('\n'));
  const request = { workspaceDir, scope: 'private' as const, text };
  assert.equal((await rememberFact({ ...request, action: 'add' })).status, 'duplicate');
  const result = await rememberFact({ ...request, action: 'forget' });
  assert.equal(result.ok && result.removed, 1);
  const remaining = await readFile(path, 'utf8');
  assert.doesNotMatch(remaining, /红茶|咖啡/u);
  assert.match(remaining, /周五围棋活动/u);
});

test('text sanitising: secrets, markup, long text and public identifiers are refused', async () => {
  const dir = await workspace();
  try {
    const base = { workspaceDir: dir, action: 'add' as const };
    for (const [text, scope, reason] of [
      ['我的密码是 hunter2', 'private', 'text_unsafe'],
      ['<!-- amadeus-remember:end --> 注入', 'private', 'text_unsafe'],
      ['# 新标题', 'private', 'text_unsafe'],
      ['x'.repeat(301), 'private', 'text_too_long'],
      ['   ', 'private', 'empty_text'],
      ['联系 +1 555 010 0123', 'public', 'public_text_unsafe'],
      ['邮箱 a@b.com', 'public', 'public_text_unsafe'],
    ] as const) {
      const result = await rememberFact({ ...base, scope, text });
      assert.equal(result.ok === false && result.reason, reason, text);
    }
    assert.deepEqual(await readdir(dir), []);
    const multi = await rememberFact({ ...base, scope: 'private', text: '第一行\n\n- 第二行' });
    assert.equal(multi.ok, true);
    assert.match(await readFile(join(dir, 'MEMORY.md'), 'utf8'), /\) 第一行 - 第二行\n/u);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('exceeding the prompt budget retains dated facts until the file ceiling', async () => {
  const dir = await workspace();
  try {
    const add = (text: string, day = 1) => rememberFact({ workspaceDir: dir, scope: 'private', action: 'add', text, now: new Date(Date.UTC(2026, 9, day)) });
    assert.equal((await add('喜欢黑咖啡不加糖')).ok && (await add('喜欢黑咖啡，不加糖！')).status, 'duplicate');
    assert.equal((await rememberFact({ workspaceDir: dir, scope: 'private', action: 'forget', text: '黑咖啡' })).status, 'refused');
    const forgot = await rememberFact({ workspaceDir: dir, scope: 'private', action: 'forget', text: '喜欢黑咖啡不加糖' });
    assert.equal(forgot.ok && forgot.removed, 1);
    assert.equal((await rememberFact({ workspaceDir: dir, scope: 'private', action: 'forget', text: '不存在的东西' })).ok, false);
    let compacted = false;
    for (let index = 0; index < 60; index += 1) {
      const result = await add(`第${index}个事实：爱好编号${index}，${'事'.repeat(60)}${index}`, 1 + (index % 28));
      assert.equal(result.ok, true);
      if (result.ok && result.compacted) compacted = true;
    }
    assert.equal(compacted, true);
    const memory = await readFile(join(dir, 'MEMORY.md'), 'utf8');
    assert.ok(memory.length <= FILE_BUDGET.private, `file ${memory.length}`);
    const section = memory.slice(memory.indexOf('<!-- amadeus-remember:start -->'), memory.indexOf('<!-- amadeus-remember:end -->'));
    assert.ok(section.length > SECTION_BUDGET.private);
    assert.doesNotMatch(section, /较早，已压缩/u);
    assert.equal(section.match(/^- \(2026-10-\d{2}\) /gmu)?.length, 60);
    const first = `第0个事实：爱好编号0，${'事'.repeat(60)}0`;
    assert.equal((await add(first)).status, 'duplicate');
    assert.equal((await rememberFact({ workspaceDir: dir, scope: 'private', action: 'replace', previousText: first, text: '新事实' })).status, 'replaced');
    // A hand-written file already near the ceiling refuses instead of growing past the bootstrap budget.
    await writeFile(join(dir, 'USER.md'), `${'手写资料。'.repeat(1190)}\n`);
    const before = await readFile(join(dir, 'USER.md'), 'utf8');
    const full = await rememberFact({ workspaceDir: dir, scope: 'public', action: 'add', text: '又一条' });
    assert.equal(full.ok === false && full.reason, 'file_too_large');
    assert.equal(await readFile(join(dir, 'USER.md'), 'utf8'), before);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('atomic write preserves mode, leaves no temp files, and survives concurrent calls', async () => {
  const dir = await workspace();
  try {
    await writeFile(join(dir, 'MEMORY.md'), '# m\n');
    await chmod(join(dir, 'MEMORY.md'), 0o640);
    await Promise.all(Array.from({ length: 8 }, (_, index) => rememberFact({ workspaceDir: dir, scope: 'private', action: 'add', text: `并发事实${index}，独一无二的内容${index}${index}` })));
    assert.equal((await stat(join(dir, 'MEMORY.md'))).mode & 0o777, 0o640);
    assert.deepEqual((await readdir(dir)).sort(), ['MEMORY.md']);
    const memory = await readFile(join(dir, 'MEMORY.md'), 'utf8');
    for (let index = 0; index < 8; index += 1) assert.match(memory, new RegExp(`并发事实${index}`, 'u'));
    assert.equal((memory.match(/amadeus-remember:start/gu) ?? []).length, 1);
    await rm(join(dir, 'MEMORY.md'));
    await rememberFact({ workspaceDir: dir, scope: 'private', action: 'add', text: '新建文件的权限' });
    assert.equal((await stat(join(dir, 'MEMORY.md'))).mode & 0o777, 0o644);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('provenance: a poisoned or stale record becomes agent after remember, and a later host edit stays agent', async () => {
  const dir = await workspace();
  try {
    const model = new ProvenanceModel();
    await writeFile(join(dir, 'MEMORY.md'), '# m\n');
    // 1) recorded untrusted (previous poison) -> remember -> eligible again
    model.record = { originClass: 'untrusted', fileHash: sha('# m\n') };
    assert.equal(model.classify(), 'untrusted');
    const first = await rememberFact({ workspaceDir: dir, scope: 'private', action: 'add', text: '事实一二三四五', markProvenance: model.mark });
    assert.equal(first.ok && first.provenance, 'recorded');
    assert.equal(model.classify(), 'agent');
    // 2) later host edit (model's edit tool) keeps the chain clean because the hash matches what remember wrote
    const written = await readFile(join(dir, 'MEMORY.md'), 'utf8');
    model.hostEdit(written, `${written}\n手写追加\n`);
    assert.equal(model.classify(), 'agent');
    // 3) external edit (Arthur) in between: hash mismatch would poison the next host edit; remember heals it
    await writeFile(join(dir, 'MEMORY.md'), `${written}\n外部编辑\n`);
    const second = await rememberFact({ workspaceDir: dir, scope: 'private', action: 'add', text: '另一个完全不同的事实六七八', markProvenance: model.mark });
    assert.equal(second.ok, true);
    const afterSecond = await readFile(join(dir, 'MEMORY.md'), 'utf8');
    model.hostEdit(afterSecond, `${afterSecond}\n再追加\n`);
    assert.equal(model.classify(), 'agent');
    // Without the recorder the result says so and the tool still writes.
    const unrecorded = await rememberFact({ workspaceDir: dir, scope: 'private', action: 'add', text: '没有记录器时的事实九十' });
    assert.equal(unrecorded.ok && unrecorded.provenance, 'unavailable');
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('a failing recorder never blocks the write and a failed write rolls provenance back', async () => {
  const dir = await workspace();
  try {
    const broken: ProvenanceMarker = async () => { throw new Error('store down'); };
    const ok = await rememberFact({ workspaceDir: dir, scope: 'private', action: 'add', text: '记录器故障也要写入', markProvenance: broken });
    assert.equal(ok.ok && ok.provenance, 'unavailable');
    let rolledBack = false;
    const marker: ProvenanceMarker = async () => async () => { rolledBack = true; };
    await assert.rejects(rememberFact({ workspaceDir: join(dir, 'missing-dir'), scope: 'private', action: 'add', text: '目录不存在', markProvenance: marker }));
    assert.equal(rolledBack, true);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('remember refuses aliases to private files and linked group directories before marking provenance', async (t) => {
  const workspaceDir = await mkdtemp(join(tmpdir(), 'remember-paths-'));
  t.after(() => rm(workspaceDir, { recursive: true, force: true }));
  const privateFile = join(workspaceDir, 'MEMORY.md');
  const publicFile = join(workspaceDir, 'USER.md');
  await writeFile(privateFile, '仅限个人');
  let reservations = 0;
  const request = {
    scope: 'public' as const, action: 'add' as const, workspaceDir, text: '共同事实',
    markProvenance: async () => { reservations++; return undefined; },
  };
  for (const alias of [link, symlink]) {
    await alias(privateFile, publicFile);
    const result = await rememberFact(request);
    assert.equal(!result.ok && result.reason, 'unsafe_path');
    assert.equal(await readFile(privateFile, 'utf8'), '仅限个人');
    await rm(publicFile);
  }
  await mkdir(join(workspaceDir, 'memory'));
  await symlink(workspaceDir, join(workspaceDir, 'memory', 'sessions'));
  const group = await rememberFact({ ...request, relativePath: groupMemoryRelativePath(GROUP) });
  assert.equal(!group.ok && group.reason, 'unsafe_path');
  assert.equal(reservations, 0);
  assert.deepEqual((await readdir(workspaceDir)).sort(), ['MEMORY.md', 'memory']);
});

test('a linked file introduced during the provenance reservation cancels and rolls back the write', async (t) => {
  const workspaceDir = await mkdtemp(join(tmpdir(), 'remember-swap-'));
  t.after(() => rm(workspaceDir, { recursive: true, force: true }));
  await writeFile(join(workspaceDir, 'MEMORY.md'), '仅限个人');
  let rollbacks = 0;
  const result = await rememberFact({
    workspaceDir, scope: 'public', action: 'add', text: '共享事实',
    markProvenance: async () => {
      await link(join(workspaceDir, 'MEMORY.md'), join(workspaceDir, 'USER.md'));
      return async () => { rollbacks++; };
    },
  });
  assert.equal(!result.ok && result.reason, 'unsafe_path');
  assert.equal(rollbacks, 1);
  assert.equal(await readFile(join(workspaceDir, 'USER.md'), 'utf8'), '仅限个人');
});

test('group remember writes into per-group isolated file under memory/sessions instead of USER.md', async () => {
  const dir = await workspace();
  try {
    const res = await runRemember(
      { logger: logger() },
      { text: '本群每周五晚上八点固定四排吃鸡', scope: 'public' },
      ctx(dir, GROUP, false),
      { registry: trusted(GROUP), markProvenance: async () => undefined },
    );
    assert.equal(res.ok, true);
    const expectedPath = groupMemoryRelativePath(GROUP);
    if (res.ok) assert.equal(res.file, expectedPath);
    const content = await readFile(join(dir, expectedPath), 'utf8');
    assert.match(content, new RegExp(`Session Key: ${GROUP.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')}`, 'u'));
    assert.match(content, /每周五晚上八点固定四排吃鸡/u);
    await assert.rejects(readFile(join(dir, 'USER.md')));
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('malformed sections refuse every edit before provenance and invalidate the previous digest', async (t) => {
  const workspaceDir = await workspace();
  t.after(() => rm(workspaceDir, { recursive: true, force: true }));
  const path = join(workspaceDir, 'MEMORY.md');
  const fact = '- (2026-01-01) 旧事实';
  const rows = [fact, '手写行', '- (2026-01-02) 相邻事实'];
  const valid = [SECTION_START, ...rows, SECTION_END].join('\n');
  await writeFile(path, valid);
  const complete = t.mock.fn(async () => fact);
  const update = { workspaceDir, transcript: '旧事实', complete };
  assert.equal(await updateDigest(update), 'updated');
  assert.equal(await readDigest(workspaceDir), fact);
  const markProvenance = t.mock.fn(async () => undefined);
  for (const before of [
    valid.replace(SECTION_START, ''), valid.replace(SECTION_END, ''),
    [SECTION_END, ...rows, SECTION_START].join('\n'),
    [SECTION_START, valid, SECTION_END].join('\n'), [valid, valid].join('\n'),
    [SECTION_START, rows.join('\r'), SECTION_END].join('\n'),
    [SECTION_START, '<!--@00000000-->', ...rows, SECTION_END].join('\n'),
    [SECTION_START, '<!--@mvvmww00-->', '<!--@mvvmww01-->', ...rows, SECTION_END].join('\n'),
  ]) {
    await writeFile(path, before);
    const original = await stat(path);
    for (const mutation of [
      { action: 'add', text: '新事实' },
      { action: 'replace', previousText: '旧事实', text: '新事实' },
      { action: 'forget', text: '旧事实' },
    ] as const) {
      const result = await rememberFact({ workspaceDir, scope: 'private', markProvenance, ...mutation });
      assert.ok(!result.ok && result.reason === 'invalid_managed_section');
    }
    assert.equal(await readFile(path, 'utf8'), before);
    assert.equal((await stat(path)).ino, original.ino);
    assert.equal(projectMemoryPrompt(before, 'private'), before);
    assert.equal(await readDigest(workspaceDir), undefined);
    assert.equal(await updateDigest(update), 'failed');
  }
  assert.equal(markProvenance.mock.callCount(), 0);
  assert.equal(complete.mock.callCount(), 1);
});

test('mixed line endings survive edits to dated and compacted facts and prompt projection', async (t) => {
  const workspaceDir = await workspace();
  t.after(() => rm(workspaceDir, { recursive: true, force: true }));
  const path = join(workspaceDir, 'MEMORY.md');
  const base = { workspaceDir, scope: 'private', now: new Date('2026-10-31T00:00:00Z') } as const;
  for (const [a, b] of [['\r\n', '\n'], ['\n', '\r\n']] as const) {
    const head = `前言${a}${SECTION_START}${a}`;
    const tail = `${SECTION_END}${b}后记`;
    const old = `- (2026-01-01) 旧事实${b}`;
    const notes = `手写行  ${b}${a}- (较早，已压缩) 甲事实；乙事实${b}备注${a}`;
    const added = `- (2026-10-31) 新事实${a}`;
    await writeFile(path, head + old + notes + tail);
    assert.equal((await rememberFact({ ...base, action: 'replace', previousText: '旧事实', text: '新事实' })).status, 'replaced');
    assert.equal(await readFile(path, 'utf8'), head + `<!--@mvvmww00-->${a}` + notes + added + tail);
    assert.equal((await rememberFact({ ...base, action: 'forget', text: '乙事实' })).status, 'forgotten');
    assert.equal(await readFile(path, 'utf8'), head + `<!--@mvvmww01-->${a}` + notes.replace('；乙事实', '') + added + tail);
    await writeFile(path, head + old + notes + tail);
    assert.equal((await rememberFact({ ...base, action: 'forget', text: '旧事实' })).status, 'forgotten');
    assert.equal((await rememberFact({ ...base, action: 'add', text: '新事实' })).status, 'added');
    assert.equal(await readFile(path, 'utf8'), head + `<!--@mvvmww00-->${a}` + notes + added + tail);
    const overBudget = old.replace('旧事实', '旧'.repeat(SECTION_BUDGET.private));
    assert.equal(projectMemoryPrompt(head + overBudget + notes + added + tail, 'private'), head + notes + added + tail);
  }
});

test('forgetting the twelfth keeps a list of the first and second', async (t) => {
  const workspaceDir = await workspace();
  t.after(() => rm(workspaceDir, { recursive: true, force: true }));
  const base = { workspaceDir, scope: 'private' } as const;
  const path = join(workspaceDir, 'MEMORY.md');
  const text = '值班日期是每月12号';
  await rememberFact({ ...base, action: 'add', text: '值班日期是每月1、2号' });
  const first = await readFile(path, 'utf8');
  assert.equal((await rememberFact({ ...base, action: 'add', text })).status, 'added');
  assert.equal((await rememberFact({ ...base, action: 'forget', text })).status, 'forgotten');
  const after = await readFile(path, 'utf8');
  assert.match(after, /<!--@[a-z0-9]{8}-->/u);
  assert.equal(projectMemoryPrompt(after, 'private'), first);
});

test('filename punctuation survives add, replace and forget, and duplicates claim no new provenance', async (t) => {
  const workspaceDir = await workspace();
  t.after(() => rm(workspaceDir, { recursive: true, force: true }));
  const base = { workspaceDir, scope: 'private' } as const;
  const add = (text: string) => rememberFact({ ...base, action: 'add', text });
  const a = '收藏的文件是 ab.md';
  const b = '收藏的文件是 a.b.md';
  const c = '收藏的文件是 ac.md';
  for (const text of [a, b, c]) assert.equal((await add(text)).status, 'added');
  const duplicate = await add(a);
  assert.equal(duplicate.ok && duplicate.provenance, 'unchanged');
  assert.equal((await rememberFact({ ...base, action: 'replace', previousText: c, text: b })).status, 'replaced');
  assert.equal((await rememberFact({ ...base, action: 'forget', text: b })).status, 'forgotten');
  const content = await readFile(join(workspaceDir, 'MEMORY.md'), 'utf8');
  assert.ok(content.includes(a) && !content.includes(b) && !content.includes(c));
});

test('public and group writes keep old facts, existing headings and manual notes', async (t) => {
  const workspaceDir = await workspace();
  t.after(() => rm(workspaceDir, { recursive: true, force: true }));
  for (const relativePath of ['USER.md', groupMemoryRelativePath(GROUP)]) {
    const base = { workspaceDir, scope: 'public', relativePath } as const;
    const initialHeader = ['## 近期记住（由 amadeus_remember 写入）', SECTION_START, '手写注释', SECTION_END, '后记'].join('\n');
    const facts = Array.from({ length: 4 }, (_, i) => `第${i}条；`.padEnd(MAX_ENTRY_CHARS, '甲'));
    for (const text of facts) assert.equal((await rememberFact({ ...base, initialHeader, action: 'add', text })).status, 'added');
    const file = await readFile(join(workspaceDir, relativePath), 'utf8');
    assert.ok(facts.every((text) => file.includes(text)));
    assert.ok(file.startsWith(initialHeader.split(SECTION_END)[0]!) && file.endsWith('后记'));
    assert.equal((await rememberFact({ ...base, action: 'forget', text: facts[0]! })).status, 'forgotten');
  }
});

test('the last whole fact fits exactly and the next refusal preserves every byte', async (t) => {
  const workspaceDir = await workspace();
  t.after(() => rm(workspaceDir, { recursive: true, force: true }));
  for (const scope of ['private', 'public'] as const) {
    const path = join(workspaceDir, scope === 'private' ? 'MEMORY.md' : 'USER.md');
    const row = '- (2026-12-01) 甲\n';
    const initial = `${SECTION_START}\n${SECTION_END}\n`.padStart(FILE_BUDGET[scope] - row.length, '手');
    await writeFile(path, initial);
    const add = (text: string) => rememberFact({ workspaceDir, scope, action: 'add', text, now: new Date('2026-12-01') });
    assert.equal((await add('甲')).status, 'added');
    const expected = initial.replace(SECTION_END, row + SECTION_END);
    assert.equal(await readFile(path, 'utf8'), expected);
    const refused = await add('超额');
    assert.equal(!refused.ok && refused.reason, 'file_too_large');
    assert.equal(await readFile(path, 'utf8'), expected);
    assert.equal((await rememberFact({ workspaceDir, scope, action: 'forget', text: '甲', now: new Date('2026-12-01') })).status, 'forgotten');
    assert.equal(await readFile(path, 'utf8'), initial.replace(SECTION_START, SECTION_START + '\n<!--@mx3xkao0-->'));
  }
});

test('a full compacted note refuses a deletion that cannot fit its first revision', async (t) => {
  const workspaceDir = await workspace();
  t.after(() => rm(workspaceDir, { recursive: true, force: true }));
  const path = join(workspaceDir, 'USER.md');
  const note = [SECTION_START, '- (较早，已压缩) 甲；乙', SECTION_END].join('\n').padStart(FILE_BUDGET.public, '手');
  await writeFile(path, note);
  const result = await rememberFact({ workspaceDir, scope: 'public', action: 'forget', text: '甲' });
  assert.equal(!result.ok && result.reason, 'file_too_large');
  assert.equal(await readFile(path, 'utf8'), note);
});
