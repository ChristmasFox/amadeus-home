import assert from 'node:assert/strict';
import test from 'node:test';
import type { OpenClawPluginApi } from 'openclaw/plugin-sdk/core';
import {
  createPathClassifier,
  privateSessionTargetHidden,
  redactPrivateRetrieval,
  redactToolResultMessage,
  registerPrivateMemoryGuard,
  structuralMemoryVisibility,
  visibilityFromHeader,
} from '../src/private-memory.js';
import { link, mkdtemp, mkdir, readFile, writeFile, rename, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { groupMemoryRelativePath } from '../src/remember.js';
import { groupMemoryHeader, rememberFact, SECTION_END, SECTION_START } from '../src/memory-store.js';

const OWNER = '15550100123';
const DM = 'agent:main:whatsapp:secondary:direct:+15550100123';
const OTHER_DM = 'agent:main:whatsapp:secondary:direct:+15550100999';
const GROUP = 'agent:main:whatsapp:secondary:group:120363000000000000@g.us';
const PRIVATE_SNIPPET = 'PRIVATE-MEMORY-SNIPPET';
const SHARED_SNIPPET = 'SHARED-NOTE';

test('structural paths keep shared notes and hide the private memory file', () => {
  assert.equal(structuralMemoryVisibility('MEMORY.md'), 'private');
  assert.equal(structuralMemoryVisibility('notes/memory.md'), 'private');
  assert.equal(structuralMemoryVisibility('.amadeus-private/owner-dm-preferences.md'), 'private');
  assert.equal(structuralMemoryVisibility('memory/dreaming/light/2026-11-10.md'), 'private');
  assert.equal(structuralMemoryVisibility('USER.md'), 'shared');
  assert.equal(structuralMemoryVisibility('memory/2026-10-19-squad-group.md'), 'shared');
  assert.equal(structuralMemoryVisibility('memory/2026-10-31-1032.md'), 'unknown');
});

test('a session log header follows the session kind', () => {
  assert.equal(visibilityFromHeader(`- **Session Key**: ${DM}`), 'private');
  assert.equal(visibilityFromHeader(`- **Session Key**: ${GROUP}`), 'shared');
  assert.equal(visibilityFromHeader('no session key here'), 'unknown');
});

test('direct session targets are hidden outside the owner direct session', () => {
  assert.equal(privateSessionTargetHidden(GROUP, DM, OWNER), true);
  assert.equal(privateSessionTargetHidden(OTHER_DM, DM, OWNER), true);
  assert.equal(privateSessionTargetHidden(DM, OTHER_DM, OWNER), true);
  assert.equal(privateSessionTargetHidden(DM, DM, OWNER), false);
  assert.equal(privateSessionTargetHidden(GROUP, 'current', OWNER), false);
  assert.equal(privateSessionTargetHidden(GROUP, GROUP, OWNER), false);
  assert.equal(privateSessionTargetHidden(DM, DM, undefined), true);
});

test('history checks the complete WhatsApp identity of both caller and target', () => {
  const direct = 'agent:main:whatsapp:direct:';
  for (const peer of [OWNER, `whatsapp:+${OWNER}@s.whatsapp.net`, `jid:${OWNER}@c.us`, `user:${OWNER}`, `peer:+${OWNER}`]) {
    assert.equal(privateSessionTargetHidden(DM, direct + peer, OWNER), false, peer);
  }
  for (const key of [`agent:main:telegram:direct:${OWNER}`, direct + 'other' + OWNER,
    DM + '@lid', DM + '@other.test', DM + ':thread:wrong', DM + '@s.whatsapp.net:extra']) {
    assert.equal(privateSessionTargetHidden(DM, key, OWNER), true, key);
    assert.equal(privateSessionTargetHidden(key, DM, OWNER), true, key);
  }
});

test('search hits and long-form reads drop private memory and keep shared notes', () => {
  const isPrivate = (path: string) => structuralMemoryVisibility(path) === 'private';
  const payload = {
    results: [
      { path: 'MEMORY.md', snippet: PRIVATE_SNIPPET, score: 0.9 },
      { path: 'USER.md', snippet: SHARED_SNIPPET, score: 0.4 },
      { path: 'memory/2026-10-19-squad-group.md', snippet: 'group note', score: 0.2 },
      { sessionKey: DM, snippet: PRIVATE_SNIPPET, score: 0.8 },
    ],
  };
  const redacted = redactPrivateRetrieval(payload, isPrivate, GROUP, OWNER);
  assert.equal(redacted.removed, 2);
  assert.deepEqual((redacted.value as { results: Array<{ path?: string; sessionKey?: string }> }).results.map((item) => item.path ?? item.sessionKey), ['USER.md', 'memory/2026-10-19-squad-group.md']);
  const read = redactPrivateRetrieval({ path: 'MEMORY.md', text: PRIVATE_SNIPPET }, isPrivate, OTHER_DM, OWNER);
  assert.equal(read.removed, 1);
  assert.equal((read.value as { text: string }).text, '');
  assert.equal((read.value as { status: string }).status, 'unavailable');
  const ownerRead = redactPrivateRetrieval({ path: 'MEMORY.md', text: PRIVATE_SNIPPET }, isPrivate, DM, OWNER);
  assert.equal(ownerRead.removed, 1, 'the helper itself does not grant access');
});

test('a persisted tool result keeps shared hits only', () => {
  const message = {
    content: [{ type: 'text', text: JSON.stringify({ results: [{ path: 'MEMORY.md', snippet: PRIVATE_SNIPPET }, { path: 'USER.md', snippet: SHARED_SNIPPET }] }, null, 2) }],
    details: { results: [{ path: 'MEMORY.md', snippet: PRIVATE_SNIPPET }, { path: 'USER.md', snippet: SHARED_SNIPPET }] },
  };
  const redacted = redactToolResultMessage(message, (path) => path === 'MEMORY.md', GROUP, OWNER);
  assert.equal(redacted.removed, 2);
  const text = (redacted.message.content as Array<{ text: string }>)[0]!.text;
  assert.equal(text.includes(PRIVATE_SNIPPET), false);
  assert.equal(text.includes(SHARED_SNIPPET), true);
  assert.equal(JSON.stringify(redacted.message.details).includes(PRIVATE_SNIPPET), false);
});

test('header classification reads a session log and fails closed when it cannot', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'private-memory-'));
  try {
    await mkdir(join(dir, 'memory'), { recursive: true });
    await writeFile(join(dir, 'memory', 'direct.md'), `# Session\n- **Session Key**: ${DM}\n`);
    await writeFile(join(dir, 'memory', 'group.md'), `# Session\n- **Session Key**: ${GROUP}\n`);
    await writeFile(join(dir, 'memory', 'large.md'), `${'长'.repeat(700)}\n- **Session Key**: ${GROUP}\n`);
    const classify = createPathClassifier([dir]);
    assert.equal(classify('memory/direct.md'), true);
    assert.equal(classify('memory/group.md'), false);
    assert.equal(classify('memory/large.md'), true, 'the first 1800 bytes contain no session header');
    assert.equal(classify('memory/missing.md'), true);
    assert.equal(classify('USER.md'), false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

function setup(
  ownerDigits: () => Promise<string | undefined> = async () => OWNER,
  config: unknown = { agents: { defaults: { workspace: tmpdir() } } },
  ownerDigitsSync: () => string | undefined = () => OWNER,
) {
  const hooks = new Map<string, (...args: any[]) => any>();
  const logs: string[] = [];
  const api = {
    logger: { info: (message: string) => logs.push(message) },
    on: (name: string, handler: never) => { hooks.set(name, handler); },
    config,
  } as unknown as OpenClawPluginApi;
  registerPrivateMemoryGuard(api, {
    ownerDigits, ownerDigitsSync,
    classifyPath: (path) => path === 'MEMORY.md' || path.endsWith('/MEMORY.md'),
  });
  return { hooks, logs };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

test('the live keyword reader only supplies current managed notes from the active workspace', async (t) => {
  const workspaceDir = await mkdtemp(join(tmpdir(), 'memory-keyword-'));
  t.after(() => rm(workspaceDir, { recursive: true, force: true }));
  const group = groupMemoryRelativePath(GROUP);
  const other = groupMemoryRelativePath(GROUP + '-other');
  const config = { agents: { defaults: { workspace: workspaceDir } } };
  let owner: string | undefined = OWNER;
  setup(async () => owner, config);
  await mkdir(join(workspaceDir, 'memory/sessions'), { recursive: true });
  for (const path of ['MEMORY.md', 'USER.md', group, other]) {
    await writeFile(join(workspaceDir, path), [SECTION_START, '- (2026-12-12) 备注 ' + path, SECTION_END].join('\n'));
  }
  const read = Reflect.get(globalThis, '__amadeusReadVisibleNotesV1');
  const visible = async (sessionKey: string | undefined, overrides = {}) => {
    const notes = await read({ workspaceDir, agentId: 'main', sessionKey, ...overrides });
    for (const note of notes) {
      assert.equal(note.content, await readFile(join(workspaceDir, note.path), 'utf8'));
      assert.equal(note.size, Buffer.byteLength(note.content));
      assert.ok(note.mtimeMs > 0);
    }
    return notes.map((note: { path: string }) => note.path).sort();
  };
  assert.deepEqual(await visible(DM), ['MEMORY.md', 'USER.md']);
  assert.deepEqual(await visible(OTHER_DM), ['USER.md']);
  assert.deepEqual(await visible(GROUP), ['USER.md', group]);
  assert.deepEqual(await visible(undefined), []);
  assert.deepEqual(await visible(DM, { workspaceDir: tmpdir() }), []);
  assert.deepEqual(await visible(DM, { agentId: 'other' }), []);
  owner = undefined;
  assert.deepEqual(await visible(DM), ['USER.md']);
  await writeFile(join(workspaceDir, 'USER.md'), 'unmanaged content');
  assert.deepEqual(await visible(GROUP), [group]);
  for (const alias of [link, symlink]) {
    await rm(join(workspaceDir, group));
    await alias(join(workspaceDir, 'MEMORY.md'), join(workspaceDir, group));
    assert.deepEqual(await visible(GROUP), []);
  }
  await rm(join(workspaceDir, group));
  await writeFile(join(workspaceDir, group), [SECTION_START, '长'.repeat(6001), SECTION_END].join('\n'));
  assert.deepEqual(await visible(GROUP), []);
  const content = [SECTION_START, ...Array.from({length:400}, (_,i)=>`- (2026-12-12) 读书会第${i}次合影`), SECTION_END].join('\n');
  await writeFile(join(workspaceDir, group), groupMemoryHeader('other') + content);
  assert.deepEqual(await visible(GROUP), []);
  await writeFile(join(workspaceDir, group), groupMemoryHeader(GROUP) + content);
  assert.deepEqual(await visible(GROUP), [group]);
  assert.deepEqual(await visible(OTHER_DM), []);
});

type Hit = { source: string; path?: string; score?: number; sessionKey?: string; snippet?: string; startLine?: number; endLine?: number };
type Chunk = { startLine: number; endLine: number; text: string };

const sdkModule = (file: string) => import(new URL('../node_modules/openclaw/dist/' + file, import.meta.url).href);

async function nativeChunks(workspace: string, path: string): Promise<Hit[]> {
  const { i: chunkMarkdown } = await sdkModule('internal-Gju16AIr.mjs');
  const content = await readFile(join(workspace, path), 'utf8');
  const chunks: Chunk[] = chunkMarkdown(content, { tokens: 400, overlap: 80, perEntry: !path.startsWith('memory/') });
  return chunks.map(({ startLine, endLine, text }) => ({ source: 'memory', path, startLine, endLine, snippet: text }));
}

async function nativeSearch(hits: Hit[], sessionKey: string | undefined, limit: number, options: {
  runtime?: object;
  query?: string;
  workspaceDir?: string | undefined;
  agentId?: string;
} = {}) {
  const { runtime = globalThis, agentId = 'main' } = options;
  const workspaceDir = 'workspaceDir' in options ? options.workspaceDir : tmpdir();
  const patch = await import(new URL('../../../scripts/patch-openclaw-memory-core.mjs', import.meta.url).href);
  const bundle = await readFile(new URL('../node_modules/openclaw/dist/tools-CsMTOSB6.mjs', import.meta.url), 'utf8');
  const source = patch.patchMemorySearchFtsStatusSource(bundle);
  const start = source.indexOf('const MEMORY_SEARCH_POST_FILTER_MAX_CANDIDATES');
  const end = source.indexOf('//#endregion', source.indexOf('async function finalizeMemorySearchToolQuery'));
  const execute = new Function('globalThis', 'resolveMemoryIndexIdentityDiagnostic', 'filterMemorySearchHitsBySessionVisibility',
    'amadeusChunkMarkdown', 'amadeusSearchConfig', 'amadeusTruncate', 'stripMemoryAnnotationCarriers',
    source.slice(start, end) + ';return executeMemorySearchToolQuery;')(
    runtime, () => undefined, ({ hits }: { hits: Hit[] }) => hits.filter((hit) => hit.path !== 'sessions/hidden.jsonl'),
    (await sdkModule('internal-Gju16AIr.mjs')).i, (await sdkModule('memory-search-DY_i_lKB.mjs')).t,
    (await sdkModule('utf16-slice-D_ngcYKd.mjs')).r, (await sdkModule('curated-annotations-DM9mz8Th.mjs')).a,
  );
  const windows: number[] = [];
  const partials: Hit[][] = [];
  const manager = {
    status: () => ({ workspaceDir, sourceCounts: [{ source: 'sessions', chunks: 15 }] }),
    search: async (_query: string, options: { maxResults: number; onPartialResults(hits: Hit[]): void }) => {
      windows.push(options.maxResults);
      const candidates = hits.slice(0, options.maxResults);
      options.onPartialResults(candidates);
      await new Promise<void>((resolve) => setImmediate(resolve));
      return candidates;
    },
  };
  const result = await execute({
    initialManager: { manager }, signal: new AbortController().signal,
    visibility: { cfg: {}, agentId },
    query: { sessionKey, text: options.query, resultLimit: limit, defaultSources: [...new Set(hits.map((hit) => hit.source))] },
    onPartialResults(value: { rawResults: Hit[] } | null) { if (value) partials.push(value.rawResults); },
  });
  return { full: result.rawResults as Hit[], partials, windows };
}

test('native memory search filters before truncating both complete and partial results', async () => {
  setup();
  const owner = { source: 'memory', path: 'MEMORY.md', score: 1 };
  const other = { source: 'memory', path: groupMemoryRelativePath(GROUP + '-other'), score: 0.9 };
  const shared = { source: 'memory', path: 'USER.md', score: 0.8 };
  const group = { source: 'memory', path: groupMemoryRelativePath(GROUP), score: 0.7 };
  const hits = [owner, other, shared, group];
  for (const [key, visible] of [[GROUP, [shared, group]], [DM, [owner, shared]], [OTHER_DM, [shared]], [undefined, [shared]]] as const) {
    assert.deepEqual(await nativeSearch(hits, key, 2), { full: visible, partials: [visible], windows: [200] });
  }
  setup(async () => { throw new Error('owner unavailable'); });
  assert.deepEqual((await nativeSearch(hits, DM, 2)).full, [shared]);
  const malformed = [{ source: 'memory' }, { source: 'memory', path: ' ' }, { ...shared, sessionKey: DM }];
  assert.deepEqual((await nativeSearch(malformed, GROUP, 2)).full, []);
  assert.deepEqual((await nativeSearch(hits, GROUP, 120)).windows, [200]);
  assert.deepEqual((await nativeSearch([shared, shared], GROUP, 1)).full, [shared]);
});

test('one search can reach a shared hit below a private prefix and stops reading at the limit', async () => {
  const checked: string[] = [];
  registerPrivateMemoryGuard({
    config: { agents: { defaults: { workspace: tmpdir() } } },
    on() {},
  } as unknown as OpenClawPluginApi, {
    ownerDigits: async () => undefined,
    classifyPath(path) { checked.push(path); return path !== 'USER.md'; },
  });
  const hits = ['MEMORY.md', 'memory/a.md', 'memory/b.md', 'USER.md', 'memory/unused.md'].map((path) => ({ source: 'memory', path }));
  const result = await nativeSearch(hits, GROUP, 1);
  assert.deepEqual(result.full, [hits[3]]);
  assert.deepEqual(result.partials, [result.full]);
  assert.equal(result.windows.length, 1);
  assert.ok(!checked.includes('memory/unused.md'));
});

test('search suppresses obsolete remember snippets before the index catches up, including partial results', async (t) => {
  const workspaceDir = await mkdtemp(join(tmpdir(), 'remember-index-'));
  t.after(() => rm(workspaceDir, { recursive: true, force: true }));
  setup(async () => OWNER, { agents: { defaults: { workspace: workspaceDir } } });
  const old = '午饭前只喝茶';
  const next = '午饭前只喝水';
  const fallback = { source: 'memory', path: 'memory/public-group.md', snippet: 'public', startLine: 1, endLine: 1 };
  await mkdir(join(workspaceDir, 'memory'));
  await writeFile(join(workspaceDir, fallback.path), fallback.snippet);
  for (const [sessionKey, path] of [[DM, 'MEMORY.md'], [OTHER_DM, 'USER.md'], [GROUP, groupMemoryRelativePath(GROUP)]] as const) {
    const request = { workspaceDir, scope: path === 'MEMORY.md' ? 'private' as const : 'public' as const,
      relativePath: path, now: new Date('2026-10-31') };
    const check = async (first: Hit, current: boolean) => {
      const result = await nativeSearch([first, fallback], sessionKey, 1, { workspaceDir });
      assert.deepEqual(result.full, [current ? first : fallback]);
      assert.deepEqual(result.partials, [result.full]);
    };
    const snapshot = async (text: string) => {
      const hit = (await nativeChunks(workspaceDir, path)).find((h) => h.snippet?.includes(text));
      assert.ok(hit);
      return hit;
    };
    assert.equal((await rememberFact({ ...request, action: 'add', text: old })).ok, true);
    const before = await snapshot(old);
    await check(before, true);
    assert.equal((await rememberFact({ ...request, action: 'replace', previousText: old, text: next })).ok, true);
    await check(before, false);
    const after = await snapshot(next);
    await check(after, true);
    assert.equal((await rememberFact({ ...request, action: 'forget', text: next })).ok, true);
    await check(after, false);
  }
});

test('a replacement starting with the old sentence cannot validate the old chunk', async (t) => {
  const workspaceDir = await mkdtemp(join(tmpdir(), 'remember-prefix-'));
  t.after(() => rm(workspaceDir, { recursive: true, force: true }));
  setup(async () => OWNER, { agents: { defaults: { workspace: workspaceDir } } });
  const request = { workspaceDir, scope: 'private' as const, now: new Date('2026-12-12') };
  const previousText = '周一开会';
  for (const text of [previousText, '周二放假']) await rememberFact({ ...request, action: 'add', text });
  const before = (await nativeChunks(workspaceDir, 'MEMORY.md')).filter((h) => h.snippet?.includes(previousText));
  assert.equal(before.length, 1);
  const result = await rememberFact({ ...request, action: 'replace', previousText, text: '周一开会的安排已取消' });
  assert.equal(result.ok, true);
  assert.deepEqual((await nativeSearch(before, DM, 1, { workspaceDir })).full, []);
});

test('a legacy compacted continuation survives native chunk overlap only while its source fact exists', async (t) => {
  const workspaceDir = await mkdtemp(join(tmpdir(), 'remember-continuation-'));
  t.after(() => rm(workspaceDir, { recursive: true, force: true }));
  setup(async () => OWNER, { agents: { defaults: { workspace: workspaceDir } } });
  const request = { workspaceDir, scope: 'private' as const };
  const facts = [1, 2].map((index) => String(index) + '字'.repeat(212) + '偏好' + index + '已失效');
  await writeFile(join(workspaceDir, 'MEMORY.md'), [SECTION_START, `- (较早，已压缩) ${facts.join('；')}`, SECTION_END].join('\n'));
  const before = (await nativeChunks(workspaceDir, 'MEMORY.md')).filter((h) => h.snippet?.includes('偏好2已失效'));
  assert.equal(before.length, 1);
  assert.ok(!before[0]?.snippet?.startsWith('- '));
  assert.deepEqual((await nativeSearch(before, DM, 1, { workspaceDir })).full, before);
  assert.equal((await rememberFact({ ...request, action: 'forget', text: facts[1]! })).ok, true);
  const result = await nativeSearch(before, DM, 1, { workspaceDir });
  assert.deepEqual(result.full, []);
  assert.deepEqual(result.partials, [[]]);
});

test('a carried group fact returns its full source line once in either ranking order', async (t) => {
  const workspaceDir = await mkdtemp(join(tmpdir(), 'group-overlap-'));
  t.after(() => rm(workspaceDir, { recursive: true, force: true }));
  setup(async () => OWNER, { agents: { defaults: { workspace: workspaceDir } } });
  const file = groupMemoryRelativePath(GROUP);
  await mkdir(join(workspaceDir, 'memory/sessions'), { recursive: true });
  const fact = '- (2026-09-01) 第零号样本 ' + '短句用于回放'.repeat(42) + ' 青玉瓷';
  const neighbor = '- (2026-09-01) ' + '另一条记录'.repeat(52);
  const content = [SECTION_START, fact, neighbor, SECTION_END].join('\n');
  await writeFile(join(workspaceDir, file), content);
  const [full, carried] = await nativeChunks(workspaceDir, file);
  assert.ok(full && carried);
  assert.ok(full.snippet?.includes(fact) && carried.snippet?.includes('青玉瓷') && !carried.snippet.includes(fact));
  const options = { workspaceDir, query: '青玉瓷' };
  const cases: [Hit[], number][] = [[[carried], 1], [[carried, full], 1], [[carried, full], 2], [[full, carried], 2]];
  for (const [hits, limit] of cases) {
    const result = await nativeSearch(hits, GROUP, limit, options);
    assert.deepEqual(result.full, [{ ...full, startLine: 2, endLine: 2, snippet: fact }]);
    assert.deepEqual(result.partials, [result.full]);
  }
  const unrelated = await nativeSearch([carried], GROUP, 1, { workspaceDir, query: '第零号' });
  assert.deepEqual(unrelated.full, [carried]);
  await writeFile(join(workspaceDir, file), content.replace('青玉瓷', '白瓷瓶'));
  const stale = await nativeSearch([carried, full], GROUP, 2, options);
  assert.deepEqual(stale.full, []);
  assert.deepEqual(stale.partials, [[]]);
});

test('group snippets recover a full query past the cutoff despite earlier token matches', async (t) => {
  const workspaceDir = await mkdtemp(join(tmpdir(), 'group-query-'));
  t.after(() => rm(workspaceDir, { recursive: true, force: true }));
  setup(async () => OWNER, { agents: { defaults: { workspace: workspaceDir } } });
  const file = groupMemoryRelativePath(GROUP);
  await mkdir(join(workspaceDir, 'memory/sessions'), { recursive: true });
  const expected = '- (2026-09-01) C# A-A École du soir';
  const lines = [SECTION_START, ...['C ', 'A.A ', 'École '].map(word => '- (2026-09-01) ' + word.padEnd(256, 'z')), expected, SECTION_END];
  await writeFile(join(workspaceDir, file), lines.join('\n'));
  const [chunk] = await nativeChunks(workspaceDir, file);
  assert.ok(chunk && chunk.snippet && chunk.snippet.includes(expected));
  const hit = { ...chunk, snippet: chunk.snippet.slice(0, 700) };
  for (const query of ['C#', 'A-A', 'e\u0301cole DU', 'soir école']) {
    const result = await nativeSearch([hit], GROUP, 1, { workspaceDir, query });
    assert.deepEqual(result.full, [{ ...hit, startLine: 5, endLine: 5, snippet: expected }]);
    assert.deepEqual(result.partials, [result.full]);
  }
});

test('group snippet localization tokenizes before case folding, including dotted capital I', async (t) => {
  const workspaceDir = await mkdtemp(join(tmpdir(), 'group-lookup-'));
  t.after(() => rm(workspaceDir, { recursive: true, force: true }));
  setup(async () => OWNER, { agents: { defaults: { workspace: workspaceDir } } });
  const file = groupMemoryRelativePath(GROUP);
  await mkdir(join(workspaceDir, 'memory/sessions'), { recursive: true });
  const expected = '- (2026-09-01) İzmir';
  const lines = [SECTION_START, ...['izmir', 'cedar', 'willow'].map(word => '- (2026-09-01) ' + word.padEnd(256, 'z')), expected, SECTION_END];
  await writeFile(join(workspaceDir, file), lines.join('\n'));
  const [chunk] = await nativeChunks(workspaceDir, file);
  assert.ok(chunk && chunk.snippet && chunk.snippet.includes(expected));
  const hit = { ...chunk, snippet: chunk.snippet.slice(0, 700) };
  const result = await nativeSearch([hit], GROUP, 1, { workspaceDir, query: 'İzmir' });
  assert.deepEqual(result.full, [{ ...hit, startLine: 5, endLine: 5, snippet: expected }]);
  assert.deepEqual(result.partials, [result.full]);
});

test('a truncated native hit must match the current lines of a regular workspace file', async (t) => {
  const workspaceDir = await mkdtemp(join(tmpdir(), 'memory-truncated-'));
  t.after(() => rm(workspaceDir, { recursive: true, force: true }));
  setup(async () => OWNER, { agents: { defaults: { workspace: workspaceDir } } });
  const manager = await readFile(new URL('../node_modules/openclaw/dist/extensions/memory-core/manager-runtime.js', import.meta.url), 'utf8');
  const limits = [...manager.matchAll(/const SNIPPET_MAX_CHARS(?:\$\d+)? = (\d+);/gu)].map((match) => Number(match[1]));
  assert.deepEqual([...new Set(limits)], [700]);
  const text = 'a'.repeat(699) + '😀' + 'b'.repeat(120);
  const path = join(workspaceDir, 'USER.md');
  await writeFile(path, text);
  const [chunk] = await nativeChunks(workspaceDir, 'USER.md');
  assert.ok(chunk);
  assert.equal(chunk.snippet, text);
  const hit = { ...chunk, snippet: text.slice(0, 699) };
  const search = () => nativeSearch([hit], GROUP, 1, { workspaceDir });
  assert.deepEqual((await search()).full, [hit]);
  await writeFile(path, text.replace('a', 'z'));
  assert.deepEqual((await search()).full, []);
  await rm(path);
  await symlink(join(workspaceDir, 'MEMORY.md'), path);
  await writeFile(join(workspaceDir, 'MEMORY.md'), text);
  assert.deepEqual((await search()).full, []);
  await rm(path);
  await link(join(workspaceDir, 'MEMORY.md'), path);
  assert.deepEqual((await search()).full, []);
});

test('native memory search preserves session filtering and fails closed without the guard', async () => {
  setup();
  const session = { source: 'sessions', path: 'sessions/visible.jsonl' };
  const hidden = { source: 'sessions', path: 'sessions/hidden.jsonl' };
  const privateHit = { source: 'memory', path: 'MEMORY.md' };
  assert.deepEqual(await nativeSearch([hidden, privateHit, session], GROUP, 2), { full: [session], partials: [[]], windows: [15] });
  await assert.rejects(nativeSearch([privateHit], GROUP, 2, { runtime: {} }), /unavailable/u);
  assert.deepEqual((await nativeSearch([], GROUP, 2, { runtime: {} })).full, []);
  assert.deepEqual((await nativeSearch([privateHit], DM, 2, { agentId: 'okabe' })).full, []);
  const shared = { source: 'memory', path: 'USER.md' };
  for (const workspaceDir of [undefined, join(tmpdir(), 'unrelated')]) {
    assert.deepEqual((await nativeSearch([privateHit, shared], DM, 2, { workspaceDir })).full, [shared]);
  }
});

test('private search access requires the current configured workspace even for an owner', async () => {
  const hits = [{ source: 'memory', path: 'MEMORY.md' }];
  const workspaceDir = join(tmpdir(), 'explicit-main');
  setup(async () => OWNER, {});
  assert.deepEqual((await nativeSearch(hits, DM, 1)).full, []);
  setup(async () => OWNER, { agents: { defaults: { workspace: tmpdir() }, entries: { main: { workspace: workspaceDir } } } });
  assert.deepEqual((await nativeSearch(hits, DM, 1)).full, []);
  assert.deepEqual((await nativeSearch(hits, DM, 1, { workspaceDir })).full, hits);
});

test('group and non-owner direct sessions cannot read private memory; the owner direct session can', async () => {
  const { hooks, logs } = setup();
  await settle();
  const before = hooks.get('before_tool_call')!;
  const persist = hooks.get('tool_result_persist')!;
  assert.deepEqual(await before({ toolName: 'memory_get', params: { path: 'MEMORY.md' } }, { sessionKey: GROUP }), { block: true, blockReason: 'private memory is not available in this session' });
  assert.deepEqual(await before({ toolName: 'memory_get', params: { path: 'MEMORY.md' } }, { sessionKey: OTHER_DM }), { block: true, blockReason: 'private memory is not available in this session' });
  assert.equal(await before({ toolName: 'memory_get', params: { path: 'USER.md' } }, { sessionKey: GROUP }), undefined);
  assert.equal(await before({ toolName: 'memory_get', params: { path: 'MEMORY.md' } }, { sessionKey: DM }), undefined);
  assert.equal((await before({ toolName: 'sessions_history', params: { sessionKey: DM } }, { sessionKey: GROUP }))?.block, true);
  assert.equal(await before({ toolName: 'sessions_history', params: { sessionKey: 'current' } }, { sessionKey: GROUP }), undefined);
  assert.equal(await before({ toolName: 'sessions_history', params: { sessionKey: DM } }, { sessionKey: DM }), undefined);
  const hidden = persist({
    toolName: 'memory_search',
    message: { content: [{ type: 'text', text: JSON.stringify({ results: [{ path: 'MEMORY.md', snippet: PRIVATE_SNIPPET }, { path: 'USER.md', snippet: SHARED_SNIPPET }] }) }] },
  }, { sessionKey: GROUP });
  assert.equal(JSON.stringify(hidden.message).includes(PRIVATE_SNIPPET), false);
  assert.equal(JSON.stringify(hidden.message).includes(SHARED_SNIPPET), true);
  const kept = persist({
    toolName: 'memory_search',
    message: { content: [{ type: 'text', text: JSON.stringify({ results: [{ path: 'MEMORY.md', snippet: PRIVATE_SNIPPET }] }) }] },
  }, { sessionKey: DM });
  assert.equal(kept, undefined);
  assert.equal(logs.some((line) => line.includes('removed=1')), true);
});

test('an unknown owner hides private memory', async () => {
  const { hooks } = setup(async () => undefined);
  await settle();
  const before = hooks.get('before_tool_call')!;
  assert.equal((await before({ toolName: 'memory_get', params: { path: 'MEMORY.md' } }, { sessionKey: DM }))?.block, true);
});

test('only the originating group can fetch its notes, including in persisted search results', async () => {
  const { hooks } = setup();
  await Promise.resolve();
  const before = hooks.get('before_tool_call')!;
  const persist = hooks.get('tool_result_persist')!;
  const path = groupMemoryRelativePath(GROUP);
  const event = { toolName: 'memory_get', params: { path } };
  assert.equal(await before(event, { sessionKey: GROUP }), undefined);
  for (const sessionKey of [GROUP + '-other', OTHER_DM, DM]) {
    for (const ref of [path, './' + path, path.replace('memory/', 'memory//')]) {
      assert.equal((await before({ ...event, params: { path: ref } }, { sessionKey }))?.block, true);
    }
    const details = { results: [{ path, snippet: PRIVATE_SNIPPET }, { path: 'USER.md', snippet: SHARED_SNIPPET }] };
    const message = { details, content: JSON.stringify(details) };
    const result = persist({ toolName: 'memory_search', message }, { sessionKey });
    assert.doesNotMatch(JSON.stringify(result.message), /PRIVATE-MEMORY-SNIPPET/u);
    assert.match(JSON.stringify(result.message), /SHARED-NOTE/u);
  }
  assert.equal((await before({ toolName: 'sessions_history', params: { sessionKey: OTHER_DM } }, { sessionKey: DM }))?.block, true);
});

test('unrelated tools and group calls do not retry an unavailable owner lookup', async () => {
  let calls = 0;
  const lookup = () => { calls++; return undefined; };
  const { hooks } = setup(async () => lookup(), undefined, lookup);
  hooks.get('tool_result_persist')!({ toolName: 'memory_search', message: {} }, { sessionKey: GROUP });
  await nativeSearch([{ source: 'memory', path: 'MEMORY.md' }], GROUP, 1);
  const before = hooks.get('before_tool_call')!;
  for (const toolName of ['web_search', 'memory_search', 'sessions_list']) {
    await before({ toolName, params: {} }, { sessionKey: DM });
  }
  assert.equal((await before({ toolName: 'memory_get', params: { path: 'MEMORY.md' } }, { sessionKey: GROUP }))?.block, true);
  assert.equal(calls, 0);
});

test('explicit agent ownership resolves the main workspace under the configured root', async () => {
  const root = join(tmpdir(), 'explicit-agents');
  const config = { agents: { ownership: 'explicit', defaults: { workspace: root }, entries: {
    main: {}, okabe: { workspace: join(root, 'okabe') },
  } } };
  setup(async () => OWNER, config);
  const hits = [{ source: 'memory', path: 'MEMORY.md' }];
  for (const workspaceDir of [root, join(root, 'okabe')]) {
    assert.deepEqual((await nativeSearch(hits, DM, 1, { workspaceDir })).full, []);
  }
  assert.deepEqual((await nativeSearch(hits, DM, 1, { workspaceDir: join(root, 'main') })).full, hits);
});

test('a search without a caller can verify shared notes but cannot inherit a private identity', async (t) => {
  const workspaceDir = await mkdtemp(join(tmpdir(), 'memory-shared-'));
  t.after(() => rm(workspaceDir, { recursive: true, force: true }));
  setup(async () => OWNER, { agents: { defaults: { workspace: workspaceDir } } });
  const hits: Hit[] = [];
  for (const path of ['MEMORY.md', 'USER.md']) {
    await writeFile(join(workspaceDir, path), path);
    hits.push(...await nativeChunks(workspaceDir, path));
  }
  const result = await nativeSearch(hits, undefined, 2, { workspaceDir });
  assert.deepEqual(result.full, [hits[1]]);
  assert.deepEqual(result.partials, [result.full]);
  assert.deepEqual((await nativeSearch(hits, undefined, 2, { workspaceDir, agentId: 'unknown' })).full, []);
  assert.deepEqual((await nativeSearch(hits, DM, 2, { workspaceDir, agentId: 'unknown' })).full, []);
});

test('a shared-looking alias cannot reintroduce an owner file through a later search hit', async (t) => {
  const workspaceDir = await mkdtemp(join(tmpdir(), 'memory-alias-'));
  t.after(() => rm(workspaceDir, { recursive: true, force: true }));
  setup(async () => OWNER, { agents: { defaults: { workspace: workspaceDir } } });
  await mkdir(join(workspaceDir, 'memory'));
  await writeFile(join(workspaceDir, 'MEMORY.md'), 'private');
  const shared = 'memory/ordinary-group.md';
  await writeFile(join(workspaceDir, shared), 'shared');
  const [allowed] = await nativeChunks(workspaceDir, shared);
  assert.ok(allowed);
  for (const alias of [link, symlink]) {
    const path = 'memory/shared-group.md';
    await alias(join(workspaceDir, 'MEMORY.md'), join(workspaceDir, path));
    const candidates = [...await nativeChunks(workspaceDir, 'MEMORY.md'), ...await nativeChunks(workspaceDir, path), allowed];
    const result = await nativeSearch(candidates, GROUP, 1, { workspaceDir });
    assert.deepEqual(result.full, [allowed]);
    assert.deepEqual(result.partials, [[allowed]]);
    await rm(join(workspaceDir, path));
    await writeFile(join(workspaceDir, path), 'ordinary again');
    const stale = await nativeSearch(candidates, GROUP, 1, { workspaceDir });
    assert.deepEqual(stale.full, [allowed]);
    assert.deepEqual(stale.partials, [[allowed]]);
    const fresh = await nativeChunks(workspaceDir, path);
    assert.deepEqual((await nativeSearch(fresh, GROUP, 1, { workspaceDir })).full, fresh);
    await rm(join(workspaceDir, path));
  }
});

test('search reuses only the latest source above 48,000 UTF-8 bytes', async (t) => {
  const workspaceDir = await mkdtemp(join(tmpdir(), 'memory-cache-'));
  t.after(() => rm(workspaceDir, { recursive: true, force: true }));
  setup(async () => OWNER, { agents: { defaults: { workspace: workspaceDir } } });
  await mkdir(join(workspaceDir, 'memory'));
  const filter = Reflect.get(globalThis, '__amadeusFilterMemorySearchHitsV1');
  const a = 'memory/a-group.md', b = 'memory/b-group.md';
  const hits = [a, a, b, a].map((path) => ({ source: 'memory', path, startLine: 1, endLine: 1, snippet: 'stale' }));
  for (const [content, expected] of [['汉'.repeat(16000), 2], ['汉'.repeat(16001), 3], ['🌆'.repeat(12001), 3]] as const) {
    for (const path of [a, b]) await writeFile(join(workspaceDir, path), content);
    let calls = 0;
    const { withheld } = await filter({
      agentId: 'main', sessionKey: GROUP, workspaceDir, hits, limit: hits.length,
      chunks: () => { calls++; return []; },
    });
    assert.equal(withheld, hits.length);
    assert.equal(calls, expected, `${Buffer.byteLength(content)} bytes`);
  }
});

test('matches beyond the managed-file budget are verified against the full original note', async (t) => {
  const workspaceDir = await mkdtemp(join(tmpdir(), 'memory-large-'));
  t.after(() => rm(workspaceDir, { recursive: true, force: true }));
  setup(async () => OWNER, { agents: { defaults: { workspace: workspaceDir } } });
  const path = 'memory/large-group.md';
  await mkdir(join(workspaceDir, 'memory'));
  const content = '周日聚餐的记录。\n'.repeat(2500);
  await writeFile(join(workspaceDir, path), content + '终点在南门');
  const hits = (await nativeChunks(workspaceDir, path)).filter((hit) => hit.snippet?.includes('终点在南门'));
  assert.equal(hits.length, 1);
  assert.deepEqual((await nativeSearch(hits, GROUP, 1, { workspaceDir })).full, hits);
  await writeFile(join(workspaceDir, path), content + '终点在北门');
  assert.deepEqual((await nativeSearch(hits, GROUP, 1, { workspaceDir })).full, []);
});

test('direct reads refuse linked memory files and mismatched agents before execution', async (t) => {
  const workspace = await mkdtemp(join(tmpdir(), 'memory-reads-'));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const { hooks } = setup(async () => OWNER, { agents: { defaults: { workspace } } });
  const before = hooks.get('before_tool_call')!;
  const event = { toolName: 'memory_get', params: { path: 'USER.md' } };
  await writeFile(join(workspace, 'MEMORY.md'), 'private');
  const context = { sessionKey: GROUP, agentId: 'main' };
  for (const alias of [link, symlink]) {
    await alias(join(workspace, 'MEMORY.md'), join(workspace, 'USER.md'));
    assert.equal((await before(event, context))?.block, true);
    await rm(join(workspace, 'USER.md'));
  }
  await writeFile(join(workspace, 'USER.md'), 'shared');
  assert.equal(await before(event, context), undefined);
  assert.equal((await before(event, { ...context, agentId: 'okabe' }))?.block, true);
});

test('same-named memory is classified in the current agent workspace', async () => {
  const kurisu = await mkdtemp(join(tmpdir(), 'kurisu-memory-'));
  const okabe = await mkdtemp(join(tmpdir(), 'okabe-memory-'));
  try {
    for (const dir of [kurisu, okabe]) await mkdir(join(dir, 'memory'));
    await writeFile(join(kurisu, 'memory', '2026-10-31-1032.md'), `- **Session Key**: ${GROUP}\n`);
    await writeFile(join(okabe, 'memory', '2026-10-31-1032.md'), `- **Session Key**: ${DM.replace('agent:main:', 'agent:okabe:')}\n`);
    const hooks = new Map<string, (...args: any[]) => any>();
    const api = { config: { agents: { defaults: { workspace: kurisu }, entries: { main: { workspace: kurisu }, okabe: { workspace: okabe } } } }, logger: { info() {} }, on: (name: string, handler: (...args: any[]) => any) => hooks.set(name, handler) } as unknown as OpenClawPluginApi;
    registerPrivateMemoryGuard(api, { ownerDigits: async () => OWNER });
    await settle();
    const before = hooks.get('before_tool_call')!;
    const event = { toolName: 'memory_get', params: { path: 'memory/2026-10-31-1032.md' } };
    const hits = [{ source: 'memory', path: event.params.path }];
    assert.deepEqual((await nativeSearch(hits, GROUP, 1, { workspaceDir: kurisu })).full, hits);
    assert.deepEqual((await nativeSearch(hits, GROUP, 1, { workspaceDir: okabe })).full, []);
    assert.deepEqual((await nativeSearch(hits, GROUP, 1, { workspaceDir: undefined })).full, []);
    const otherAgent = { workspaceDir: okabe, agentId: 'okabe' };
    const otherGroup = GROUP.replace('agent:main:', 'agent:okabe:');
    const link = { source: 'memory', path: 'memory/linked.md' };
    await symlink(join(kurisu, event.params.path), join(okabe, link.path));
    assert.deepEqual((await nativeSearch([...hits, link], otherGroup, 2, otherAgent)).full, []);
    assert.equal(await before(event, { sessionKey: GROUP }), undefined);
    await writeFile(join(kurisu, event.params.path), `- **Session Key**: ${DM}\n`);
    assert.deepEqual((await nativeSearch(hits, GROUP, 1, { workspaceDir: kurisu })).full, []);
    assert.equal((await before(event, { sessionKey: GROUP }))?.block, true, 'prior visibility must not survive a rewrite');
    assert.equal((await before(event, { sessionKey: GROUP.replace('agent:main:', 'agent:okabe:') }))?.block, true);
    assert.equal((await before(event, {}))?.block, true, 'missing session metadata cannot fall back to Kurisu classification');
  } finally {
    await rm(kurisu, { recursive: true, force: true });
    await rm(okabe, { recursive: true, force: true });
  }
});

test('search, get and synchronous persistence independently follow the current owner file', async (t) => {
  const workspaceDir = await mkdtemp(join(tmpdir(), 'guard-'));
  t.after(() => rm(workspaceDir, { recursive: true, force: true }));
  const ownerTargetFile = join(workspaceDir, 'owner');
  await writeFile(ownerTargetFile, OWNER);
  await writeFile(join(workspaceDir, 'MEMORY.md'), PRIVATE_SNIPPET);
  const hooks = new Map<string, (...args: any[]) => any>();
  registerPrivateMemoryGuard({
    config: { agents: { defaults: { workspace: workspaceDir } } }, pluginConfig: { ownerTargetFile },
    logger: { info() {} }, on: (name: string, handler: never) => hooks.set(name, handler),
  } as never);
  const hits = [{ source: 'memory', path: 'MEMORY.md', snippet: PRIVATE_SNIPPET, startLine: 1, endLine: 1 }];
  const check = async (sessionKey: string, allowed: boolean) => {
    const persist = hooks.get('tool_result_persist')!({ toolName: 'memory_search', message: { details: { results: hits } } }, { sessionKey });
    const { full, partials } = await nativeSearch(hits, sessionKey, 1, { workspaceDir });
    const get = await hooks.get('before_tool_call')!({ toolName: 'memory_get', params: { path: 'MEMORY.md' } }, { sessionKey });
    assert.deepEqual([full, !!get?.block, persist === undefined], [allowed ? hits : [], !allowed, allowed]);
    for (const partial of partials) assert.deepEqual(partial, full);
    if (!allowed) assert.doesNotMatch(JSON.stringify(persist.message), /PRIVATE-MEMORY-SNIPPET/u);
  };
  await check(DM, true);
  await writeFile(ownerTargetFile + '.next', 'whatsapp:peer:+15550100999@s.whatsapp.net\n');
  await rename(ownerTargetFile + '.next', ownerTargetFile);
  await check(DM, false);
  await check(OTHER_DM, true);
  await writeFile(ownerTargetFile, 'invalid');
  await check(OTHER_DM, false);
  await writeFile(ownerTargetFile, OWNER);
  await check(DM, true);
  await rm(ownerTargetFile);
  await check(DM, false);
});
