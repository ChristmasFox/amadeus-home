import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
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
  process: { getBuiltinModule: process.getBuiltinModule, env: { OPENCLAW_STATE_DIR: root } }, console, setInterval, setTimeout, clearTimeout, amadeusGroupBot: (_cfg,_chat,sender) => sender,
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
  const group = 'lab@g.us';
  const order = first.artOrders(group, 'user', 'original');
  order.record('sticker', 'working');
  const followup = first.artOrders(group, 'user', 'next');
  assert.equal(followup.recent()[0].status, 'working');
  assert.equal(second.artOrders(group, 'user', 'next').recent()[0].status, 'unknown');
  assert.equal(order.recent().length, 0);
  assert.equal(first.artOrders(group, 'other', 'next').recent().length, 0);
  assert.equal(first.artOrders('other@g.us', 'user', 'next').recent().length, 0);
  followup.record('image', 'working');
  order.record('sticker', 'clarify');
  order.record('sticker', 'sent');
  followup.record('image', 'sent');
  assert.equal(second.artOrders(group, 'user', 'third').recent().map(r => r.medium + ':' + r.status).join(), 'image:sent,sticker:clarify');
  const path = join(root, 'final.webp');
  const bytes = Buffer.from('final-sticker');
  writeFileSync(path, bytes);
  const sendPair = vm.runInNewContext(template + '\namadeusStickerDelivery', { __amadeusTurnJournal: second, console });
  const inputs = [];
  const receive = vm.runInNewContext(template + '\nprocessMessage', {
    __amadeusTurnJournal: second,
    requireWhatsAppInboundAdmission: () => ({ ingress: { admission: 'dispatch' } }),
    processNativeWhatsAppMessage({msg,amadeusTurn}) {
      inputs.push(msg.payload);
      amadeusTurn.sending();amadeusTurn.delivered();
      return true;
    },
  });
  const packet = (id, media, body = 'message') => ({
    route: {accountId:'secondary',sessionKey:'main'},
    msg: {event:{id}, platform:{chatJid:group,sender:'mayuri'},payload:{media,body}},
  });
  // The sender and both peers can race delivery or receive a replay after restart.
  for (const author of ['secondary','okabe','mayuri']) {
    const packId = ({ secondary: 'A', okabe: 'B', mayuri: 'C' })[author].repeat(32);
    assert.equal(first.registerHandoff(group, author, packId), packId);
    assert.throws(() => first.registerHandoff(group, author, packId));
    assert.throws(() => first.registerHandoff(group, author, 'invalid'), /invalid_art_handoff/);
    const pack = packet(packId);
    pack.msg.platform.sender = author;
    assert.equal(boot().isHandoff(pack.msg), true);
    assert.equal(await receive(pack), false);
    const intro = first.registerHandoff(group, author);
    for (const accountId of ['secondary','okabe','mayuri']) {
      const event = packet(intro);
      event.msg.platform.sender = author;
      event.route.accountId = accountId;
      assert.equal(await receive(event),false);
      assert.equal(await receive(event),false);
    }
    assert.equal(boot().isHandoff(packet(intro).msg),author === 'mayuri');
    const human = packet(intro);
    human.msg.platform.sender = 'human';
    assert.equal(second.isHandoff(human.msg),false);
    const elsewhere = packet(intro);
    elsewhere.msg.platform.chatJid = 'other@g.us';
    assert.equal(second.isHandoff(elsewhere.msg),false);
    const followup = packet('followup-'+author);
    followup.msg.platform.sender = 'human';
    followup.msg.quote = {id:intro};
    assert.equal(await receive(followup),true);
  }
  assert.equal(inputs.length,3);
  inputs.length = 0;
  const calls = [];
  let stickerPending, stickerId, captionId;
  const sentPair = await sendPair(group, bytes, '抱紧小锅！', async ({messageId}) => {
    stickerId = messageId;
    stickerPending = receive(packet(messageId,{kind:'sticker',path}));
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(inputs.length,0);
    calls.push('sticker');
    return {messageId};
  }, async (text, id) => {
    captionId = id;
    calls.push(text);
    assert.equal(await receive(packet(id,undefined,text)),false);
    return {messageId:id};
  });
  assert.equal(sentPair.messageId,stickerId);
  await stickerPending;
  assert.deepEqual(calls,['sticker','抱紧小锅！']);
  assert.equal(inputs.length,1);
  assert.equal(inputs[0].body,'抱紧小锅！');
  assert.equal(inputs[0].mediaList[0].path,path);
  assert.equal(inputs[0].media.kind,'image');
  assert.equal(await receive(packet(stickerId,{kind:'sticker',path})),false);
  assert.equal(await boot().stickerInput(packet(captionId).msg),undefined);
  assert.equal(inputs.length,1);
  const missing = second.registerSticker(group,bytes);
  missing.finish('text');
  assert.equal(await receive(packet(missing.sticker,undefined)),false);
  assert.equal(await receive(packet(missing.line)),false);
  assert.equal(inputs.length,1);
  assert.ok(await receive(packet('unrelated')));
  assert.equal(inputs.length,2);
  await assert.rejects(sendPair(group, bytes,'text',async()=>{throw Error('offline')},assert.fail),/offline/);
  assert.equal((await sendPair(group,bytes,'text',async()=>({messageId:'unexpected'}),assert.fail)).messageId,'unexpected');
  db.close();
  console.log('WHATSAPP_RESTART=passed');
} finally { rmSync(root, { recursive: true }); }
