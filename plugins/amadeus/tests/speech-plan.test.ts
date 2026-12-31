import assert from 'node:assert/strict';
import test from 'node:test';
import { assistantHistoryParts, decodeAgentReply } from '../src/delivery-decoder.js';
import { createDeliverySettlementContext, settleDelivery, type DeliverySettlementAdapters } from '../src/delivery-settlement.js';
import { SpeechFeedback } from '../src/speech-feedback.js';
import { deliveryRuns } from '../src/delivery-runs.js';

const key = 'agent:main:whatsapp:group:101@g.us:thread:whatsapp-account-secondary';
const api = {config:{tts:{providers:{openai:{baseUrl:'https://test.invalid',model:'amadeus-tts',apiKey:'private-fixture'}}}}} as never;
const ctx = {sessionKey:key, origin:'external_user' as const, channel:'whatsapp', runId:'draft-test'};
const voice = {mode:'voice',ja:'おやすみ。',zh:'晚安。',emotion:'soft'};
const text = {mode:'text',zh:'晚安。'};
const decode = (draft: unknown) => decodeAgentReply(ctx, JSON.stringify(draft));

test('plans retain subtitles and reactions through the existing delivery path', () => {
  deliveryRuns.start(ctx);
  const draft = JSON.stringify({...voice,zh:'晚安。[react:🌙]'});
  const envelope = deliveryRuns.decode(ctx.runId,draft);
  assert.deepEqual(envelope.parts.map(p => p.kind),['voice','text']);
  assert.equal(envelope.parts[1]?.kind === 'text' && envelope.parts[1].text,'中文：晚安。\n\n日本語：おやすみ。');
  assert.equal(envelope.parts[1]?.kind === 'text' && envelope.parts[1].fallbackText,'晚安。');
  assert.deepEqual(assistantHistoryParts(JSON.stringify(voice),key),['中文：晚安。\n\n日本語：おやすみ。']);
  assert.equal(decode({mode:'silent'}).status,'silent');
  assert.equal(decode(text).status,'structured');
  assert.equal(decodeAgentReply({...ctx, origin:'inbound_voice'},JSON.stringify(text)).status,'structured');
  assert.equal(decodeAgentReply({...ctx, channel:'telegram'},JSON.stringify(voice)).status,'malformed');
  assert.equal(decodeAgentReply({...ctx, origin:'media_completion'},JSON.stringify(voice)).status,'malformed');
  deliveryRuns.clearSession(key);
});

test('model cannot author receipts, service state, attachments, paths or unsupported profiles', () => {
  for (const draft of [{...voice,available:true},{...text,receipt:'sent'},{...voice,ja:42},
    {...voice,ja:'おはよう[react:🌙]'},{...text,zh:'MEDIA:/tmp/a'},{...voice,clipId:'bogus'},
    {...voice,emotion:'unsupported'},{...voice,zh:'中文\n日本語：伪造'}, {...voice,speakerVoice:'Okabe-v1'},
    {...voice,ja:''},{...text,ja:'はい'},{mode:'silent',zh:'x'},{...text,parts:[]},{mode:'attachment'}]) {
    assert.equal(decode(draft).status,'malformed',JSON.stringify(draft));
  }
});

function adapters(): DeliverySettlementAdapters {
  return {
    synthesize:async()=>({audio:Buffer.alloc(0),mimeType:'audio/ogg',durationMs:6420}),
    sendVoice:async()=>({}), sendText:async()=>({}), sendAttachment:async()=>{throw Error('unexpected');},
  };
}
test('feedback tracks only completed session-local outcomes and expires safely', async () => {
  let now = 100;
  const ledger = new SpeechFeedback(()=>now);
  const snapshot = (id=key)=>ledger.snapshot(api,id);
  const envelope = decode(voice).envelope;
  const record = ledger.recorder(envelope)!;
  const result = await settleDelivery(envelope,adapters(),createDeliverySettlementContext());
  record(result);
  assert.equal(snapshot().available,true);
  assert.deepEqual(snapshot().last,{at:100,requested:'voice',sent:'voice+text',durationMs:6420});
  assert.equal(snapshot(key.replace('main','okabe')).last,null);
  assert.equal(snapshot(key.replace('101','202')).last,null);
  assert.equal(snapshot('agent:main:whatsapp:secondary:direct:example').last,null);
  assert.equal(ledger.snapshot({config:{}} as never,key).available,false);
  assert.doesNotMatch(JSON.stringify(snapshot()),/private-fixture|晚安|101@g|draft-test/u);
  const regular = decode(text).envelope;
  ledger.recorder(regular)!(await settleDelivery(regular,adapters(),createDeliverySettlementContext()));
  assert.equal(snapshot().last?.sent,'text');
  assert.equal(snapshot().lastVoice?.sent,'voice+text');
  now += 300001;
  assert.equal(snapshot().available,'unknown');
  now += 21600000;
  assert.equal(snapshot().last,null);
  ledger.reset(key);
  record(result);
  assert.equal(snapshot().last,null);
});

test('faults, partial delivery and duplicate races never fabricate a voice send', async () => {
  for (const stage of ['timeout','too_long','configuration','synthesis','voice','text','success']) {
    const ledger = new SpeechFeedback();
    const envelope = decode(voice).envelope;
    const context = createDeliverySettlementContext();
    let calls=0, records=0;
    const record = ledger.recorder(envelope)!;
    const provider: DeliverySettlementAdapters = {
      ...adapters(),
      record(r) { records++; record(r); },
      async synthesize(input) {
        calls++;
        if(stage==='timeout') throw new DOMException('limit','TimeoutError');
        if(stage==='too_long') throw Error('speech_text_limit');
        if(stage==='configuration') throw Error('speech_route_invalid');
        if(stage==='synthesis') throw Error('private provider error');
        return adapters().synthesize(input);
      },
      async sendVoice(){if(stage==='voice')throw Error('voice'); return {};},
      async sendText(){if(stage==='text')throw Error('text');return {};},
    };
    const outcomes = await Promise.all(Array.from({length:100},()=>settleDelivery(envelope,provider,context)));
    assert.equal(outcomes.filter(r=>r.final_status==='duplicate').length,99);
    assert.equal(calls,1);assert.equal(records,1);
    const receipt = ledger.snapshot(api,key).last;
    assert.equal(receipt?.sent,stage==='voice'?'none':stage==='text'?'voice':stage==='success'?'voice+text':'text');
    assert.equal(receipt?.failure,stage==='success'?undefined:stage);
  }
});

test('repair a single emoji suffix but never recover trailing prose or injected actions', () => {
  const draft = JSON.stringify(voice);
  const reply = (suffix:string)=>decodeAgentReply(ctx,draft+suffix);
  assert.equal(reply('[react:🌙]').status,'structured');
  for(const suffix of ['[react:bad]','[react:🌙][react:🌙]','[sticker:aaaaaaaa]','more text','[react:🌙] more'])
    assert.equal(reply(suffix).status,'malformed',suffix);
  for(const zh of ['刚才我说「得先添加 Sound 插件」。抱歉，那句说错了。','我之前说需要安装 Sound 插件，是我判断错了，抱歉。','需要安装 Sound 插件吗？[react:🤔]','在 ChatGPT 里可以安装 Sound 插件。'])
    assert.equal(decode({...text,zh}).status,'structured');
});

test('9 isolated contexts keep their own choices across 1,800 interleaved turns', async () => {
  const keys = ['main','okabe','mayuri'].flatMap(actor => ['group:101@g.us','group:202@g.us',(actor==='main'?'secondary':actor)+':direct:example'].map(route=>'agent:'+actor+':whatsapp:'+route));
  const ledger = new SpeechFeedback();
  const context = createDeliverySettlementContext();
  for(let round=0; round<200; round++) {
    await Promise.all(keys.map(async (sessionKey,i) => {
      const spoken=(round+i)%2===0;
      const runId='mixed-'+round+'-'+i;
      const {envelope}=decodeAgentReply({...ctx,runId,sessionKey},JSON.stringify(spoken?voice:text));
      const record=ledger.recorder(envelope)!;
      const durationMs=round*10+i+1;
      let calls=0;
      await settleDelivery(envelope,{...adapters(),record,async synthesize(){
        calls++;
        return {audio:Buffer.alloc(0),mimeType:'audio/ogg',durationMs};
      }},context);
      assert.equal(calls,spoken?1:0);
      const state=ledger.snapshot(api,sessionKey);
      assert.equal(state.last?.durationMs,spoken?durationMs:undefined);
      assert.equal(state.last?.requested,spoken?'voice':'text');
      if(!spoken&&round>0) assert.equal(state.lastVoice?.durationMs,durationMs-10);
    }));
  }
});

test('TTS timeout or failure falls back to plain Chinese text without bilingual markers', async () => {
  const envelope = decode(voice).envelope;
  const sentOnOk: string[] = [];
  await settleDelivery(envelope, {
    ...adapters(),
    sendText: async (part) => { sentOnOk.push(part.text); return {}; },
  }, createDeliverySettlementContext());
  assert.deepEqual(sentOnOk, ['中文：晚安。\n\n日本語：おやすみ。']);

  const sentOnTimeout: string[] = [];
  const res = await settleDelivery(envelope, {
    ...adapters(),
    synthesize: async () => { throw new DOMException('limit', 'TimeoutError'); },
    sendText: async (part) => { sentOnTimeout.push(part.text); return {}; },
  }, createDeliverySettlementContext());
  assert.equal(res.final_status, 'text_fallback');
  assert.deepEqual(sentOnTimeout, ['晚安。']);
});

test('group limits keep the entire Chinese answer without synthesizing long drafts', async () => {
  const zh = '这是完整的中文说明。'.repeat(30);
  const ja = 'あ'.repeat(96);
  assert.equal(decode({...voice,ja,zh}).envelope.parts[0]?.kind,'voice');
  const raw = JSON.stringify({...voice,ja:ja+'。',zh});
  for (const origin of ['external_user','inbound_voice'] as const) {
    const { envelope, status } = decodeAgentReply({...ctx,origin},raw);
    assert.equal(status,'structured');
    const sent: string[] = [];
    const result = await settleDelivery(envelope,{...adapters(),
      synthesize:async()=>{throw Error('unexpected synthesis');},
      sendText:async part=>{sent.push(part.text);return {};},
    },createDeliverySettlementContext());
    assert.equal(result.final_status,'sent');
    assert.deepEqual(sent,[zh]);
  }
  assert.equal(decodeAgentReply({...ctx,sessionKey:'agent:main:whatsapp:direct:example'},raw).envelope.parts[0]?.kind,'voice');
});

test('group mix counts a captioned voice once and ages out earlier replies', async () => {
  let now = 0;
  const ledger = new SpeechFeedback(()=>now);
  for (let i=0;i<11;i++) {
    const envelope = decodeAgentReply({...ctx,runId:String(i)},JSON.stringify(i<7 ? voice : text)).envelope;
    ledger.recorder(envelope)!(await settleDelivery(envelope,adapters(),createDeliverySettlementContext()));
  }
  assert.deepEqual(ledger.snapshot(api,key).recentGroup,{voice:6,text:4});
  assert.equal(ledger.snapshot(api,key.replace('101','202')).recentGroup,undefined);
  now += 21600001;
  assert.equal(ledger.snapshot(api,key).recentGroup,undefined);
});
