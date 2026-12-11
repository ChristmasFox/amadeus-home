import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { OpenClawPluginApi } from 'openclaw/plugin-sdk/core';
import { enqueueOwnerEvent, OwnerNotifier, ownerEvent } from '../src/owner.js';

const bridgeDirectory = fileURLToPath(new URL('../../../infra/network-observatory/alert-bridge', import.meta.url));
const postToBridge = `
import json, logging, socket, sys, threading, urllib.request
sys.path.insert(0, sys.argv[1])
from alert_bridge import AlertBridgeServer, BridgeConfig
host = socket.gethostbyname('localhost')
server = AlertBridgeServer(BridgeConfig(bind=host, port=0, token_file=sys.argv[3], outbox_dir=sys.argv[2]), logging.getLogger('integration'))
thread = threading.Thread(target=server.serve_forever, daemon=True)
thread.start()
try:
    url = 'http://' + host + ':' + str(server.server_port) + '/webhook/grafana'
    request = urllib.request.Request(url, data=sys.stdin.buffer.read(), headers={'Content-Type': 'application/json', 'Authorization': 'Bearer test-token'}, method='POST')
    with urllib.request.build_opener(urllib.request.ProxyHandler({})).open(request, timeout=5) as response:
        print(response.read().decode())
finally:
    server.shutdown()
    server.server_close()
    thread.join()
`;

const bridgeWithReminders = `
import json, socket, sys, threading, urllib.request
from pathlib import Path
sys.path.insert(0, sys.argv[1])
from alert_bridge import AlertBridgeServer, BridgeConfig
host = socket.gethostbyname('localhost')
server = AlertBridgeServer(BridgeConfig(bind=host, port=0, token_file=sys.argv[3], outbox_dir=sys.argv[2], reminder_state_dir=sys.argv[4]))
thread = threading.Thread(target=server.serve_forever, daemon=True)
thread.start()
try:
    if sys.argv[5] == 'reminder':
        states = list(Path(sys.argv[4]).glob('[0-9a-f]' * 40 + '.json'))
        assert len(states) == 1
        state = json.loads(states[0].read_text())
        due = state.get('next_due', 0)
        server.reminders.due(server.dispatch_event, due)
        print('{}')
    else:
        url = 'http://' + host + ':' + str(server.server_port) + '/webhook/grafana'
        request = urllib.request.Request(url, data=sys.stdin.buffer.read(), headers={'Content-Type': 'application/json', 'Authorization': 'Bearer test-token'}, method='POST')
        with urllib.request.build_opener(urllib.request.ProxyHandler({})).open(request, timeout=5) as response:
            print(response.read().decode())
finally:
    server.shutdown()
    server.server_close()
    thread.join()
`;

test('persistent reminders pass through the real owner consumer and stop on recovery', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'grafana-reminder-owner-'));
  const outbox = join(directory, 'outbox');
  const state = join(directory, 'state');
  const token = join(directory, 'token');
  const target = join(directory, 'target');
  try {
    await writeFile(token, 'test-token');
    await writeFile(target, 'whatsapp:+15550100000');
    const alert = { status: 'firing', fingerprint: 'reminder-integration', startsAt: '2026-12-08T04:00:00Z',
      labels: { alertname: 'VPSServiceDown', service: 'caddy', severity: 'critical' },
      annotations: { summary: 'synthetic sustained fault' } };
    const payload = { status: 'firing', alerts: [alert] };
    const callBridge = (action: 'post' | 'reminder'): unknown => {
      const result = spawnSync('python3', ['-c', bridgeWithReminders, bridgeDirectory, outbox, token, state, action], {
        input: JSON.stringify(payload), encoding: 'utf8', env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' },
      });
      assert.equal(result.status, 0, result.stderr);
      return JSON.parse(result.stdout);
    };
    const delivered: Array<Record<string, unknown>> = [];
    const api = {
      runtime: { gateway: { request: async (method: string, params: Record<string, unknown>) => {
        if (method === 'channels.status') return { channelAccounts: { whatsapp: [{ accountId: 'test', linked: true, running: true, connected: true }] } };
        delivered.push(params);
        return {};
      } } },
      logger: { warn() {} },
    } as unknown as OpenClawPluginApi;
    const notifier = new OwnerNotifier(api, { ownerTargetFile: target, ownerWhatsappAccountId: 'test', notificationOutboxDir: outbox } as never);
    assert.deepEqual(callBridge('post'), { accepted: 1, deduplicated: 0 });
    assert.equal(await notifier.drain(), 1);
    assert.deepEqual(callBridge('post'), { accepted: 0, deduplicated: 1 });
    callBridge('reminder');
    assert.equal(await notifier.drain(), 1);
    assert.match(String(delivered[1]?.idempotencyKey), /^grafana-reminder:/u);
    payload.status = 'resolved';
    alert.status = 'resolved';
    assert.deepEqual(callBridge('post'), { accepted: 1, deduplicated: 0 });
    assert.equal(await notifier.drain(), 1);
    assert.deepEqual(callBridge('post'), { accepted: 0, deduplicated: 1 });
    callBridge('reminder');
    assert.equal(await notifier.drain(), 0);
    assert.equal(delivered.length, 3);
    assert.deepEqual(delivered.map(({ channel }) => channel), ['whatsapp', 'whatsapp', 'whatsapp']);
    assert.equal(delivered[0]?.idempotencyKey, 'grafana-alerting:reminder-integration:firing:2026-12-08T04:00:00Z');
    assert.equal(delivered[2]?.idempotencyKey, 'grafana-alerting:reminder-integration:resolved:2026-12-08T04:00:00Z');
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('webhook reaches the owner consumer after channel recovery and sends a recovery event once', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'grafana-owner-integration-'));
  const outbox = join(directory, 'outbox');
  const token = join(directory, 'token');
  const target = join(directory, 'target');
  try {
    await writeFile(token, 'test-token');
    await writeFile(target, 'whatsapp:+15550100000');
    const webhook = (status: 'firing' | 'resolved') => {
      const payload = {
        status,
        alerts: [{
          status,
          fingerprint: 'synthetic-fingerprint',
          startsAt: '2026-12-08T04:00:00Z',
          endsAt: status === 'resolved' ? '2026-12-08T04:10:00Z' : '0001-01-01T00:00:00Z',
          labels: { alertname: 'M204ServiceDown', service: 'ssh', severity: 'critical' },
          annotations: { summary: 'synthetic service outage' },
        }],
      };
      const result = spawnSync('python3', ['-c', postToBridge, bridgeDirectory, outbox, token], {
        input: JSON.stringify(payload), encoding: 'utf8', env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' },
      });
      assert.equal(result.status, 0, result.stderr);
      return JSON.parse(result.stdout) as { accepted: number; deduplicated: number };
    };

    let connected = false;
    let failSend = false;
    let cachedFailure = false;
    const delivered: Array<Record<string, unknown>> = [];
    const warnings: string[] = [];
    const api = {
      runtime: { gateway: { request: async (method: string, params: Record<string, unknown>) => {
        if (method === 'channels.status') return { channelAccounts: { whatsapp: [{ accountId: 'test', linked: true, running: true, connected }] } };
        if (failSend) cachedFailure = true;
        if (cachedFailure) throw new Error('synthetic gateway failure');
        delivered.push(params);
        return {};
      } } },
      logger: { warn: (message: string) => warnings.push(message) },
    } as unknown as OpenClawPluginApi;
    const notifier = new OwnerNotifier(api, { ownerTargetFile: target, ownerWhatsappAccountId: 'test', notificationOutboxDir: outbox } as never);

    assert.deepEqual(webhook('firing'), { accepted: 1, deduplicated: 0 });
    assert.equal(await notifier.drain(), 0);
    assert.equal(delivered.length, 0);
    assert.equal((await readdir(outbox)).filter((name) => name.endsWith('.pending.json')).length, 1);
    assert.match(warnings.join('\n'), /not ready/u);

    connected = true;
    failSend = true;
    assert.equal(await notifier.drain(), 0);
    assert.equal(delivered.length, 0);
    assert.equal((await readdir(outbox)).filter((name) => name.endsWith('.pending.json')).length, 1);
    assert.match(warnings.join('\n'), /synthetic gateway failure/u);

    failSend = false;
    assert.equal(await notifier.drain(), 0);
    assert.equal(delivered.length, 0);
    assert.equal((await readdir(outbox)).filter((name) => name.endsWith('.pending.json')).length, 1);
    // Simulate the gateway's failure-cache expiry without a real-time wait.
    cachedFailure = false;
    assert.equal(await notifier.drain(), 1);
    assert.equal(delivered[0]?.channel, 'whatsapp');
    assert.equal(delivered[0]?.idempotencyKey, 'grafana-alerting:synthetic-fingerprint:firing:2026-12-08T04:00:00Z');
    assert.doesNotMatch(String(delivered[0]?.message), /M204ServiceDown|synthetic service outage/u);
    assert.deepEqual(webhook('firing'), { accepted: 0, deduplicated: 1 });
    assert.equal(await notifier.drain(), 0);
    assert.equal(delivered.length, 1);

    assert.deepEqual(webhook('resolved'), { accepted: 1, deduplicated: 0 });
    assert.equal(await notifier.drain(), 1);
    assert.equal(delivered[1]?.idempotencyKey, 'grafana-alerting:synthetic-fingerprint:resolved:2026-12-08T04:00:00Z');
    assert.deepEqual(webhook('resolved'), { accepted: 0, deduplicated: 1 });
    assert.equal(await notifier.drain(), 0);
    assert.equal(delivered.length, 2);
    assert.equal((await readdir(outbox)).filter((name) => name.endsWith('.pending.json')).length, 0);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('gateway queue custody must not trigger a second owner send', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'grafana-owner-custody-'));
  try {
    const target = join(directory, 'target');
    const outbox = join(directory, 'outbox');
    await writeFile(target, 'whatsapp:+15550100000');
    const event = ownerEvent({
      type: 'owner_notification', eventType: 'test', source: 'test', eventKey: 'test:gateway-custody',
      severity: 'error', significance: 'major', theme: 'worldline_divergence',
      headline: 'Synthetic failure', facts: [], summary: 'test', occurredAt: '2026-12-08T04:00:00Z',
    });
    await enqueueOwnerEvent(event, outbox);

    let first = true;
    let gatewayQueuePending = false;
    let delivered = 0;
    const api = {
      runtime: { gateway: { request: async (method: string) => {
        if (method === 'channels.status') return { channelAccounts: { whatsapp: [{ accountId: 'test', linked: true, running: true, connected: true }] } };
        if (first) {
          first = false;
          gatewayQueuePending = true;
          const error = Object.assign(new Error('gateway owns delivery'), {
            name: 'GatewayClientRequestError', gatewayCode: 'UNAVAILABLE', details: { code: 'OUTBOUND_DELIVERY_QUEUED' },
          });
          throw error;
        }
        delivered += 1;
        return {};
      } } },
      logger: { warn() {} },
    } as unknown as OpenClawPluginApi;
    const notifier = new OwnerNotifier(api, { ownerTargetFile: target, ownerWhatsappAccountId: 'test', notificationOutboxDir: outbox } as never);
    assert.equal(await notifier.drain(), 0);
    assert.equal((await readdir(outbox)).filter((name) => name.endsWith('.gateway-owned.pending.json')).length, 1);
    assert.equal(await enqueueOwnerEvent(event, outbox), 'already-pending');
    // Simulate another owner attempt after the gateway error cache expires.
    const restarted = new OwnerNotifier(api, { ownerTargetFile: target, ownerWhatsappAccountId: 'test', notificationOutboxDir: outbox } as never);
    await restarted.drain();
    if (gatewayQueuePending) delivered += 1;
    assert.equal(delivered, 1, 'owner retry and gateway recovery both delivered the event');
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('direct notification reports gateway custody as unconfirmed and does not resend', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'owner-direct-custody-'));
  try {
    const target = join(directory, 'target');
    const outbox = join(directory, 'outbox');
    await writeFile(target, 'whatsapp:+15550100000');
    let attempts = 0;
    const api = {
      runtime: { gateway: { request: async (method: string) => {
        if (method === 'channels.status') return { channelAccounts: { whatsapp: [{ accountId: 'test', linked: true, running: true, connected: true }] } };
        attempts += 1;
        throw Object.assign(new Error('gateway owns delivery'), {
          name: 'GatewayClientRequestError', gatewayCode: 'UNAVAILABLE', details: { code: 'OUTBOUND_DELIVERY_QUEUED' },
        });
      } } },
      logger: { warn() {} },
    } as unknown as OpenClawPluginApi;
    const notifier = new OwnerNotifier(api, { ownerTargetFile: target, ownerWhatsappAccountId: 'test', notificationOutboxDir: outbox } as never);
    const event = ownerEvent({
      type: 'owner_notification', eventType: 'test', source: 'test', eventKey: 'test:direct-custody',
      severity: 'error', significance: 'major', theme: 'worldline_divergence',
      headline: 'Synthetic failure', facts: [], summary: 'test', occurredAt: '2026-12-08T04:00:00Z',
    });
    assert.deepEqual(await notifier.notify(event), { status: 'queued', detail: 'Gateway owns delivery; delivery remains unconfirmed' });
    assert.deepEqual(await notifier.notify(event), { status: 'queued', detail: 'Gateway owns delivery; delivery remains unconfirmed' });
    assert.equal(await notifier.drain(), 0);
    assert.equal(attempts, 1);
    assert.equal((await readdir(outbox)).filter((name) => name.endsWith('.gateway-owned.pending.json')).length, 1);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
