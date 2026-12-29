import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import type { AnyAgentTool, OpenClawPluginToolContext } from 'openclaw/plugin-sdk/core';
import { LabEvents } from '../src/lab-events.js';
import { registerLabLifeStatePrompt } from '../src/lab-life-state.js';
import { registerRemember, TurnTrustRegistry } from '../src/remember.js';
import { TEST_GROUP_IDS } from '../src/thinking-level.js';
import { LabChatterController, LabChatterStateStore, registerLabChatterService, LAB_SPEAKERS } from '../src/lab-chatter.js';

const group = '120363000000000000@g.us';
const main = 'agent:main:whatsapp:secondary:group:' + group;
const companion = 'agent:mayuri:whatsapp:group:' + group + ':thread:whatsapp-account-mayuri';
const start = { action: 'start', title: '一号机', durationHours: 1 };
const hour = 3600000;

function setup(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'lab-events-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const pluginConfig = { labChatterGroupTargetFile: join(dir, 'group'), labLifeStateFile: join(dir, 'life') };
  writeFileSync(pluginConfig.labChatterGroupTargetFile, group);
  return { dir, pluginConfig, events: new LabEvents(pluginConfig.labLifeStateFile, group) };
}

test('parallel events expire separately and archived outcomes remain available without reopening', async t => {
  const { events, pluginConfig } = setup(t);
  assert.ok(events.apply(start, '冈部改造泡面机', 0));
  const token = JSON.parse(events.render(0)).token;
  assert.ok(events.apply({ ...start, title: '布熊' }, '真由理在缝', 0));
  assert.ok(events.apply({ action: 'advance', token, durationHours: 3 }, '换了电池', hour / 2));
  assert.equal(events.apply({ action: 'end', token }, '过期写入', hour), false);
  const snapshot = events.render(hour).split('\n').map(line => JSON.parse(line));
  assert.equal(snapshot.length, 2);
  assert.equal(snapshot[1].state, 'expired');
  assert.ok(events.apply({ action: 'end', token: snapshot[0].token }, '修好了', 2 * hour));
  const reopened = new LabEvents(pluginConfig.labLifeStateFile, group);
  assert.equal(reopened.render(55 * hour), '');
  assert.match(await reopened.recall('上次泡面机呢', async () => ({ indices: [0] }), 55 * hour), /修好了/u);
  assert.equal(reopened.apply({ action: 'advance', token: snapshot[0].token }, '复活', 55 * hour), false);
  assert.equal(reopened.apply(start, '密码：1234'), false);
  assert.equal(new LabEvents(pluginConfig.labLifeStateFile, 'other').render(), '');
});

test('only main can read and update events, even if test is configured as main', async t => {
  const { dir, pluginConfig, events } = setup(t);
  const registry = new TurnTrustRegistry();
  let create!: (context: OpenClawPluginToolContext) => AnyAgentTool;
  registerRemember({
    pluginConfig, config: {}, on() {}, registerTool(factory: typeof create) { create = factory; },
  } as never, { registry });
  const write = async (sessionKey: string, text = '泡面机冒烟了') => {
    const result = await create({ sessionKey, workspaceDir: dir }).execute('call', { scope: 'public', text, event: start });
    return (result.details as { ok: boolean }).ok;
  };
  assert.equal(await write(main), false);
  const other = main.replace('120363', '999999');
  registry.begin(other, true);
  assert.equal(await write(other), false);
  registry.begin(main, true);
  assert.ok(await write(main));
  assert.match(events.render(), /泡面机/u);
  let hook!: (event: object, context: object) => { prependContext?: string } | undefined;
  registerLabLifeStatePrompt({ pluginConfig, config: {}, on(_: string, fn: typeof hook) { hook = fn; } } as never);
  const prompt = (sessionKey: string) => hook({ prompt: '' }, { sessionKey, channel: 'whatsapp' })?.prependContext;
  const testKey = main.replace(group, [...TEST_GROUP_IDS][0]!);
  registry.begin(testKey, true);
  assert.equal(await write(testKey, '机器在唱歌'), false);
  assert.equal(prompt(testKey), undefined);
  writeFileSync(pluginConfig.labChatterGroupTargetFile, [...TEST_GROUP_IDS][0]!);
  assert.equal(await write(testKey), false);
  assert.equal(prompt(testKey), undefined);
  writeFileSync(pluginConfig.labChatterGroupTargetFile, group);
  assert.match(prompt(companion)!, /泡面机/u);
  assert.doesNotMatch(prompt(companion)!, /唱歌/u);
  assert.equal(prompt(other), undefined);
  assert.equal(prompt('agent:main:whatsapp:secondary:direct:123'), undefined);
});

test('accepted photo draft progresses silently even when no image can be sent', async t => {
  const { events } = setup(t);
  let now = Date.parse('2026-12-07T04:00:00Z');
  const controller = new LabChatterController({
    events: () => events, now: () => now, policy: { minGapMs: hour, maxGapMs: hour },
    readMainGroupId: async () => group, enabledSpeakers: () => [...LAB_SPEAKERS],
    readSoul: async agent => 'profile for ' + agent,
    companionE164s: async () => ({}), groupMembers: () => [], groupMemberNames: () => [],
    complete: async prompt => {
      assert.match(prompt, /静默进展/u);
      return JSON.stringify({ text: '今天天气真好', imagePrompt: 'sky', event: { change: start, text: '泡面机冒烟了' } });
    },
    generateImage: async () => Buffer.alloc(0), directSenderFor: () => ({
      selfJid: () => undefined, sendStatus: async () => undefined, sendGroupImage: async () => assert.fail(),
    }),
  });
  await controller.tick();
  now += hour;
  assert.equal((await controller.tick()).reason, 'image_unavailable');
  assert.match(events.render(now), /泡面机/u);
});

test('only model-selected archive rows surface regardless of wording or recency', async t => {
  const { events } = setup(t);
  for (const [i, title] of ['泡面机', '天线', '微波炉'].entries()) {
    const now = i * hour;
    assert.ok(events.apply({ ...start, title }, '真由理帮忙组装', now));
    const token = JSON.parse(events.render(now).split('\n')[0]!).token;
    assert.ok(events.apply({ action: 'end', token }, '真由理试用成功', now + 1));
  }
  for (const invalid of [{}, {indices: [3]}, {indices:[1,1]}, {indices:['1']}, undefined]) {
    assert.equal(await events.recall('泡面机', async () => invalid, 75 * hour), '');
  }
  assert.equal(await events.recall('泡面机', async () => { throw Error(); }, 75 * hour), '');
  const result = await events.recall('上次那个煮面的装置呢', async () => ({indices:[2]}), 75 * hour);
  assert.equal(JSON.parse(result.split('\n')[0]!).title, '泡面机');
});

test('only main is scheduled for spontaneous events, and test activity cannot delay it', async t => {
  const { pluginConfig, dir } = setup(t);
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.parse('2026-12-07T04:00:00Z') });
  let service!: { start(): Promise<void>; stop(): void };
  let dispatch!: (event: object, context: object) => void;
  const labChatterStateFile = join(dir, 'schedule');
  const target = [...TEST_GROUP_IDS][0]!;
  registerLabChatterService({
    pluginConfig: { ...pluginConfig, labChatterStateFile, labChatterMode: 'deliver' },
    config: {}, logger: { info() {}, warn: assert.fail },
    on(_: string, fn: typeof dispatch) { dispatch = fn; },
    registerService(value: typeof service) { service = value; },
  } as never);
  await service.start();
  try {
    dispatch({}, { conversationId: target });
    t.mock.timers.tick(60_000);
    await new Promise(resolve => setImmediate(resolve));
    const files = readdirSync(dir).filter(f => f.startsWith('schedule.test-'));
    assert.deepEqual(files, []);
    const primary = new LabChatterStateStore(labChatterStateFile).read();
    assert.equal(primary.lastActivityAt, 0);
    assert.ok(primary.nextEligibleAt > Date.now());
    dispatch({}, { conversationId: group });
    assert.ok(new LabChatterStateStore(labChatterStateFile).read().lastActivityAt > 0);
  } finally {
    service.stop();
  }
});
