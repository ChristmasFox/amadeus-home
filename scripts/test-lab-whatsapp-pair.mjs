import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { eligible, link, pairingModules, replaceSession, submitPairRequest } from './lab-whatsapp-pair.mjs';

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

test('an empty account accepts a locally entered number but never overwrites another login', async t => {
  const { dir, save } = fixture(t);
  const connect = async (stage, number) => save(stage, number + ':2');
  await assert.rejects(replaceSession(dir, connect, () => true, '1234567'), /覆盖/);
  rmSync(join(dir, 'creds.json'));
  await assert.rejects(replaceSession(dir, connect, () => true), /--phone/);
  await assert.rejects(replaceSession(dir, connect, () => true, '000'), /无效/);
  await assert.rejects(replaceSession(dir, async stage => save(stage, '6543210'), () => true, '1234567'), /变化/);
  assert.deepEqual(readdirSync(dir), []);
  await replaceSession(dir, connect, () => true, '1234567');
  assert.match(readFileSync(join(dir, 'creds.json'), 'utf8'), /:2@/);
});

const request = () => ({ content: [{ tag: 'link_code_companion_reg', content: [
  { tag: 'link_code_pairing_nonce', content: '0' },
] }] });
const response = content => ({
  attrs: { type: 'result' },
  content: [{ tag: 'link_code_companion_reg', content: [{ tag: 'link_code_pairing_ref', content }] }],
});

test('pairing requires a nonempty binary reference and encodes the nonce as one zero byte', async () => {
  await submitPairRequest(async (node, timeout) => {
    assert.equal(timeout, 15000);
    assert.deepEqual(node.content[0].content[0].content, Buffer.from([0]));
    return response(Buffer.from('fixture'));
  }, request());
  for (const result of [undefined, {}, response(Buffer.alloc(0)), response('string')]) {
    await assert.rejects(submitPairRequest(async () => result, request()), /acknowledgement/);
  }
});

test('a refused request surfaces only the numeric status and never displays a code', async () => {
  let displayed = false;
  const api = {
    async createWaSocket() {
      return { async requestPairingCode() { throw Object.assign(Error('private details'), { data: 429 }); } };
    },
    async waitForWhatsAppLoginResult(opts) { opts.onQr(); return new Promise(() => {}); },
    async closeWhatsAppSocketAndWait() {},
    async waitForCredsSaveQueue() {},
  };
  await assert.rejects(link(api, 'fixture', '123456', () => { displayed = true; }, 100), err =>
    err.message.includes('429') && !err.message.includes('private details'));
  assert.equal(displayed, false);
});

test('only the phone login request is adapted, unsupported sources fail closed', () => {
  const socket = 'makeWASocket({browser: ["openclaw", "cli", VERSION], logger})';
  const client = `const requestPairingCode = async () => {
    await sendNode({ tag: 'iq', attrs: { xmlns: 'md' }, content: [{tag: 'link_code_companion_reg',
      attrs: { stage: 'companion_hello' }, content: [{tag:'link_code_pairing_nonce',content:'0'}]}] });
    return 'TESTCODE';
  }; await sendNode({ tag: 'other' });`;
  const [profile, adapted] = pairingModules(socket, client);
  assert.doesNotMatch(profile, /browser/);
  assert.match(adapted, /await query\(request, 15000\)/);
  assert.ok(adapted.endsWith("await sendNode({ tag: 'other' });"));
  assert.throws(() => pairingModules('unknown', client), /版本/);
  assert.throws(() => pairingModules(socket, 'unknown'), /版本/);
});
