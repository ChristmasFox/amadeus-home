import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import type { OpenClawPluginApi } from 'openclaw/plugin-sdk/core';
import { registerSelf } from '../src/self.js';

const owner = '12025550123';
const sessionKey = `agent:main:whatsapp:secondary:direct:+${owner}`;
const build = {
  version: '1.2.3', revision: 'f'.repeat(40), builtAt: '2026-01-02T12:34:56Z',
  changes: ['新增测试功能'], releases: [{ version: '1.2.3', notes: ['正式功能'] }],
};

function fixture(t: TestContext, data: unknown = build) {
  const dir = mkdtempSync(join(tmpdir(), 'self-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const manifestPath = join(dir, 'self.json');
  writeFileSync(manifestPath, JSON.stringify(data));
  type Hook = (...args: unknown[]) => { appendSystemContext?: string } | undefined;
  const hooks = new Map<string, Hook>();
  type Tool = { execute(id: string, params: unknown): Promise<{ details: unknown }> };
  let factory!: (context: unknown) => Tool | null;
  const api = {
    runtime: { version: 'runtime-version' },
    pluginConfig: { ownerWhatsappAccountId: 'secondary' },
    on(name: string, handler: Hook, opts?: { requiresToolAuthority: boolean }) {
      hooks.set(opts?.requiresToolAuthority ? 'authorized' : name, handler);
    },
    registerTool(fn: typeof factory) { factory = fn; },
  } as unknown as OpenClawPluginApi;
  registerSelf(api, { manifestPath, ownerDigitsSync: () => owner });
  const runId = t.name;
  const route = { agentId: 'main', sessionKey };
  return {
    prompt: (extra = {}) => {
      const ctx = {
        ...route, runId, trigger: 'user', channel: 'whatsapp', accountId: 'secondary', senderId: owner,
        amadeusSenderIsOwner: true, modelId: 'active-model', amadeusCatalogToolNames: ['pubg_query_stats'],
        amadeusDirectToolNames: ['new_tool', 'removed_tool', 'amadeus_self', 'amadeus_animation', 'amadeus_habitat_status', 'tool_search'],
        toolAuthority: { allows: (name: string) => ['new_tool', 'tool_search', 'amadeus_self', 'amadeus_animation', 'amadeus_habitat_status'].includes(name) },
        ...extra,
      };
      const result = hooks.get('before_prompt_build')!({ prompt: '？' }, { ...ctx, toolAuthority: undefined });
      assert.deepEqual(Object.keys(result ?? {}).filter(k => k !== 'appendSystemContext'), []);
      assert.equal(hooks.get('authorized')!({}, ctx), undefined);
      return result?.appendSystemContext;
    },
    tool: (extra = {}) => factory({
      ...route, amadeusHabitatRunId: runId, messageChannel: 'whatsapp', agentAccountId: 'secondary',
      requesterSenderId: owner, senderIsOwner: true, ...extra,
    }),
    end: () => hooks.get('agent_end')!({ runId }, route),
  };
}

test('owner sees the running build, not a release inferred from its version', async t => {
  const { prompt, tool, end } = fixture(t);
  const instance = tool()!;
  const section = async (section: string) => (await instance.execute('id', { section })).details;
  assert.deepEqual(await section('version'), { status: 'unavailable' });
  const context = prompt()!;
  for (const word of ['新增测试功能', 'active-model', '1.2.3', 'M204', 'amadeus_self']) assert.ok(context.includes(word));
  assert.doesNotMatch(context, /搜图|Steam|正式功能/u);
  assert.deepEqual(await section('version'), { version: build.version, revision: build.revision, builtAt: build.builtAt });
  assert.deepEqual(await section('changelog'), { changesSinceRelease: build.changes, releases: build.releases });
  assert.match(JSON.stringify(await section('environment')), /runtime-version/u);
  assert.match(JSON.stringify(await section('overview')), /active-model/u);
  const capabilities = JSON.stringify(await section('capabilities'));
  assert.match(capabilities, /pubg_query_stats/u);
  assert.match(capabilities, /new_tool/u);
  assert.doesNotMatch(capabilities, /removed_tool/u);
  assert.match(JSON.stringify(await section('health')), /unverified/u);
  assert.deepEqual(await section('other'), { status: 'unavailable' });
  prompt({ senderId: '12025550124' });
  assert.deepEqual(await section('version'), { status: 'unavailable' });
  prompt();
  end();
  assert.deepEqual(await section('version'), { status: 'unavailable' });
});

test('group, guest, unverified or delegated input never gains private context', t => {
  const { prompt, tool } = fixture(t);
  const group = { sessionKey: 'agent:main:whatsapp:group:123@g.us' };
  for (const change of [group, { senderId: '12025550124' }, { accountId: 'other' }, { amadeusSenderIsOwner: false },
    { amadeusSenderIsOwner: undefined }, { inputProvenance: { kind: 'inter_session' } }]) {
    assert.equal(prompt(change), undefined);
  }
  for (const change of [group, { requesterSenderId: '12025550124' }, { agentAccountId: 'other' }, { senderIsOwner: false },
    { agentId: 'okabe' }, { messageChannel: 'telegram' }]) assert.equal(tool(change), null);
  assert.equal(prompt({ agentId: 'okabe' }), undefined);
  assert.equal(prompt({ trigger: 'heartbeat' }), undefined);
});

test('corrupt build data is unknown, with no guessed version or topology', async t => {
  const { prompt, tool, end } = fixture(t, { ...build, revision: 'invalid' });
  assert.doesNotMatch(prompt()!, /1\.2\.3|M204|新增测试功能/u);
  assert.deepEqual((await tool()!.execute('id', { section: 'version' })).details, { status: 'unknown' });
  end();
});
