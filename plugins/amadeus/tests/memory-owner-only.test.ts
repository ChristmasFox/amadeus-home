import assert from 'node:assert/strict';
import test from 'node:test';
import { filterMemoryBootstrap, registerMemoryOwnerOnly } from '../src/memory-owner-only.js';

const OWNER = '15550100123';
const DM = 'agent:main:whatsapp:secondary:direct:+15550100123';
const OTHER_DM = 'agent:main:whatsapp:secondary:direct:+15550100999';
const GROUP = 'agent:main:whatsapp:secondary:group:120363000000000000@g.us';
const FILES = [{ name: 'AGENTS.md' }, { name: 'MEMORY.md' }, { name: 'USER.md' }];

function setup(ownerDigits: () => Promise<string | undefined> = async () => OWNER) {
  const hooks = new Map<string, (...args: any[]) => any>();
  registerMemoryOwnerOnly({
    logger: { info() {} },
    registerHook: (event: string, handler: never) => { hooks.set(event, handler); },
  } as never, { ownerDigits });
  return async (sessionKey: string | undefined, files = FILES) => {
    const context: { bootstrapFiles: unknown[]; sessionKey?: string } = { bootstrapFiles: [...files], ...(sessionKey ? { sessionKey } : {}) };
    await hooks.get('agent:bootstrap')!({ sessionKey: sessionKey ?? 'unknown', context });
    return (context.bootstrapFiles as Array<{ name: string }>).map((file) => file.name);
  };
}

test('MEMORY.md is kept only for the verified owner direct session', async () => {
  const run = setup();
  assert.deepEqual(await run(DM), ['AGENTS.md', 'MEMORY.md', 'USER.md']);
  for (const key of [OTHER_DM, GROUP, 'agent:main:cron:1', 'agent:main:subagent:1', 'agent:main:heartbeat:1', 'agent:main:main', undefined]) {
    assert.deepEqual(await run(key), ['AGENTS.md', 'USER.md'], String(key));
  }
});

test('bootstrap skips the owner file lookup when it cannot affect the result', async () => {
  let calls = 0;
  const bootstrap = setup(async () => { calls++; return OWNER; });
  assert.deepEqual(await bootstrap(GROUP), ['AGENTS.md', 'USER.md']);
  assert.deepEqual(await bootstrap(DM, [{ name: 'USER.md' }]), ['USER.md']);
  assert.equal(calls, 0);
  assert.deepEqual(await bootstrap(DM), ['AGENTS.md', 'MEMORY.md', 'USER.md']);
  assert.equal(calls, 1);
});

test('an unknown owner or a failing lookup removes MEMORY.md', async () => {
  assert.deepEqual(await setup(async () => undefined)(DM), ['AGENTS.md', 'USER.md']);
  assert.deepEqual(await setup(async () => { throw new Error('unreadable'); })(DM), ['AGENTS.md', 'USER.md']);
});

test('filter matches the file name case-insensitively and leaves other files alone', () => {
  assert.deepEqual(filterMemoryBootstrap([{ name: 'memory.md' }, { name: 'SOUL.md' }, {}], false), [{ name: 'SOUL.md' }, {}]);
  assert.equal(filterMemoryBootstrap(FILES, true).length, 3);
});

test('bootstrap projects recent complete facts without mutating cached files, including USER.md alone', async () => {
  let hook!: (event: { context: { bootstrapFiles: unknown[]; sessionKey: string } }) => Promise<void>;
  registerMemoryOwnerOnly({
    logger: { info() {} },
    registerHook: (_: string, handler: typeof hook) => { hook = handler; },
  } as never, { ownerDigits: async () => OWNER });
  const rows = Array.from({ length: 10 }, (_, i) => `- (2026-11-01) 第${i}条；`.padEnd(315, '甲'));
  const before = '前言\n## 近期记住（由 amadeus_remember 写入）\n<!-- amadeus-remember:start -->\n手写注释\n';
  const after = '\n<!-- amadeus-remember:end -->\n后记';
  const content = before.replace('手写注释', '<!--@mvvmww00-->\n手写注释') + rows.join('\n') + after;
  const files = ['MEMORY.md', 'USER.md'].map((name) => Object.freeze({ name, content, path: name }));
  for (const sessionKey of [DM, OTHER_DM, GROUP]) {
    const context = { sessionKey, bootstrapFiles: sessionKey === GROUP ? files.slice(1) : files };
    await hook({ context });
    assert.deepEqual(context.bootstrapFiles.map((file) => file.name), sessionKey === DM ? ['MEMORY.md', 'USER.md'] : ['USER.md']);
    for (const file of context.bootstrapFiles) {
      assert.equal(file.path, file.name);
      assert.equal(file.content, before + rows.slice(file.name === 'USER.md' ? -3 : -9).join('\n') + after);
    }
  }
  assert.ok(files.every((file) => file.content === content));
});
