import test from 'node:test';
import assert from 'node:assert/strict';
import type { OpenClawPluginApi } from 'openclaw/plugin-sdk/core';
import { registerThinkingLevel, WORKSHOP_MODEL, type ThinkingStore } from '../src/thinking-level.js';
import { getIntentCoordinator } from '../src/intent/coordinator.js';

const GROUP = 'agent:main:whatsapp:group:120363000000000000@g.us:thread:whatsapp-account-secondary';
const OKABE_GROUP = 'agent:okabe:whatsapp:group:120363000000000000@g.us:thread:whatsapp-account-okabe';
const MAYURI_GROUP = 'agent:mayuri:whatsapp:group:120363000000000000@g.us:thread:whatsapp-account-mayuri';
const SMOKE_GROUP = 'agent:main:whatsapp:group:lab-release-2c6b1a8ee5a7-1-chat1@g.us';
const TEST_GROUP = 'agent:main:whatsapp:group:120363434530752817@g.us:thread:whatsapp-account-secondary';
const DIRECT = 'agent:main:whatsapp:secondary:direct:+8613800000000';
const OTHER_DIRECT = 'agent:main:whatsapp:secondary:direct:+8613900000000';
const TELEGRAM_DIRECT = 'agent:main:telegram:direct:13800000000';
const KOOK_GROUP = 'agent:main:kook:group:2';
const MAIN = 'agent:main:main';
const CRON = 'agent:main:cron:0e6866ef-0000-4000-8000-000000000000';
const RELEASE = 'agent:main:lab-release-2c6b1a8ee5a7-1-chat1';

test('all direct and group chats pin low thinking across resets while smoke and internal sessions stay untouched', async () => {
  const hooks = new Map<string, (event: unknown, context: unknown) => unknown>();
  const levels: Record<string, string> = {
    [GROUP]: 'medium',
    [OTHER_DIRECT]: 'high',
  };
  const store: ThinkingStore = { read: key => ({ thinkingLevel: levels[key] }), patch: async (key, _agent, level) => { levels[key] = level; } };
  registerThinkingLevel({ logger: { info() {}, warn() {} }, on: (name: string, handler: (event: unknown, context: unknown) => unknown) => { hooks.set(name, handler); } } as unknown as OpenClawPluginApi, store, async () => '8613800000000');
  const route = hooks.get('before_model_resolve')!;
  const videoRoute = (globalThis as Record<string, unknown>).__amadeusVideoRouteV1 as (key: string) => Promise<unknown>;
  assert.deepEqual(await videoRoute(DIRECT), { provider: 'nine_router', model: 'kurisu-private-combo' });
  assert.equal(await videoRoute(OTHER_DIRECT), undefined);
  assert.deepEqual(await route({}, { sessionKey: DIRECT }), { providerOverride: 'nine_router', modelOverride: 'kurisu-private-combo' });
  assert.equal(await route({}, { sessionKey: GROUP }), undefined);
  assert.equal(await route({}, { sessionKey: OTHER_DIRECT }), undefined);
  assert.equal(await route({}, { sessionKey: TELEGRAM_DIRECT }), undefined);
  for (const key of [DIRECT, OTHER_DIRECT, TELEGRAM_DIRECT, KOOK_GROUP, GROUP, OKABE_GROUP, MAYURI_GROUP, TEST_GROUP, MAIN, SMOKE_GROUP, CRON, RELEASE]) {
    await hooks.get('agent_turn_prepare')!({}, { sessionKey: key });
  }
  assert.equal(levels[DIRECT], 'low');
  assert.equal(levels[OTHER_DIRECT], 'low');
  assert.equal(levels[TELEGRAM_DIRECT], 'low');
  assert.equal(levels[KOOK_GROUP], 'low');
  assert.equal(levels[GROUP], 'low');
  assert.equal(levels[OKABE_GROUP], 'low');
  assert.equal(levels[MAYURI_GROUP], 'low');
  assert.equal(levels[TEST_GROUP], 'low');
  assert.equal(levels[MAIN], 'low');
  assert.equal(levels[SMOKE_GROUP], undefined);
  assert.equal(levels[CRON], undefined);
  assert.equal(levels[RELEASE], undefined);
});

test('test WhatsApp group and all three agents DMs use private combo', async () => {
  const hooks = new Map<string, (event: unknown, context: unknown) => unknown>();
  const store: ThinkingStore = { read: () => undefined, patch: async () => {} };
  registerThinkingLevel({ logger: { info() {}, warn() {} }, on: (name: string, handler: (event: unknown, context: unknown) => unknown) => { hooks.set(name, handler); } } as unknown as OpenClawPluginApi, store, async () => '8613800000000');
  const route = hooks.get('before_model_resolve')!;
  for (const agent of ['main', 'okabe', 'mayuri']) {
    assert.deepEqual(
      await route({}, { sessionKey: `agent:${agent}:whatsapp:${agent}:direct:+8613800000000` }),
      { providerOverride: 'nine_router', modelOverride: 'kurisu-private-combo' },
    );
    assert.deepEqual(
      await route({}, { sessionKey: `agent:${agent}:whatsapp:group:120363434530752817@g.us:thread:whatsapp-account-${agent}` }),
      { providerOverride: 'nine_router', modelOverride: 'kurisu-private-combo' },
    );
  }
});

test('Mayuri art worker sessions and active workshop_model_turn sessions route to amadeus-workshop-combo', async (t) => {
  const coordinator = getIntentCoordinator();
  t.after(() => coordinator.resetForTesting());
  const hooks = new Map<string, (event: unknown, context: unknown) => unknown>();
  const store: ThinkingStore = { read: () => undefined, patch: async () => {} };
  registerThinkingLevel(
    { logger: { info() {}, warn() {} }, on: (name: string, handler: (event: unknown, context: unknown) => unknown) => { hooks.set(name, handler); } } as unknown as OpenClawPluginApi,
    store,
    async () => '8613800000000',
  );
  const route = hooks.get('before_model_resolve')!;

  const workerKey = 'agent:mayuri:amadeus-art:01234567-89ab-4cde-8f01-23456789abcd';
  assert.deepEqual(
    await route({}, { sessionKey: workerKey }),
    { providerOverride: 'nine_router', modelOverride: WORKSHOP_MODEL },
  );

  coordinator.bindSession(DIRECT, {
    messageId: 'm1',
    mode: 'active',
    intent: { kind: 'skipped', reason: 'off' },
    route: { kind: 'workshop_model_turn', task: 'sticker', stickerKind: 'animated', relation: 'new', promptHint: 'hint' },
  });
  assert.deepEqual(
    await route({}, { sessionKey: DIRECT }),
    { providerOverride: 'nine_router', modelOverride: WORKSHOP_MODEL },
  );

  coordinator.bindSession(DIRECT, {
    messageId: 'm2',
    mode: 'shadow',
    intent: { kind: 'skipped', reason: 'off' },
    route: { kind: 'workshop_model_turn', task: 'image', relation: 'new', promptHint: 'hint' },
  });
  assert.deepEqual(
    await route({}, { sessionKey: DIRECT }),
    { providerOverride: 'nine_router', modelOverride: 'kurisu-private-combo' },
  );

  coordinator.bindSession(OKABE_GROUP, {
    messageId: 'm3',
    mode: 'active',
    intent: { kind: 'skipped', reason: 'off' },
    route: { kind: 'workshop_model_turn', task: 'image', relation: 'new', promptHint: 'hint' },
  });
  assert.deepEqual(
    await route({}, { sessionKey: OKABE_GROUP }),
    { providerOverride: 'nine_router', modelOverride: WORKSHOP_MODEL },
  );
  coordinator.clearSession(OKABE_GROUP);
  assert.equal(await route({}, { sessionKey: OKABE_GROUP }), undefined);
});
