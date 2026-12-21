import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import vm from 'node:vm';
import { DatabaseSync } from 'node:sqlite';
import { patchLifecycle } from '../integrations/openclaw/delivery-boundary/restart-core.mjs';

const core = readFileSync(new URL('../plugins/amadeus/node_modules/openclaw/dist/lifecycle-Cs7SsTjA.mjs', import.meta.url), 'utf8');
assert.match(patchLifecycle(core), /amadeusIntent: resolvePendingFinalCompletion/);
assert.throws(() => patchLifecycle(core + ' '));
const template = readFileSync(new URL('../integrations/openclaw/delivery-boundary/whatsapp-plan.js', import.meta.url), 'utf8');
const root = mkdtempSync(join(tmpdir(), 'wa-turn-'));
mkdirSync(join(root, 'state'));
const route = { sessionKey: 'session', accountId: 'account' };
const msg = id => ({ event: { id }, platform: { chatJid: 'group' } });
const boot = () => vm.runInNewContext(template + '\namadeusTurnJournal()', {
  process: { getBuiltinModule: process.getBuiltinModule, env: { OPENCLAW_STATE_DIR: root } }, console, setInterval,
});
try {
  const first = boot();
  const begin = (id) => first.begin(route, msg(id));
  for (const id of ['ready', 'unknown', 'sent', 'interrupted']) {
    const turn = begin(id);
    assert.equal(begin(id), null);
    if (id === 'interrupted') continue;
    turn.checkpoint({ route, envelope: { text: id } }, id);
    if (id === 'ready') continue;
    turn.sending();
    if (id === 'sent') turn.delivered();
  }
  const second = boot();
  const sent = [];
  const resume = async ({ envelope }, turn) => {
    turn.sending();
    sent.push(envelope.text);
    await Promise.resolve();
    turn.delivered();
  };
  await second.recover('other', resume);
  assert.deepEqual(sent, []);
  await Promise.all([second.recover('account', resume), second.recover('account', resume)]);
  await boot().recover('account', resume);
  assert.deepEqual(sent, ['ready']);
  for (const id of ['ready', 'unknown', 'sent']) assert.equal(second.begin(route, msg(id)), null);
  assert.ok(second.begin(route, msg('interrupted')));
  const db = new DatabaseSync(join(root, 'state', 'wa-restart.sqlite'));
  assert.equal(db.prepare('SELECT count(*) n FROM turns WHERE payload IS NOT NULL').get().n, 0);
  // A duplicate arriving during caption generation must not own a second plan.
  let resumeCaption;
  const caption = new Promise(resolve => { resumeCaption = resolve; });
  const dispatched = [];
  let releaseVideo;
  const video = new Promise(resolve => { releaseVideo = resolve; });
  const inbound = vm.runInNewContext(template + '\nprocessMessage', {
    __amadeusTurnJournal: second,
    __amadeusDeliveryBoundaryV2_20260930: {
      afterWhatsAppCaption(key, dispatch) {
        assert.equal(key, route.sessionKey);
        return caption.then(dispatch);
      },
    },
    requireWhatsAppInboundAdmission: () => ({ ingress: { admission: 'dispatch' } }),
    processNativeWhatsAppMessage({ msg, amadeusTurn }) {
      dispatched.push(msg.event.id);
      if (msg.event.id === 'video') {
        amadeusTurn.animation = video.then(() => {
          amadeusTurn.checkpoint({ route, envelope: { video: true } });
          amadeusTurn.sending();
          amadeusTurn.delivered();
        });
        return true;
      }
      amadeusTurn.sending();
      amadeusTurn.delivered();
      return true;
    },
  });
  const pending = inbound({ route, msg: msg('overlap') });
  assert.equal(await inbound({ route, msg: msg('overlap') }), false);
  assert.deepEqual(dispatched, []);
  resumeCaption();
  assert.equal(await pending, true);
  assert.deepEqual(dispatched, ['overlap']);
  assert.equal(db.prepare("SELECT state FROM turns WHERE id LIKE '%overlap%'").get().state, 'sent');
  assert.equal(await inbound({ route, msg: msg('video') }), true);
  assert.equal(await inbound({ route, msg: msg('video') }), false);
  assert.equal(await inbound({ route, msg: msg('text') }), true);
  const state = id => db.prepare('SELECT state FROM turns WHERE id LIKE ?').get('%' + id + '%').state;
  assert.equal(state('video'), 'running');
  assert.equal(state('text'), 'sent');
  releaseVideo();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(state('video'), 'sent');
  db.close();
  console.log('WHATSAPP_RESTART=passed');
} finally { rmSync(root, { recursive: true }); }
