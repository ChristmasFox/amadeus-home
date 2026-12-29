import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { OpenClawPluginApi } from 'openclaw/plugin-sdk/core';
import { LabLifeStateStore } from '../src/lab-life-state.js';
import { groupMemoryHeader, SECTION_START, SECTION_END } from '../src/memory-store.js';
import { groupMemoryRelativePath } from '../src/remember.js';
import { mayuriStockPlanner } from '../src/sticker-persona.js';
import { stickerSource } from '../src/sticker.js';

test('Mayuri plans from her complete persona and verified public context without private or other group memory', async t => {
  const root = mkdtempSync(join(tmpdir(), 'stock-persona-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const group = 'lab@g.us';
  const sessionKey = 'agent:mayuri:whatsapp:group:' + group;
  const life = new LabLifeStateStore(join(root, 'life.json'));
  const day = '2026-12-25';
  life.setDaily('mayuri', { dateKey: day, mood: '好期待', currentActivity: '缝衣服', scheduleHint: '吃布丁' });
  writeFileSync(join(root, 'SOUL.md'), '星'.repeat(6100) + '人设结尾');
  writeFileSync(join(root, 'IDENTITY.md'), '真由理身份');
  writeFileSync(join(root, 'MEMORY.md'), '主人私密笔记');
  mkdirSync(join(root, 'memory/sessions'), { recursive: true });
  const note = groupMemoryHeader(sessionKey) + SECTION_START + '\n- (2020-01-01) 焦糖布丁实验\n- (2020-01-02) 小明的爱好\n' + SECTION_END + '\n';
  writeFileSync(join(root, groupMemoryRelativePath(sessionKey)), note);
  const fileHash = createHash('sha256').update(note).digest('hex');
  const api = { runtime: {
    agent: { resolveAgentWorkspaceDir: (_config: unknown, id: string) => { assert.equal(id, 'mayuri'); return root; } },
    subagent: { complete: async (job: { agentId: string; extraSystemPrompt: string; message: string }) => {
      assert.equal(job.agentId, 'mayuri');
      assert.match(job.extraSystemPrompt, /真由理身份.*人设结尾/su);
      assert.match(job.message, /缝衣服.*微波炉/su);
      assert.doesNotMatch(job.extraSystemPrompt + job.message, /主人私密笔记|小明|电话/u);
      return { text: job.message };
    } },
  } } as unknown as OpenClawPluginApi;
  for (const key of [sessionKey, 'unrelated']) {
    const plan = mayuriStockPlanner(api, life, group, day, ['小明'], () => '微波炉\n电话',
      async (_, path) => path === groupMemoryRelativePath(sessionKey) ? { sessionKey: key, fileHash, originClass: 'agent' } : undefined,
      async (_, state) => ({ approved: (state as {rows:string[]}).rows.map(s => s !== '电话') }));
    const input = await plan('画贴纸', AbortSignal.timeout(5000));
    assert.equal(input.includes('焦糖布丁实验'), key === sessionKey);
  }
});

test('local lettering does not change the artwork request or ask for a placeholder', async () => {
  const prompts: string[] = [];
  const api = { config: { agents: { defaults: { mediaModels: { image: 'test' } } } }, runtime: { imageGeneration: {
    generate: async ({ prompt }: { prompt: string }) => {
      prompts.push(prompt);
      return { images: [{ buffer: Buffer.from('GIF89a') }] };
    },
  } } } as unknown as OpenClawPluginApi;
  for (const action of ['create', 'animate', 'edit'] as const) {
    const scene = { action, prompt: '猫咪从纸箱里探头，耳朵一抖' };
    const reference = action === 'edit' ? Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]) : undefined;
    await stickerSource(api, scene, 'plain', reference);
    await stickerSource(api, { ...scene, text: '抓到你了', letteringMode: 'local' }, 'local', reference);
    const [plain, local] = prompts.splice(0);
    assert.equal(local, plain);
    assert.ok(local);
    assert.equal(JSON.parse(local).prompt, scene.prompt);
    assert.doesNotMatch(local, /caption|typesetting|placeholder|抓到你了/iu);
  }
});

test('both sticker routes respect full composition, creator quality and integrated lettering', async () => {
  for (const action of ['animate', 'create'] as const) {
    const api = { config: { agents: { defaults: { mediaModels: { image: 'test' } } } }, runtime: { imageGeneration: {
      generate: async (job: { prompt: string; quality: string }) => {
        assert.equal(job.quality, 'high');
        const request = JSON.parse(job.prompt);
        assert.equal(request.background, 'preserve');
        assert.equal(request.embeddedText, '計画通り');
        assert.equal(request.prompt, '两人分站左右');
        assert.doesNotMatch(job.prompt, /fixed camera|one isolated|white background|No lettering/iu);
        return { images: [{ buffer: Buffer.from('GIF89a') }] };
      },
    } } } as unknown as OpenClawPluginApi;
    await stickerSource(api, { action, prompt: '两人分站左右', quality: 'high', keepBackground: true }, 'test', undefined, '計画通り');
  }
});

test('Mayuri reads the verified WhatsApp account thread first and never crosses to another session', async t => {
  const { mayuriArtContext } = await import('../src/sticker-persona.js');
  const root = mkdtempSync(join(tmpdir(), 'art-thread-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const group = 'lab@g.us';
  const base = 'agent:mayuri:whatsapp:group:' + group;
  const thread = base + ':thread:whatsapp-account-mayuri';
  const api = { runtime: { agent: { resolveAgentWorkspaceDir: () => root } } } as unknown as OpenClawPluginApi;
  const life = new LabLifeStateStore(join(root, 'life.json'));
  mkdirSync(join(root, 'memory/sessions'), { recursive: true });
  const records = new Map<string, { originClass: string; fileHash: string; sessionKey: string }>();
  for (const key of [base, thread]) {
    const note = groupMemoryHeader(key) + SECTION_START + '\n- (2020-01-01) ' + (key === base ? '旧记忆' : '新记忆') + '\n' + SECTION_END + '\n';
    const path = groupMemoryRelativePath(key);
    writeFileSync(join(root, path), note);
    records.set(path, { originClass: 'agent', sessionKey: key, fileHash: createHash('sha256').update(note).digest('hex') });
  }
  const recall = async () => JSON.parse((await mayuriArtContext(api, group, {
    life, day: '2026-12-25', names: [], event: () => '',
    review: async () => ({ approved: [true] }),
    provenance: async (_workspace, path) => records.get(path),
  })).inspiration).memories;
  assert.deepEqual(await recall(), ['新记忆']);
  records.get(groupMemoryRelativePath(thread))!.sessionKey = 'agent:mayuri:whatsapp:group:other@g.us';
  assert.deepEqual(await recall(), []);
  records.delete(groupMemoryRelativePath(thread));
  assert.deepEqual(await recall(), ['旧记忆']);
});
