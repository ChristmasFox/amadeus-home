import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import {
  FILE_BUDGET, contentHash, privateFactReader, projectMemoryPrompt, readPrivateFacts, rememberFact, SECTION_END, SECTION_START,
  type ProvenanceMarker, type RememberRequest,
} from '../src/memory-store.js';

const observedAtMs = Date.parse('2026-12-31T15:59:59Z');

const marker: ProvenanceMarker = async () => async () => {};
const text = '小林是我的同事';
const entries = (...items: string[]) => () => items.map(text => ({ text }));

async function fixture(t: TestContext) {
  const workspaceDir = await mkdtemp(join(tmpdir(), 'amadeus-automatic-'));
  t.after(() => rm(workspaceDir, { recursive: true, force: true }));
  const path = join(workspaceDir, 'MEMORY.md');
  const base = { workspaceDir, scope: 'private', now: new Date(observedAtMs + 2000) } as const;
  const add = { ...base, action: 'observe', observedAtMs, stillCurrent: () => true,
    entries: entries(text), markProvenance: marker } as const;
  return { workspaceDir, path, base, add };
}

test('automatic writes require a private add, safe path, fresh turn and successful provenance reservation', async (t) => {
  const { workspaceDir, path, add } = await fixture(t);
  for (const request of [
    { ...add, scope: 'public' },
    { ...add, relativePath: 'USER.md' },
    { ...add, initialHeader: '额外内容' },
    { ...add, observedAtMs: NaN },
    { ...add, observedAtMs: Number.MAX_SAFE_INTEGER },
    { ...add, stillCurrent: () => false },
    { ...add, entries: entries() },
    { ...add, entries: entries(text, '口令=拒绝', '不能提交一部分') },
    { ...add, entries: entries('一', '二', '三', '四') },
    { ...add, markProvenance: undefined },
    { ...add, markProvenance: async () => undefined },
    { ...add, markProvenance: async () => { throw new Error('unavailable'); } },
  ]) {
    assert.equal((await rememberFact(request as RememberRequest)).ok, false);
    assert.deepEqual(await readdir(workspaceDir), []);
  }
  const other = join(workspaceDir, 'other');
  await writeFile(other, '不应改动');
  await symlink(other, path);
  assert.equal((await rememberFact(add)).ok, false);
  assert.equal(await readFile(other, 'utf8'), '不应改动');
  assert.deepEqual(readPrivateFacts(workspaceDir), []);
});

test('revoking trust during reservation rolls back without publishing or leaving a temp file', async (t) => {
  const { workspaceDir, add } = await fixture(t);
  let active = true;
  let reserved = false;
  const outcome = await rememberFact({
    ...add,
    stillCurrent: () => active,
    markProvenance: async () => {
      active = false;
      reserved = true;
      return async () => { reserved = false; };
    },
  });
  assert.equal(active, false);
  assert.equal(outcome.ok, false);
  assert.equal(reserved, false);
  assert.deepEqual(await readdir(workspaceDir), []);
});

test('forget wins over a stale incoming message even on a retry after an external edit', async (t) => {
  const { path, base, add } = await fixture(t);
  await rememberFact({ ...base, action: 'add', text });
  await rememberFact({ ...base, action: 'forget', text });
  const forgotten = await readFile(path, 'utf8');
  await writeFile(path, '# 记忆\n');
  let rollbacks = 0;
  const result = await rememberFact({ ...add, markProvenance: async () => {
    await writeFile(path, forgotten);
    return async () => { rollbacks++; };
  } });
  assert.equal(result.ok, false);
  assert.equal(rollbacks, 1);
  assert.equal((await rememberFact({ ...add, observedAtMs: base.now.getTime() })).ok, false);
  assert.equal(await readFile(path, 'utf8'), forgotten);
  assert.equal((await rememberFact({ ...add, observedAtMs: base.now.getTime() + 1 })).status, 'added');
});

test('automatic facts keep the Shanghai observation day, deduplicate and support explicit correction and forgetting', async (t) => {
  const { workspaceDir, path, base, add } = await fixture(t);
  await writeFile(path, '# 记忆\n', { mode: 0o640 });
  const result = await rememberFact(add);
  assert.ok(result.ok && result.provenance === 'recorded');
  assert.equal((await stat(path)).mode & 0o777, 0o640);
  assert.deepEqual(readPrivateFacts(workspaceDir), [{ day: '2026-12-31', text, automatic: true }]);
  assert.doesNotMatch(projectMemoryPrompt(await readFile(path, 'utf8'), 'private'), /小林/u);
  assert.equal((await rememberFact(add)).status, 'duplicate');
  const corrected = '小林是我的朋友';
  assert.equal((await rememberFact({ ...base, action: 'replace', previousText: text, text: corrected })).status, 'replaced');
  assert.deepEqual(readPrivateFacts(workspaceDir), [{ day: '2027-01-01', text: corrected, automatic: false }]);
  assert.match(projectMemoryPrompt(await readFile(path, 'utf8'), 'private'), /小林是我的朋友/u);
  assert.equal((await rememberFact(add)).ok, false);
  const fresh = { ...add, observedAtMs: base.now.getTime() + 1 };
  assert.equal((await rememberFact({ ...fresh, entries: entries(corrected) })).status, 'duplicate');
  assert.equal((await rememberFact(fresh)).status, 'added');
  assert.equal((await rememberFact({ ...base, action: 'forget', text })).status, 'forgotten');
  assert.deepEqual(readPrivateFacts(workspaceDir).map(f => f.text), [corrected]);
  assert.doesNotMatch(await readFile(path, 'utf8'), /同事/u);
});

test('explicitly adding a previously inferred statement moves it into the regular prompt once', async (t) => {
  const { workspaceDir, path, base, add } = await fixture(t);
  await rememberFact(add);
  const explicit = { ...base, action: 'add', text: text + '。' } as const;
  assert.equal((await rememberFact(explicit)).status, 'added');
  assert.equal((await rememberFact(explicit)).status, 'duplicate');
  assert.deepEqual(readPrivateFacts(workspaceDir), [{ day: '2027-01-01', text: explicit.text, automatic: false }]);
  assert.match(projectMemoryPrompt(await readFile(path, 'utf8'), 'private'), /小林是我的同事/u);
});

test('an explicit addition cannot recertify earlier automatic observations', async t => {
  const { workspaceDir, path, base, add } = await fixture(t);
  await rememberFact(add);
  const previous = await readFile(path, 'utf8');
  let checked = false;
  const result = await rememberFact({ ...base, action: 'add', text: '我喜欢喝拿铁', markProvenance: async params => {
    checked = params.contentBefore === previous && params.requirePriorRecord === true;
    if (checked) throw new Error('unverified memory source');
    return async () => {};
  } });
  assert.ok(checked);
  assert.ok(result.ok && result.provenance === 'unavailable');
  assert.match(await readFile(path, 'utf8'), /我喜欢喝拿铁/u);
  assert.equal(readPrivateFacts(workspaceDir, null), undefined);
});

test('an explicit replacement of the same text promotes an automatic fact once', async (t) => {
  const { workspaceDir, base, add } = await fixture(t);
  await rememberFact(add);
  const confirm = { ...base, action: 'replace', previousText: text, text } as const;
  assert.equal((await rememberFact(confirm)).status, 'replaced');
  assert.deepEqual(readPrivateFacts(workspaceDir), [{ day: '2027-01-01', text, automatic: false }]);
  assert.equal((await rememberFact(confirm)).status, 'duplicate');
});

test('correcting a fact to another automatic fact leaves a single explicit target', async (t) => {
  const { workspaceDir, base, add } = await fixture(t);
  const corrected = '小林是我的朋友';
  await rememberFact(add);
  await rememberFact({ ...add, entries: entries(corrected) });
  const result = await rememberFact({ ...base, action: 'replace', previousText: text, text: corrected });
  assert.equal(result.status, 'replaced');
  assert.deepEqual(readPrivateFacts(workspaceDir), [{ day: '2027-01-01', text: corrected, automatic: false }]);
});

test('the conflict check sees the latest private facts under the write queue', async (t) => {
  const { workspaceDir, add } = await fixture(t);
  const competing = { ...add,
    entries: facts => facts.some(f => f.text === text) ? [] : [{ text: '小林是我的朋友' }],
  } satisfies RememberRequest;
  const results = await Promise.all([rememberFact(add), rememberFact(competing)]);
  assert.deepEqual(results.map(r => r.status), ['added', 'refused']);
  assert.deepEqual(readPrivateFacts(workspaceDir).map(f => f.text), [text]);
});

test('read only well-formed private facts and preserve manual lines and old compacted text in the prompt', async (t) => {
  const { workspaceDir, path, add } = await fixture(t);
  const manual = '[自动] 我喜欢红茶';
  const before = [
    '- (2026-01-01) 区块外', SECTION_START, '手写备注', '- (较早，已压缩) 旧事实；旧偏好',
    '- (2026-02-29) 不存在的日期', '- (2026-01-01) <b>损坏</b>', '- (2026-01-01) ' + manual, SECTION_END, '尾注',
  ].join('\r\n');
  await writeFile(path, before);
  await writeFile(join(workspaceDir, 'USER.md'), before.replace(manual, '公开句'));
  assert.deepEqual(readPrivateFacts(workspaceDir), [{ day: '2026-01-01', text: manual, automatic: false }]);
  assert.equal((await rememberFact({ ...add, entries: entries('旧偏好') })).status, 'duplicate');
  assert.equal((await rememberFact(add)).status, 'added');
  const content = await readFile(path, 'utf8');
  assert.equal(projectMemoryPrompt(content, 'private'), before);
  assert.equal(projectMemoryPrompt(before, 'public'), before);
  for (const invalid of [content + SECTION_START, content.padEnd(FILE_BUDGET.private + 1), content + '茶'.repeat(FILE_BUDGET.private)]) {
    await writeFile(path, invalid);
    assert.deepEqual(readPrivateFacts(workspaceDir), []);
    assert.equal((await rememberFact({ ...add, entries: entries('新事实') })).ok, false);
    assert.equal(await readFile(path, 'utf8'), invalid);
  }
});

test('automatic facts consume their own 4000 units without displacing explicit facts from bootstrap', async (t) => {
  const { path, add, base } = await fixture(t);
  await rememberFact({ ...base, action: 'add', text: '手工保留' });
  const before = await readFile(path, 'utf8');
  for (let i = 0; i < 16; i++) {
    const body = String(i).padEnd(250 - '- (2026-12-31 自动) \n'.length, '茶');
    assert.equal((await rememberFact({ ...add, entries: entries(body) })).status, 'added');
  }
  const full = await readFile(path, 'utf8');
  assert.equal(full.length - before.length, 4000);
  assert.equal(projectMemoryPrompt(full, 'private'), before);
  const refused = await rememberFact(add);
  assert.ok(!refused.ok && refused.reason === 'file_too_large');
  assert.equal(await readFile(path, 'utf8'), full);
  assert.equal((await rememberFact({ ...base, action: 'add', text })).status, 'added');
});

test('separately loaded plugin registries serialize writes to the same private note', async t => {
  const { workspaceDir, add, path } = await fixture(t);
  const second: typeof import('../src/memory-store.js') =
    await import(new URL('../src/memory-store.ts?registry=second', import.meta.url).href);
  assert.notEqual(second.rememberFact, rememberFact);
  const calls: string[] = [];
  const first = rememberFact({ ...add, markProvenance: async () => {
    calls.push('first');
    return async () => {};
  } });
  const other = second.rememberFact({ ...add, entries: entries('明天和小林见面'), markProvenance: async () => {
    calls.push('second');
    assert.match(await readFile(path, 'utf8'), /小林是我的同事/u);
    return async () => {};
  } });
  assert.deepEqual((await Promise.all([first, other])).map(r => r.status), ['added', 'added']);
  assert.deepEqual(calls, ['first', 'second']);
  assert.deepEqual(readPrivateFacts(workspaceDir).map(item => item.text), [text, '明天和小林见面']);
});

test('forget serializes with stale and fresh observations through a workspace alias across registries', async t => {
  const second: typeof import('../src/memory-store.js') =
    await import(new URL('../src/memory-store.ts?registry=second', import.meta.url).href);
  assert.notEqual(second.rememberFact, rememberFact);
  for (const fresh of [false, true]) {
    const { workspaceDir, base, add } = await fixture(t);
    const alias = join(workspaceDir, 'alias');
    await symlink(workspaceDir, alias, 'dir');
    const old = '我喜欢喝拿铁';
    assert.equal((await rememberFact({ ...base, action: 'add', text: old })).status, 'added');
    const snapshots: string[][] = [];
    const [forget, observe] = await Promise.all([
      rememberFact({ ...base, action: 'forget', text: old }),
      second.rememberFact({
        ...add, workspaceDir: alias, observedAtMs: base.now.getTime() + (fresh ? 1 : -1),
        entries(previous) {
          snapshots.push(previous.map(f => f.text));
          return [{ text }];
        },
      }),
    ]);
    assert.equal(forget.status, 'forgotten');
    assert.equal(observe.status, fresh ? 'added' : 'refused');
    assert.deepEqual(snapshots, fresh ? [[]] : []);
    assert.deepEqual(readPrivateFacts(workspaceDir).map(f => f.text), fresh ? [text] : []);
    assert.deepEqual(readPrivateFacts(alias), readPrivateFacts(workspaceDir));
  }
});

test('a message is written at most once and never leaves half its facts in a nearly full note', async t => {
  const { workspaceDir, path, add } = await fixture(t);
  const before = SECTION_START + '\n' + SECTION_END;
  await writeFile(path, '余'.repeat(FILE_BUDGET.private - 54 - before.length) + '\n' + before);
  const original = await readFile(path, 'utf8');
  let reservations = 0;
  const markProvenance: ProvenanceMarker = async () => {
    reservations++;
    return async () => { reservations--; };
  };
  const items = entries('小林是我的同事', '计划于2027-01-01和小林开会');
  const result = await rememberFact({ ...add, entries: items, markProvenance });
  assert.ok(!result.ok && result.reason === 'file_too_large');
  assert.equal(await readFile(path, 'utf8'), original);
  assert.equal(reservations, 0);
  assert.equal((await rememberFact({ ...add, markProvenance })).status, 'added');
  assert.deepEqual(readPrivateFacts(workspaceDir).map(r => r.text), [text]);
  await writeFile(path, before);
  assert.equal((await rememberFact({ ...add, entries: items, markProvenance })).status, 'added');
  assert.equal((await rememberFact({ ...add, entries: items, markProvenance })).status, 'duplicate');
  assert.equal(reservations, 2);
  assert.deepEqual(readPrivateFacts(workspaceDir).map(r => r.text), items().map(r => r.text));
});

test('automatic revision must select the actual automatic row within the same transaction', async t => {
  const { base, add, path, workspaceDir } = await fixture(t);
  const explicit = '我常喝红茶';
  await rememberFact({ ...base, action: 'add', text: explicit });
  await rememberFact(add);
  const before = await readFile(path, 'utf8');
  for (const kind of ['explicit', 'copy', 'invalid', 'rollback']) {
    const result = await rememberFact({
      ...add, observedAtMs: observedAtMs + 5000,
      entries(rows) {
        const row = kind === 'explicit' ? rows[0]! : kind === 'copy' ? { ...rows[1]! } : rows[1]!;
        return [{ text: '小林是我的前同事', supersedes: [row] }, { text: kind === 'invalid' ? '密码' : '我喜欢喝拿铁' }];
      },
      markProvenance: kind === 'rollback' ? async () => undefined : marker,
    });
    assert.equal(result.ok, false, kind);
    assert.equal(await readFile(path, 'utf8'), before);
  }
  const result = await rememberFact({ ...add, observedAtMs: observedAtMs + 5000,
    entries: rows => [{ text: '小林是我的前同事', supersedes: [rows[1]!] }] });
  assert.equal(result.ok, true);
  assert.deepEqual(readPrivateFacts(workspaceDir).map(r => r.text), [explicit, '小林是我的前同事']);
  assert.equal((await rememberFact(add)).ok, false, 'an older completion cannot undo the change');
});

test('the parse cache never bypasses a content, path or provenance check', async t => {
  const { add, workspaceDir, path } = await fixture(t);
  await rememberFact(add);
  const original = await readFile(path, 'utf8');
  const source = { originClass: 'agent', fileHash: contentHash(original) };
  const read = privateFactReader(workspaceDir);
  const cached = read(source);
  assert.ok(cached);
  assert.equal(read(source), cached);
  assert.equal(read({ ...source, originClass: 'untrusted' }), undefined);
  assert.equal(read(null), undefined);
  assert.ok(read(source));
  const other = original.replace('小林', '小夏');
  await writeFile(path, other);
  assert.equal(read(source), undefined);
  const newSource = { ...source, fileHash: contentHash(other) };
  assert.match(read(newSource)!.rows[0]!.text, /小夏/u);
  const target = join(workspaceDir, 'another.md');
  await writeFile(target, other);
  await rm(path);
  assert.equal(read(newSource), undefined);
  await symlink(target, path);
  assert.equal(read(newSource), undefined);
});
