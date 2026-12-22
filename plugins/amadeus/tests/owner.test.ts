import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import type { OpenClawPluginApi, OpenClawPluginToolContext } from 'openclaw/plugin-sdk/core';
import type { OwnerNotificationPresentation } from '@rine-kit/presentation';
import { enqueueOwnerEvent, isTrustedOwnerContext, notificationParts, OwnerNotifier, ownerEvent, ownerEventForContext, renderOwnerMessage } from '../src/owner.js';

function notification(overrides: Partial<OwnerNotificationPresentation> = {}): OwnerNotificationPresentation {
  return {
    type: 'owner_notification',
    eventType: 'test',
    severity: 'info',
    significance: 'notable',
    theme: 'worldline_observation',
    eventKey: 'test:event',
    source: 'test',
    headline: 'Test',
    facts: [],
    summary: 'hello',
    occurredAt: '2026-09-20T00:00:00.000Z',
    ...overrides,
  };
}

test('owner delivery standardizes titles and keeps the structured body', () => {
  const event = ownerEvent(notification({
    headline: 'Amadeus • D-Mail · ☁️ VPS\n晨间报告',
    theme: 'dmail',
    facts: [{ label: '服务', value: 3, evidenceRefs: ['probe'] }],
    worldLineClosing: true,
  }));
  assert.equal(renderOwnerMessage(event), 'Amadeus ✉ VPS 晨间报告\n\n*「D-Mail」* hello\n\n- 服务：3\n\nEl Psy Kongroo.');
  assert.equal(event.headline, 'Amadeus • D-Mail · ☁️ VPS\n晨间报告');
});

test('only versioned formal release notices open directly with the changelog', () => {
  const release = notification({
    source: 'amadeus-release', eventType: 'amadeus-release', eventKey: 'amadeus-release:2.3.4',
    headline: 'Lab 2.3.4 正式发布成功', severity: 'success', theme: 'worldline_convergence',
    summary: '✨ **新功能**\n- 更新贴纸工坊', facts: [{ label: '版本', value: '2.3.4', evidenceRefs: [] }],
    worldLineClosing: true,
  });
  assert.equal(renderOwnerMessage(ownerEvent(release)),
    'Amadeus ✓ Lab 2.3.4 正式发布成功\n\n✨ **新功能**\n- 更新贴纸工坊\n\n- 版本：2.3.4\n\nEl Psy Kongroo.');
  const parts = notificationParts(ownerEvent({ ...release, summary: '更新内容\n'.repeat(700) }));
  assert.ok(parts.length > 1);
  for (const part of parts) assert.doesNotMatch(renderOwnerMessage(part), /世界线收束/u);
  const recovery = ownerEvent({ ...release, eventKey: 'lab-guardian:ci-123-1:recovered', headline: '发布恢复' });
  assert.match(renderOwnerMessage(recovery), /\*「世界线收束」\*/u);
});

test('D-Mail uses one envelope regardless of status and preserves multiline summaries', () => {
  for (const severity of ['success', 'warning', 'error'] as const) {
    const event = ownerEvent(notification({
      theme: 'dmail', severity, headline: '✉ D-Mail 样式预览', summary: '第一行。\n第二行。',
    }));
    assert.equal(renderOwnerMessage(event), 'Amadeus ✉ D-Mail 样式预览\n\n*「D-Mail」* 第一行。\n第二行。');
  }
});

test('the first fact follows the theme when there is no summary', () => {
  const event = ownerEvent(notification({ summary: '', facts: [{ label: '计数', value: 0, evidenceRefs: [] }] }));
  assert.equal(renderOwnerMessage(event), 'Amadeus Test\n\n*「世界线观测」* 计数：0');
});

test('owner delivery adapts legacy titles and preserves Grafana drill and reminder categories', () => {
  for (const [severity, theme, headline, expected] of [
    ['success', 'worldline_convergence', 'Amadeus v1 · 世界线收束', '✓ v1\n\n*「世界线收束」*'],
    ['success', 'worldline_observation', 'Lab 候选部署成功', '✓ Lab 候选部署成功\n\n*「世界线观测」*'],
    ['info', 'dmail', '*D-Mail · IBM-5100*　12/17 晨报', '✉ IBM-5100 12/17 晨报\n\n*「D-Mail」*'],
    ['warning', 'worldline_divergence', '世界线偏移 · 存储容量预警', '△ 存储容量预警\n\n*「世界线偏移」*'],
    ['error', 'ibn_5100', '关键节点失联', '✕ 关键节点失联\n\n*「IBN 5100」*'],
    ['info', 'worldline_observation', 'Amadeus • 世界线观测', 'test\n\n*「世界线观测」*'],
  ] as const) {
    const event = ownerEvent(notification({ severity, theme, headline }));
    assert.equal(renderOwnerMessage(event), `Amadeus ${expected} hello`);
  }
  for (const [headline, expected] of [
    ['Amadeus · 演练 · 🧪 告警', '◇ 告警\n\n*「演练」*'],
    ['Amadeus · 世界线档案 · 🔁 备份超期（持续故障提醒）', '↻ 备份超期（持续故障提醒）\n\n*「世界线档案」*'],
  ] as const) {
    const event = ownerEvent(notification({ source: 'grafana-alerting', headline }));
    assert.equal(renderOwnerMessage(event), `Amadeus ${expected} hello`);
  }
});

test('owner context trusts only owner senders or OpenClaw cron sessions', () => {
  const base = {} as OpenClawPluginToolContext;
  assert.equal(isTrustedOwnerContext({ ...base, senderIsOwner: true }), true);
  assert.equal(isTrustedOwnerContext({ ...base, sessionKey: 'cron:job:run:id' }), true);
  assert.equal(isTrustedOwnerContext({ ...base, sessionKey: 'agent:main:cron:job:run:id' }), true);
  assert.equal(isTrustedOwnerContext({ ...base, sessionKey: 'agent:main:chat' }), false);
  assert.equal(isTrustedOwnerContext({ ...base, senderIsOwner: false, sessionKey: 'agent:main:cronical:chat' }), false);
});

test('manual VPS cron runs cannot consume the scheduled report event key', () => {
  const input = notification({
    eventKey: 'vps-report:2026-09-18:evening',
    source: 'vps-report',
    headline: 'VPS 晚间状态',
    summary: 'ok',
    occurredAt: '2026-09-18T20:26:17.000Z',
  });
  const actualManualSession = ownerEventForContext(
    input,
    { sessionKey: 'agent:main:cron:job:run:e8be58d6-ec22-4cd5-85c0-6d3784ac24ea' } as OpenClawPluginToolContext,
    new Date('2026-09-18T04:26:17.000Z'),
  );
  assert.equal(actualManualSession.eventKey, 'vps-report:manual:2026-09-18T04:26:17.000Z:evening');
  const liveManualSession = ownerEventForContext(
    { ...input, eventKey: 'vps-report:2026-10-08:evening' },
    { sessionKey: 'agent:main:cron:bfc071e5-31a1-4ca5-8836-b228e0f8589a:run:e8be58d6-ec22-4cd5-85c0-6d3784ac24ea' } as OpenClawPluginToolContext,
    new Date('2026-10-08T05:18:26.000Z'),
  );
  assert.equal(liveManualSession.eventKey, 'vps-report:manual:2026-10-08T05:18:26.000Z:evening');
  const markedManual = ownerEventForContext(
    input,
    { sessionKey: 'agent:main:cron:job:run:manual:job:1789734377892:1' } as OpenClawPluginToolContext,
    new Date('2026-09-18T13:30:00.000Z'),
  );
  assert.equal(markedManual.eventKey, 'vps-report:manual:2026-09-18T13:30:00.000Z:evening');
  const scheduled = ownerEventForContext(
    input,
    { sessionKey: 'agent:main:cron:job:run:scheduled-run-id' } as OpenClawPluginToolContext,
    new Date('2026-09-18T13:30:00.000Z'),
  );
  assert.equal(scheduled.eventKey, input.eventKey);
  const directOwner = ownerEventForContext(
    input,
    { senderIsOwner: true, sessionKey: 'agent:main:whatsapp:owner' } as OpenClawPluginToolContext,
    new Date('2026-09-18T13:30:00.000Z'),
  );
  assert.equal(directOwner.eventKey, 'vps-report:manual:2026-09-18T13:30:00.000Z:evening');
});

test('manual Mac Host cron runs cannot consume the scheduled report event key', () => {
  const input = notification({
    eventKey: 'mac-host-report:2026-09-18:morning',
    source: 'mac-host-report',
    headline: '🖥 M204 晨间状态',
    summary: 'ok',
    occurredAt: '2026-09-18T01:26:17.000Z',
  });
  const manual = ownerEventForContext(
    input,
    { sessionKey: 'agent:main:cron:job:run:manual:job:1789734377892:1' } as OpenClawPluginToolContext,
    new Date('2026-09-18T01:26:17.000Z'),
  );
  assert.equal(manual.eventKey, 'mac-host-report:manual:2026-09-18T01:26:17.000Z:morning');
});

test('manual market cron runs cannot consume the scheduled observation event key', () => {
  const input = notification({
    eventKey: 'market-indices:2026-09-18:close',
    source: 'market-indices',
    headline: 'Amadeus • 世界线观测 · 美股收盘',
    summary: 'ok',
    occurredAt: '2026-09-18T20:26:17.000Z',
  });
  const manual = ownerEventForContext(
    input,
    { sessionKey: 'agent:main:cron:job:run:manual:job:1789734377892:1' } as OpenClawPluginToolContext,
    new Date('2026-09-18T20:26:17.000Z'),
  );
  assert.equal(manual.eventKey, 'market-indices:manual:2026-09-18T20:26:17.000Z:close');
});

test('owner outbox is channel-free, atomic, and idempotent', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'amadeus-owner-'));
  try {
    const event = ownerEvent(notification({ dataUpdatedAt: '2026-09-19T23:00:00.000Z' }));
    assert.equal(await enqueueOwnerEvent(event, directory), 'queued');
    assert.equal(await enqueueOwnerEvent(event, directory), 'already-pending');
    const files = await readdir(directory);
    assert.equal(files.length, 1);
    assert.match(files[0]!, /\.pending\.json$/u);
    const stored = JSON.parse(await readFile(join(directory, files[0]!), 'utf8')) as Record<string, unknown>;
    assert.equal(stored.version, 1);
    assert.equal(stored.type, 'owner_notification');
    assert.equal(stored.eventKey, event.eventKey);
    assert.equal(stored.headline, event.headline);
    assert.equal(stored.summary, event.summary);
    assert.equal(stored.dataUpdatedAt, event.dataUpdatedAt);
    assert.equal('message' in stored, false);
    assert.equal('channel' in stored, false);
    assert.equal('recipient' in stored, false);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('hold manifest preserves existing backlog while new notifications drain and fails closed if unavailable', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'amadeus-owner-hold-'));
  try {
    const outbox = join(directory, 'outbox');
    const targetFile = join(directory, 'target');
    const holdFile = join(directory, 'hold.json');
    await writeFile(targetFile, 'whatsapp:+15550100000');
    const old = ownerEvent(notification({ eventKey: 'test:held' }));
    const fresh = ownerEvent(notification({ eventKey: 'test:fresh' }));
    await enqueueOwnerEvent(old, outbox);
    const held = await readdir(outbox);
    await writeFile(holdFile, JSON.stringify({ version: 1, held }));
    await enqueueOwnerEvent(fresh, outbox);
    const sent: Array<Record<string, unknown>> = [];
    const warnings: string[] = [];
    const api = {
      runtime: { gateway: { request: async (method: string, params: Record<string, unknown>) => {
        if (method === 'channels.status') return { channelAccounts: { whatsapp: [{ accountId: 'test', linked: true, running: true, connected: true }] } };
        sent.push(params);
        return {};
      } } },
      logger: { warn: (message: string) => warnings.push(message) },
    } as unknown as OpenClawPluginApi;
    const config = { ownerTargetFile: targetFile, ownerWhatsappAccountId: 'test', notificationOutboxDir: outbox, notificationHoldFile: holdFile } as never;
    const notifier = new OwnerNotifier(api, config);
    assert.equal(await notifier.drain(), 1);
    assert.equal(sent[0]?.idempotencyKey, 'test:fresh');
    assert.ok((await readdir(outbox)).includes(held[0]!));
    await enqueueOwnerEvent(ownerEvent(notification({ eventKey: 'test:later' })), outbox);
    await writeFile(holdFile, '{invalid');
    const restarted = new OwnerNotifier(api, config);
    assert.equal(await restarted.drain(), 0);
    assert.equal(sent.length, 1);
    assert.match(warnings.join('\n'), /hold manifest unavailable/u);
    assert.equal((await readdir(outbox)).filter((name) => name.endsWith('.pending.json')).length, 2);
    await writeFile(holdFile, JSON.stringify({ version: 1, held: ['../unsafe.pending.json'] }));
    assert.equal(await restarted.drain(), 0);
    assert.equal(sent.length, 1);
    await writeFile(holdFile, JSON.stringify({ version: 1, held }));
    assert.equal(await restarted.drain(), 1);
    assert.equal(sent[1]?.idempotencyKey, 'test:later');
    assert.ok((await readdir(outbox)).includes(held[0]!));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('legacy title/message payloads are readable only from pending files, not accepted by new enqueue writes', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'amadeus-owner-legacy-'));
  try {
    await assert.rejects(
      () => enqueueOwnerEvent({ eventKey: 'legacy:event', source: 'legacy', title: 'Legacy', message: 'old' } as never, directory),
      /structured presentation required/u,
    );
    const targetFile = join(directory, 'owner-target');
    await writeFile(targetFile, 'whatsapp:+8613800138000\n');
    await writeFile(join(directory, 'legacy.pending.json'), JSON.stringify({
      eventKey: 'legacy:event',
      source: 'legacy',
      title: 'Legacy',
      message: 'old message',
      occurredAt: '2026-09-20T00:00:00.000Z',
    }));
    const sent: Array<Record<string, unknown>> = [];
    const api = {
      runtime: { gateway: { request: async (method: string, params: Record<string, unknown>) => { if (method === 'channels.status') return { channelAccounts: { whatsapp: [{ accountId: 'secondary', linked: true, running: true, connected: true }] } }; sent.push(params); return {}; } } },
      logger: { warn() {} },
    } as unknown as OpenClawPluginApi;
    const notifier = new OwnerNotifier(api, { ownerTargetFile: targetFile, ownerWhatsappAccountId: 'secondary', notificationOutboxDir: directory } as never);
    assert.equal(await notifier.drain(), 1);
    assert.equal(sent[0]?.message, 'Amadeus Legacy\n\n*「世界线观测」* old message');
    assert.equal(sent[0]?.agentId, 'main');
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('Grafana bridge events pass validation and drain through a temporary outbox', async () => {
  const bridge = fileURLToPath(new URL('../../../infra/network-observatory/alert-bridge', import.meta.url));
  const python = `import json,sys\nsys.path.insert(0,sys.argv[1])\nfrom alert_bridge import build_outbox_events\nfor severity,status in [('critical','firing'),('warning','firing'),('unknown','firing'),('critical','resolved')]:\n print(json.dumps(build_outbox_events({'status':status,'alerts':[{'status':status,'labels':{'severity':severity,'alertname':'test'},'fingerprint':'abc','startsAt':'2026-12-08T04:00:00Z','endsAt':'2026-12-08T04:10:00Z'}]})[0]))`;
  const result = spawnSync('python3', ['-c', python, bridge], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  const events = result.stdout.trim().split('\n').map((line) => ownerEvent(JSON.parse(line)));
  assert.deepEqual(events.map((event) => event.severity), ['error', 'warning', 'info', 'success']);
  assert.equal(events[0]?.significance, 'major');
  assert.equal(events[0]?.theme, 'worldline_divergence');
  const directory = await mkdtemp(join(tmpdir(), 'amadeus-grafana-outbox-'));
  try {
    const targetFile = join(directory, 'owner-target');
    await writeFile(targetFile, 'whatsapp:+15550100000\n');
    const sent: Array<Record<string, unknown>> = [];
    const api = {
      runtime: { gateway: { request: async (method: string, params: Record<string, unknown>) => {
        if (method === 'channels.status') return { channelAccounts: { whatsapp: [{ accountId: 'test', linked: true, running: true, connected: true }] } };
        sent.push(params);
        return {};
      } } },
      logger: { warn() {} },
    } as unknown as OpenClawPluginApi;
    const event = events[0]!;
    assert.equal(await enqueueOwnerEvent(event, directory), 'queued');
    assert.equal(await enqueueOwnerEvent(event, directory), 'already-pending');
    const notifier = new OwnerNotifier(api, { ownerTargetFile: targetFile, ownerWhatsappAccountId: 'test', notificationOutboxDir: directory } as never);
    assert.equal(await notifier.drain(), 1);
    assert.equal(sent[0]?.idempotencyKey, event.eventKey);
    assert.equal(sent[0]?.channel, 'whatsapp');
    assert.match(String(sent[0]?.message), /^Amadeus ✕ Grafana 发出告警\n\n\*「世界线观测」\*/u);
    assert.equal(await enqueueOwnerEvent(event, directory), 'already-sent');
    assert.equal(await notifier.drain(), 0);
    assert.equal(sent.length, 1);
    const resolved = events[3]!;
    assert.equal(await enqueueOwnerEvent(resolved, directory), 'queued');
    assert.equal(await notifier.drain(), 1);
    assert.equal(resolved.theme, 'worldline_convergence');
    assert.equal(sent[1]?.idempotencyKey, resolved.eventKey);
    assert.equal(sent[1]?.message, 'Amadeus ✓ Grafana 告警解除\n\n*「世界线收束」*\n\nEl Psy Kongroo');
    assert.equal(await enqueueOwnerEvent(resolved, directory), 'already-sent');
    assert.equal(sent.length, 2);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('invalid structured pending event reports the validation error and stays queued', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'amadeus-owner-invalid-'));
  try {
    await writeFile(join(directory, 'invalid.pending.json'), JSON.stringify({ ...notification(), severity: 'critical' }));
    const warnings: string[] = [];
    const api = { runtime: { gateway: { request: async () => { throw new Error('must not send'); } } }, logger: { warn: (message: string) => warnings.push(message) } } as unknown as OpenClawPluginApi;
    const notifier = new OwnerNotifier(api, { notificationOutboxDir: directory } as never);
    assert.equal(await notifier.drain(), 0);
    assert.match(warnings.join('\n'), /severity is invalid/u);
    assert.deepEqual(await readdir(directory), ['invalid.pending.json']);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('invalid pending events do not starve later valid notifications', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'amadeus-owner-fairness-'));
  try {
    const targetFile = join(directory, 'owner-target');
    await writeFile(targetFile, 'whatsapp:+15550100000\n');
    for (const name of ['a', 'b']) {
      await writeFile(join(directory, `${name}.pending.json`), JSON.stringify({ ...notification(), severity: 'critical' }));
    }
    await writeFile(join(directory, 'z.pending.json'), JSON.stringify(notification({ eventKey: 'valid:event' })));
    const sent: Array<Record<string, unknown>> = [];
    const api = {
      runtime: { gateway: { request: async (method: string, params: Record<string, unknown>) => {
        if (method === 'channels.status') return { channelAccounts: { whatsapp: [{ accountId: 'test', linked: true, running: true, connected: true }] } };
        sent.push(params);
        return {};
      } } },
      logger: { warn() {} },
    } as unknown as OpenClawPluginApi;
    const notifier = new OwnerNotifier(api, { ownerTargetFile: targetFile, ownerWhatsappAccountId: 'test', notificationOutboxDir: directory } as never);
    assert.equal(await notifier.drain(2), 0);
    assert.equal(await notifier.drain(2), 1);
    assert.equal(sent[0]?.idempotencyKey, 'valid:event');
    assert.deepEqual((await readdir(directory)).filter((name) => name.endsWith('.pending.json')).sort(), ['a.pending.json', 'b.pending.json']);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('overlapping drains do not send the same queued event twice', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'amadeus-owner-overlap-'));
  try {
    const targetFile = join(directory, 'owner-target');
    await writeFile(targetFile, 'whatsapp:+15550100000\n');
    await writeFile(join(directory, 'one.pending.json'), JSON.stringify(notification()));
    let release: () => void = () => {};
    const blocked = new Promise<void>((resolve) => { release = resolve; });
    let sends = 0;
    const api = {
      runtime: { gateway: { request: async (method: string) => {
        if (method === 'channels.status') return { channelAccounts: { whatsapp: [{ accountId: 'test', linked: true, running: true, connected: true }] } };
        sends += 1;
        await blocked;
        return {};
      } } },
      logger: { warn() {} },
    } as unknown as OpenClawPluginApi;
    const notifier = new OwnerNotifier(api, { ownerTargetFile: targetFile, ownerWhatsappAccountId: 'test', notificationOutboxDir: directory } as never);
    const first = notifier.drain();
    const second = notifier.drain();
    await new Promise((resolve) => setTimeout(resolve, 30));
    release();
    await Promise.all([first, second]);
    assert.equal(sends, 1);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('migration-safe owner notifier blocks direct delivery and pending-outbox retries', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'amadeus-owner-migration-safe-'));
  try {
    await writeFile(join(directory, 'pending.pending.json'), JSON.stringify(notification({ eventKey: 'migration:pending' })));
    let sendCount = 0;
    const api = {
      runtime: { gateway: { request: async () => { sendCount += 1; return {}; } } },
      logger: { warn() {} },
    } as unknown as OpenClawPluginApi;
    const notifier = new OwnerNotifier(api, {
      ownerTargetFile: join(directory, 'missing-owner-target'),
      ownerWhatsappAccountId: 'secondary',
      notificationOutboxDir: directory,
      ownerNotificationDeliveryEnabled: false,
    } as never);

    await assert.rejects(
      () => notifier.notify(ownerEvent(notification({ eventKey: 'migration:direct' }))),
      /disabled by migration-safe runtime policy/u,
    );
    assert.equal(await notifier.drain(), 0);
    assert.equal(sendCount, 0);
    assert.equal((await readdir(directory)).includes('pending.pending.json'), true);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('long owner notifications split without losing facts, update time, closing, or idempotency keys', () => {
  const event = ownerEvent(notification({
    eventKey: 'long:event',
    headline: 'Amadeus v1 · 世界线收束',
    theme: 'worldline_convergence',
    severity: 'success',
    dataUpdatedAt: '2026-09-19T23:00:00.000Z',
    summary: Array.from({ length: 400 }, (_, index) => `summary-${index}`).join(' '),
    facts: Array.from({ length: 12 }, (_, index) => ({ label: `fact-${index}`, value: index, evidenceRefs: [`evidence-${index}`] })),
    worldLineClosing: true,
  }));
  const parts = notificationParts(event);
  assert.ok(parts.length > 1);
  for (const [index, part] of parts.entries()) {
    const message = renderOwnerMessage(part);
    assert.ok(message.startsWith(`Amadeus ✓ v1 (${index + 1}/${parts.length})\n\n*「世界线收束」* `));
    assert.ok(message.length <= 2_800);
  }
  assert.deepEqual(parts.flatMap((part) => part.facts), event.facts);
  assert.ok(parts.every((part) => part.dataUpdatedAt === event.dataUpdatedAt));
  assert.equal(parts.filter((part) => part.worldLineClosing === true).length, 1);
  assert.equal(parts.at(-1)?.worldLineClosing, true);
  assert.equal(new Set(parts.map((part) => part.eventKey)).size, parts.length);
  assert.ok(parts.every((part) => part.eventKey.startsWith('long:event:part:')));
});

test('pending owner notification waits for the target WhatsApp account before using its idempotency key', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'amadeus-owner-ready-'));
  try {
    const targetFile = join(directory, 'owner-target');
    await writeFile(targetFile, 'whatsapp:+15550100000\n');
    const event = ownerEvent(notification({ eventKey: 'ready:one' }));
    await enqueueOwnerEvent(event, directory);
    let ready = false;
    const calls: string[] = [];
    const api = { runtime: { gateway: { request: async (method: string) => {
      calls.push(method);
      if (method === 'channels.status') return { channelAccounts: { whatsapp: [{ accountId: 'secondary', linked: true, running: true, connected: ready }] } };
      return {};
    } } }, logger: { warn() {} } } as unknown as OpenClawPluginApi;
    const notifier = new OwnerNotifier(api, { ownerTargetFile: targetFile, ownerWhatsappAccountId: 'secondary', notificationOutboxDir: directory } as never);
    assert.equal(await notifier.drain(), 0);
    assert.deepEqual(calls, ['channels.status']);
    assert.equal((await readdir(directory)).some((name) => name.endsWith('.pending.json')), true);
    ready = true;
    assert.equal(await notifier.drain(), 1);
    assert.deepEqual(calls, ['channels.status', 'channels.status', 'send']);
    assert.equal((await readdir(directory)).some((name) => name.endsWith('.pending.json')), false);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('pending notification retries after the target file is repaired', async () => {
  for (const initial of [undefined, 'invalid target\n']) {
    const directory = await mkdtemp(join(tmpdir(), 'amadeus-owner-target-retry-'));
    try {
      const targetFile = join(directory, 'owner-target');
      if (initial !== undefined) await writeFile(targetFile, initial);
      await enqueueOwnerEvent(ownerEvent(notification()), directory);
      let sends = 0;
      const api = { runtime: { gateway: { request: async (method: string) => {
        if (method === 'channels.status') return { channelAccounts: { whatsapp: [{ accountId: 'test', linked: true, running: true, connected: true }] } };
        sends += 1;
        return {};
      } } }, logger: { warn() {} } } as unknown as OpenClawPluginApi;
      const notifier = new OwnerNotifier(api, { ownerTargetFile: targetFile, ownerWhatsappAccountId: 'test', notificationOutboxDir: directory } as never);
      assert.equal(await notifier.drain(), 0);
      await writeFile(targetFile, 'whatsapp:+15550100000\n');
      assert.equal(await notifier.drain(), 1, `initial target: ${initial ?? 'missing'}`);
      assert.equal(sends, 1);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }
});
