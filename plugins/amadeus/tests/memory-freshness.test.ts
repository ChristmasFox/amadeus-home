import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { Socket, Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import type { OpenClawPluginApi } from 'openclaw/plugin-sdk/core';

const owner = 'agent:main:whatsapp:secondary:direct:15550100123';
const guest = 'agent:main:whatsapp:secondary:direct:15550100999';
const group = 'agent:main:whatsapp:group:fixture@g.us:thread:whatsapp-account-secondary';
const sessions = [owner, guest, group, group.replace('fixture', 'other')];
type Hit = { path: string; snippet: string; startLine: number; endLine: number };

test('memory_search sees each remember mutation before SQLite sync, only in authorized sessions', async (t) => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'memory-freshness-')));
  const workspaceDir = join(home, 'workspace');
  const env = process.env;
  process.env = { ...env, HOME: home, OPENCLAW_HOME: home, OPENCLAW_STATE_DIR: join(home, 'state'),
    OPENCLAW_CONFIG_PATH: join(home, 'openclaw.json') };
  t.after(() => {
    process.env = env;
    // Register after the SDK's own shutdown handlers, which recreate state directories.
    process.once('exit', () => rmSync(home, { recursive: true, force: true }));
  });
  const offline = t.mock.fn(() => { throw Error('offline fixture'); });
  t.mock.method(globalThis, 'fetch', offline);
  t.mock.method(Socket.prototype, 'connect', offline);
  t.mock.method(Server.prototype, 'listen', offline);
  mkdirSync(workspaceDir);
  writeFileSync(join(workspaceDir, 'MEMORY.md'), 'orbitalviolet\n');

  const patch = await import(new URL('../../../scripts/patch-openclaw-memory-core.mjs', import.meta.url).href);
  const sdk = pathToFileURL(realpathSync(join(import.meta.dirname, '../node_modules/openclaw/dist'))).href;
  const runtime = sdk + '/extensions/memory-core/manager-runtime.js';
  const tools = sdk + '/tools-CsMTOSB6.mjs';
  const hooks = registerHooks({
    load(url, context, next) {
      const result = next(url, context);
      const original = () => readFileSync(new URL(url), 'utf8');
      if (url === runtime) return { ...result, source: patch.patchMemoryManagerSource(original()) };
      if (url === tools) return { ...result, source: patch.patchMemorySearchFtsStatusSource(original()) };
      if (url === sdk + '/memory-search-DY_i_lKB.mjs') {
        return { ...result, source: original().replace(/(watch|onSearch|onSessionStart): true/g, '$1: false') };
      }
      return result;
    },
  });
  try {
    const { MemoryIndexManager, closeAllMemoryIndexManagers } = await import(runtime);
    // prepareIndexEntry takes its workspace lock through the memory-core state store.
    const { p: configure } = await import(sdk + '/dreaming-state-BeIZ_RfJ.mjs');
    const { n: openStore } = await import(sdk + '/plugin-state-store-JS3tRgLn.mjs');
    configure((options: unknown) => openStore('memory-core', options));
    const { createMemorySearchTool } = await import(tools);
    const { registerPrivateMemoryGuard } = await import('../src/private-memory.js');
    const { groupMemoryRelativePath, runRemember, TurnTrustRegistry } = await import('../src/remember.js');
    const config = {
      agents: { defaults: { workspace: workspaceDir } },
      memory: { search: { enabled: true, provider: 'none', fallback: 'none', sources: ['memory'],
        store: { vector: { enabled: false }, fts: { tokenizer: 'trigram' } }, query: { minScore: 0.16 } } },
      plugins: { entries: { 'memory-core': { enabled: true, config: { dreaming: { enabled: false } } } } },
    };
    const api = { config, logger: { info() {}, warn() {} }, on() {} } as unknown as OpenClawPluginApi;
    registerPrivateMemoryGuard(api, { ownerDigits: async () => '15550100123' });
    const registry = new TurnTrustRegistry();
    const manager = await MemoryIndexManager.get({ cfg: config, agentId: 'main' });
    try {
      assert.ok(manager.status().dbPath.startsWith(home + '/'));
      assert.equal(manager.settings.sync.watch, false);
      assert.equal(manager.settings.store.fts.tokenizer, 'trigram');
      assert.equal(manager.settings.query.minScore, 0.16);
      await manager.sync({ force: true });
      assert.ok(manager.status().fts.available);
      assert.equal(manager.status().provider, 'none');
      const indexed = async (query: string) => (await manager.search(query, { minScore: 0 }))
        .some((hit: Hit) => hit.snippet.includes(query));
      assert.ok(await indexed('orbitalviolet'));

      for (const [actor, scope, file, readers] of [
        [owner, 'private', 'MEMORY.md', [owner]],
        [owner, 'public', 'USER.md', sessions],
        [group, 'public', groupMemoryRelativePath(group), [group]],
      ] as const) {
        const context = { workspaceDir, sessionKey: actor, senderIsOwner: actor === owner };
        const check = async (query: string, present: boolean, expectedLine?: number) => {
          for (const agentSessionKey of new Set([actor, ...sessions])) {
            const tool = createMemorySearchTool({ config, agentId: 'main', agentSessionKey });
            const raw = await tool.execute('read', { query, minScore: 0.16 });
            const body = JSON.parse(raw.content[0].text);
            assert.ok(!body.disabled);
            assert.deepEqual(body.results, JSON.parse(JSON.stringify(raw.details.results)));
            const hits: Hit[] = body.results.filter((hit: Hit) => hit.snippet.includes(query));
            const allowed = present && readers.some(key => key === agentSessionKey);
            assert.deepEqual(hits.map(hit => hit.path), allowed ? [file] : [], file + ' ' + agentSessionKey);
            if (expectedLine && allowed) {
              const [hit] = hits;
              assert.equal(hit?.startLine, expectedLine);
              assert.equal(hit?.endLine, expectedLine);
              assert.equal(hit?.snippet, readFileSync(join(workspaceDir, file), 'utf8').split('\n')[expectedLine - 1]);
            }
          }
        };
        const first = 'juniperquartz', second = 'orchidmantis';
        for (const mutation of [
          { action: 'add', text: first },
          { action: 'replace', previousText: first, text: second },
          { action: 'forget', text: second },
        ]) {
          registry.begin(actor, true);
          const write = await runRemember(api, { scope, ...mutation }, context, { registry, markProvenance: async () => undefined });
          assert.ok(write.ok, JSON.stringify(write));
          assert.equal(write.file, file);
          await check(mutation.text, mutation.action !== 'forget');
          if (mutation.previousText) await check(first, false);
          assert.equal(await indexed(first), mutation.action === 'replace');
          assert.equal(await indexed(second), mutation.action === 'forget');
          await manager.sync({ force: true });
          assert.equal(await indexed(first), mutation.action === 'add');
          assert.equal(await indexed(second), mutation.action === 'replace');
          await check(mutation.text, mutation.action !== 'forget');
        }
        if (actor === group) {
          const query = '青玉瓷 sycamore';
          for (const [terms, target] of [
            [['cedar', 'willow', 'plum'], 'plum'],
            [['palm', query, 'elm', 'ginkgo'], query],
          ] as const) {
            for (const term of terms) {
              registry.begin(actor, true);
              const text = 'SAMPLE'.repeat(42) + ' ' + term;
              const write = await runRemember(api, { scope, action: 'add', text }, context, { registry, markProvenance: async () => undefined });
              assert.ok(write.ok, JSON.stringify(write));
            }
            const line = readFileSync(join(workspaceDir, file), 'utf8').split('\n').findIndex(text => text.endsWith(target)) + 1;
            assert.ok(line > 0);
            await check(target, true, line);
            await manager.sync({ force: true });
            await check(target, true, line);
          }
        }
      }
      // FTS reduces both pairs to identical tokens. Only the shared facts contain the requested spelling.
      for (const [scope, text] of [['private', 'C A-A'], ['public', '喜欢C# 也喜欢A.A']] as const) {
        registry.begin(owner, true);
        const write = await runRemember(api, { scope, action: 'add', text },
          { workspaceDir, sessionKey: owner, senderIsOwner: true }, { registry, markProvenance: async () => undefined });
        assert.ok(write.ok);
      }
      const tool = createMemorySearchTool({ config, agentId: 'main', agentSessionKey: owner });
      const checkSpelling = async () => {
        for (const query of ['C#', 'A.A']) {
          const raw = await tool.execute('read', { query, minScore: 0.16, maxResults: 1 });
          const [hit] = JSON.parse(raw.content[0].text).results;
          assert.equal(hit?.path, 'USER.md', query);
          assert.ok(hit.snippet.includes(query));
        }
      };
      await checkSpelling();
      await manager.sync({ force: true });
      await checkSpelling();
      assert.equal(offline.mock.callCount(), 0);
    } finally {
      await closeAllMemoryIndexManagers();
    }
    await t.test('a literal new note survives a full hybrid window without document embeddings', async (t) => {
      const similarity = 0.72;
      const embedBatch = t.mock.fn(async (texts: string[]) => texts.map(text => {
        const cosine = text.includes('unrelated archive') ? similarity : 0.05;
        return [cosine, Math.sqrt(1 - cosine ** 2)];
      }));
      const embed = t.mock.fn(async (text: string, options: { inputType: string }) => {
        assert.equal(options.inputType, 'query');
        return text === '收藏' ? [0, 1] : [1, 0];
      });
      const provider = { id: 'openai', model: 'fixture-only', embed, embedBatch };
      t.mock.method(MemoryIndexManager.prototype, 'ensureProviderInitialized', async function (this: InstanceType<typeof MemoryIndexManager>) {
        if (this.providerInitialized) return;
        this.applyProviderResult({ provider, requestedProvider: provider.id });
        this.providerKey = this.computeProviderKey();
        this.batch = this.resolveBatchConfig();
      });
      const search = { ...config.memory.search, provider: 'openai-compatible', model: provider.model,
        store: { ...config.memory.search.store, vector: { enabled: true } },
        query: { minScore: 0.16, hybrid: { enabled: true } } };
      const hybrid = { ...config, memory: { search } };
      const index = await MemoryIndexManager.get({ cfg: hybrid, agentId: 'main' });
      try {
        const addArchive = async (start: number, end: number) => {
          for (let n = start; n < end; n++) {
            writeFileSync(join(workspaceDir, 'memory', 'note' + n + '-group.md'), 'unrelated archive ' + n);
          }
          await index.sync({ force: true });
        };
        await addArchive(0, 72);
        assert.equal(index.status().custom.searchMode, 'hybrid');
        const calls = embedBatch.mock.callCount();
        assert.ok(calls > 0);
        const lookup = async (agentSessionKey: string, query: string, maxResults = 6, minScore = 0.16) => {
          const tool = createMemorySearchTool({ config: hybrid, agentId: 'main', agentSessionKey });
          const raw = await tool.execute('read', { query, maxResults, minScore });
          const body = JSON.parse(raw.content[0].text);
          assert.ok(!body.disabled);
          assert.deepEqual(body.results, JSON.parse(JSON.stringify(raw.details.results)));
          return body.results as (Hit & { score: number })[];
        };
        const longGroupHits = await lookup(group, '青玉瓷 sycamore', 1);
        assert.deepEqual(longGroupHits.map(hit => hit.path), [groupMemoryRelativePath(group)]);
        assert.ok(longGroupHits[0]?.snippet.includes('青玉瓷 sycamore'));
        const baseline = await lookup(owner, 'juniperquartz');
        assert.equal(baseline.length, 6);
        registry.begin(owner, true);
        const short = await runRemember(api, { action: 'add', scope: 'private', text: '喜欢围棋' },
          { workspaceDir, sessionKey: owner, senderIsOwner: true }, { registry, markProvenance: async () => undefined });
        assert.ok(short.ok);
        const checkShort = async (expected = baseline) => {
          const hits = await lookup(owner, '围棋');
          assert.equal(hits.length, 6);
          assert.deepEqual(hits.filter(hit => hit.snippet.includes('喜欢围棋')).map(hit => hit.path), ['MEMORY.md']);
          assert.ok(hits[5] && hits[5].score >= 0.16);
          assert.deepEqual(hits.slice(0, 5).map(hit => hit.path), expected.slice(0, 5).map(hit => hit.path));
          assert.deepEqual((await lookup(owner, '围棋', 1)).map(hit => hit.path), ['MEMORY.md']);
          assert.ok(!(await lookup(guest, '围棋')).some(hit => hit.snippet.includes('围棋')));
          assert.ok(!(await lookup(owner, '围棋', 1, 0.4)).some(hit => hit.path === 'MEMORY.md'));
        };
        await checkShort();
        registry.begin(owner, true);
        const write = await runRemember(api, { action: 'add', scope: 'private', text: 'juniperquartz 现在收藏蓝鲸岛和酸梅糖 note0-group.md' },
          { workspaceDir, sessionKey: owner, senderIsOwner: true }, { registry, markProvenance: async () => undefined });
        assert.ok(write.ok);
        for (const query of ['juniperquartz', '蓝鲸岛', '酸梅']) {
          const hits = await lookup(owner, query);
          const fresh = hits.filter(hit => hit.snippet.includes(query));
          assert.deepEqual(fresh.map(hit => hit.path), ['MEMORY.md'], query);
          assert.ok(fresh[0] && fresh[0].score >= 0.16);
          assert.equal(hits.length, 6);
          assert.deepEqual(hits.filter(hit => hit !== fresh[0]).map(hit => hit.path), baseline.slice(0, 5).map(hit => hit.path));
          assert.deepEqual((await lookup(owner, query, 1)).map(hit => hit.path), ['MEMORY.md']);
          assert.ok(!(await lookup(guest, query)).some(hit => hit.snippet.includes(query)));
        }
        assert.ok(!(await lookup(owner, 'juniperquartz missing', 1)).some(hit => hit.path === 'MEMORY.md'));
        assert.ok(!(await lookup(owner, '酸梅', 1, 0.4)).some(hit => hit.path === 'MEMORY.md'));
        assert.ok(!(await lookup(owner, '收藏', 6, 0.65)).some(hit => hit.snippet.includes('收藏')));
        assert.ok(!(await lookup(owner, '酸梅', 1, 0.95)).some(hit => hit.path === 'MEMORY.md'));
        assert.ok(embed.mock.callCount() > 0);
        assert.equal(embedBatch.mock.callCount(), calls);
        await index.sync({ force: true });
        const syncedCalls = embedBatch.mock.callCount();
        assert.ok(syncedCalls > calls);
        await checkShort();
        for (const query of ['juniperquartz', '蓝鲸岛', '酸梅']) {
          assert.deepEqual((await lookup(owner, query, 1)).map(hit => hit.path), ['MEMORY.md'], query);
          assert.ok(!(await lookup(guest, query)).some(hit => hit.snippet.includes(query)));
        }
        assert.deepEqual((await lookup(owner, 'note0-group.md', 1)).map(hit => hit.path), ['memory/note0-group.md']);
        assert.ok((await lookup(owner, '收藏', 6, 0.65)).some(hit => hit.snippet.includes('收藏') && hit.score >= 0.65));
        assert.equal(embedBatch.mock.callCount(), syncedCalls);
        // Push the weak vector outside the SDK's 200-candidate pool.
        await addArchive(72, 205);
        const expandedCalls = embedBatch.mock.callCount();
        await checkShort(await lookup(owner, 'unmatchedquery'));
        assert.equal(embedBatch.mock.callCount(), expandedCalls);

        // Keep the tested facts before the final line, whose closing marker adds a native length boost.
        for (const name of ['OpenClaw', 'Go', 'M_409', 'Café', 'Te\u0301st', 'catalog', 'C++', 'G#', 'F#', 'Python']) {
          registry.begin(owner, true);
          const added = await runRemember(api, { action: 'add', scope: 'private', text: '喜欢' + name },
            { workspaceDir, sessionKey: owner, senderIsOwner: true }, { registry, markProvenance: async () => undefined });
          assert.ok(added.ok);
        }
        const checkMixed = async () => {
          const before = embedBatch.mock.callCount();
          for (const name of ['openclaw', 'go', 'm_409', 'café', 'te\u0301st']) {
            for (const query of new Set([name.normalize('NFC'), name.normalize('NFD')])) {
              const hits = await lookup(owner, query);
              const matches = hits.filter(hit => hit.path === 'MEMORY.md');
              assert.equal(matches.length, 1, query);
              assert.ok(matches[0]?.snippet.toLowerCase().includes('喜欢' + name));
              assert.deepEqual((await lookup(owner, query, 1)).map(hit => hit.path), ['MEMORY.md'], query);
            }
          }
          for (const term of ['C++', 'G#', 'F#']) {
            const [hit] = await lookup(owner, term.toLowerCase(), 1);
            assert.ok(hit && hit.snippet.includes('喜欢' + term), JSON.stringify([term, hit]));
            assert.equal(hit.path, 'MEMORY.md');
          }
          assert.ok(!(await lookup(owner, 'C++', 1, 0.4)).some(hit => hit.snippet.includes('喜欢C++')));
          assert.ok(!(await lookup(guest, 'cafe\u0301')).some(hit => hit.path === 'MEMORY.md'));
          assert.equal(embedBatch.mock.callCount(), before);
        };
        await checkMixed();
        for (const query of ['cat', '409']) {
          assert.ok(!(await lookup(owner, query, 1)).some(hit => hit.path === 'MEMORY.md'), query);
        }
        await index.sync({ force: true });
        await checkMixed();
        assert.equal(offline.mock.callCount(), 0);
      } finally {
        await closeAllMemoryIndexManagers();
      }
    });
  } finally {
    hooks.deregister();
  }
});
