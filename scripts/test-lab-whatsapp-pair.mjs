import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { eligible, link, replaceSession } from './lab-whatsapp-pair.mjs';

test('only a stopped, logged-out account is eligible', () => {
  const row = { enabled: true, running: false, healthState: 'logged-out', lastDisconnect: { status: 401 } };
  assert.ok(eligible(row));
  for (const change of [{ connected: true }, { enabled: false }, { running: true }, { restartPending: true },
    { lastDisconnect: { status: 408 } }, { healthState: 'conflict' }]) {
    assert.equal(eligible({ ...row, ...change }), false);
  }
});

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'lab-pair-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = join(root, 'test');
  mkdirSync(dir);
  const save = (path, id, extra = {}, file = 'creds.json') =>
    writeFileSync(join(path, file), JSON.stringify({ me: { id: id + '@s.whatsapp.net' }, ...extra }));
  save(dir, '123456:1');
  return { root, dir, save };
}

test('confirmed number is installed, previous session kept and temporary code removed', async t => {
  const { root, dir, save } = fixture(t);
  await replaceSession(dir, async (stage, number) => {
    assert.equal(number, '123456');
    for (const file of ['creds.json', 'creds.json.bak']) save(stage, number + ':2', { pairingCode: 'fixture' }, file);
  }, () => true);
  const backup = readdirSync(root).find(n => n.endsWith('.previous'));
  assert.match(readFileSync(join(root, backup, 'creds.json'), 'utf8'), /:1@/);
  for (const file of readdirSync(dir)) {
    const text = readFileSync(join(dir, file), 'utf8');
    assert.match(text, /:2@/);
    assert.doesNotMatch(text, /pairingCode/);
  }
});

test('failed login, changed account and concurrent recovery preserve the original', async t => {
  const { root, dir, save } = fixture(t);
  for (const reason of ['failed', 'mismatch', 'online']) {
    await assert.rejects(replaceSession(dir, async (stage, number) => {
      if (reason === 'failed') throw Error('failed');
      save(stage, reason === 'mismatch' ? '654321' : number);
    }, () => reason !== 'online'));
    assert.deepEqual(readdirSync(root), ['test']);
    assert.match(readFileSync(join(dir, 'creds.json'), 'utf8'), /:1@/);
  }
});

for (const outcome of ['connected', 'denied', 'timeout', 'write failure']) {
  test('phone pairing ' + outcome, async () => {
    const calls = [];
    const api = {
      async createWaSocket() {
        return { async requestPairingCode() { calls.push('request'); return 'TESTCODE'; } };
      },
      async waitForWhatsAppLoginResult(opts) {
        opts.onQr();
        opts.onQr();
        if (outcome === 'timeout') return new Promise(() => {});
        opts.onSocketReplaced({ replacement: true });
        if (outcome === 'write failure') opts.onCredentialPersistenceError();
        return { outcome: outcome === 'denied' ? 'failed' : 'connected' };
      },
      async closeWhatsAppSocketAndWait(sock) { calls.push(sock.replacement ? 'replacement' : 'initial'); },
      async waitForCredsSaveQueue() { calls.push('drain'); },
    };
    const result = link(api, 'fixture', '123456', code => calls.push(code), 30);
    if (outcome === 'connected') await result;
    else await assert.rejects(result);
    assert.deepEqual(calls, ['request', 'TESTCODE', outcome === 'timeout' ? 'initial' : 'replacement', 'drain']);
  });
}
