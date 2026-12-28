import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import type { OpenClawPluginApi } from 'openclaw/plugin-sdk/core';
import { TEST_GROUP_IDS } from '@agent/identity';
import { registerIbm5100 } from '../src/capabilities/ibm5100/register.js';
import { labGroupEnabled } from '../src/delivery-boundary.js';

const account = { agentId: 'main', messageChannel: 'whatsapp', agentAccountId: 'secondary' };
const dm = {
  ...account, sessionKey: 'agent:main:whatsapp:secondary:direct:+12025550123',
  senderIsOwner: true, requesterSenderId: '+12025550123',
};
const group = (id: string) => ({
  ...account, sessionKey: `agent:main:whatsapp:group:${id}:thread:whatsapp-account-secondary`,
  nativeChannelId: id, senderIsOwner: false,
});
const main = group('123456@g.us');
type Factory = (context: unknown) => { execute(id: string, raw: unknown): Promise<{ details: unknown }> } | null;

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'ibm5100-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const ownerTargetFile = join(dir, 'owner');
  const labChatterGroupTargetFile = join(dir, 'group');
  writeFileSync(ownerTargetFile, dm.requesterSenderId);
  writeFileSync(labChatterGroupTargetFile, main.nativeChannelId);
  const tools = new Map<string, Factory>();
  const api = {
    pluginConfig: { ownerTargetFile, labChatterGroupTargetFile, ownerWhatsappAccountId: 'secondary' },
    registerTool(factory: Factory, { name }: { name: string }) { tools.set(name, factory); },
  } as unknown as OpenClawPluginApi;
  registerIbm5100(api, id => labGroupEnabled(api, id));
  assert.equal(tools.size, 3);
  return { tools, ownerTargetFile, labChatterGroupTargetFile };
}

test('only the configured owner DM, main group and test group can discover and run PC tools', async t => {
  const { tools, labChatterGroupTargetFile, ownerTargetFile } = fixture(t);
  for (const make of tools.values()) {
    for (const route of [main, group([...TEST_GROUP_IDS][0]!), dm]) assert.ok(make(route));
    for (const route of [
      { ...dm, senderIsOwner: false }, { ...dm, requesterSenderId: '+12025550124' },
      { ...dm, sessionKey: 'agent:main:cron:report' }, { ...dm, nativeChannelId: main.nativeChannelId },
      { ...main, messageChannel: 'telegram' }, { ...main, agentId: 'mayuri' },
      { ...main, agentAccountId: 'okabe' }, { ...main, nativeChannelId: '999@g.us' },
      { ...main, deliveryContext: { to: '999@g.us' } }, { ...main, sessionKey: main.sessionKey + ':other' },
      { ...group('999@g.us'), senderIsOwner: true },
    ]) assert.equal(make(route), null);
  }
  const snapshot = tools.get('amadeus_ibm5100_snapshot')!;
  const held = [snapshot(dm)!, snapshot(main)!];
  writeFileSync(ownerTargetFile, '+12025550124');
  writeFileSync(labChatterGroupTargetFile, '999@g.us');
  for (const tool of held) assert.deepEqual((await tool.execute('id', {})).details, { status: 'forbidden' });
});

test('bounded historical queries use catalog names and absolute instants, never free text or commands', async t => {
  const { tools } = fixture(t);
  const calls: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    calls.push(url);
    assert.equal(init.redirect, 'error');
    return Response.json({ status: 'ok', metrics: ['future_sensor'] });
  });
  const run = async (path: string, data: unknown) => (await tools.get('amadeus_ibm5100_' + path)!(main)!.execute('id', data)).details;
  for (const invalid of [
    { metrics: ['foo&expr=x'] }, { metrics: ['x'.repeat(65)] }, { metrics: [] },
    { metrics: ['x', 'x'] }, { buckets: 25 }, { minutes: 1441 }, { command: 'anything' }, { end: 'yesterday' },
  ]) assert.deepEqual(await run('history', { metrics: ['future_sensor'], ...invalid }), { status: 'invalid_parameters' });
  assert.deepEqual(await run('snapshot', { url: 'invalid' }), { status: 'invalid_parameters' });
  t.mock.method(Date, 'now', () => Date.parse('2026-03-03T04:15:00Z'));
  for (const end of ['2026-02-30T01:23:00Z', '2026-03-04T00:00Z', '2025-01-01T08:00Z']) {
    assert.deepEqual(await run('history', { metrics: ['future_sensor'], end }), { status: 'invalid_time' });
  }
  assert.equal(calls.length, 0);
  assert.deepEqual(await run('catalog', {}), { status: 'ok', metrics: ['future_sensor'] });
  await run('history', { metrics: ['future_sensor'], minutes: 15, end: '2026-03-03T12:00+08:00', buckets: 3 });
  const until = Date.parse('2026-03-03T04:00Z') / 1000;
  assert.deepEqual(calls, ['http://ibm5100-reader:8080/catalog',
    `http://ibm5100-reader:8080/history?metrics=future_sensor&start=${until - 900}&end=${until}&buckets=3`]);
});

test('PC unreachable, missing samples and monitoring failure stay distinct', async t => {
  const snapshot = fixture(t).tools.get('amadeus_ibm5100_snapshot')!(dm)!;
  const responses = [Response.json({ status: 'unreachable' }), Response.json({ status: 'no_data' }),
    new Response('secret error', { status: 503 }), new Response('bad data')];
  t.mock.method(globalThis, 'fetch', async () => responses.shift());
  for (const status of ['unreachable', 'no_data', 'unavailable', 'unavailable']) {
    assert.deepEqual((await snapshot.execute('id', {})).details, { status });
  }
});
