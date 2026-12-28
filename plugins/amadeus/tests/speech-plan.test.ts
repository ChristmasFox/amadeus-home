import assert from 'node:assert/strict';
import test from 'node:test';
import { assistantHistoryParts, decodeAgentReply } from '../src/delivery-decoder.js';
import { createDeliverySettlementContext, settleDelivery, type DeliverySettlementAdapters } from '../src/delivery-settlement.js';
import { SpeechFeedback } from '../src/speech-feedback.js';
import { rejectSpeechDraft, SPEECH_FACT_FALLBACK } from '../src/speech-plan.js';
import { decideFinalize } from '../src/truncated-output.js';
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
  assert.equal(decodeAgentReply({...ctx, origin:'inbound_voice'},JSON.stringify(text)).status,'malformed');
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

test('false plugin diagnostics receive one revision, then a factual fallback without forcing voice', () => {
  for (const zh of ['需要添加 Sound 插件才能发送语音。','缺少 Sound 插件。','我这里没有可用的 Sound 插件。','请先启用Sound插件。','Please install the Sound plugin.']) {
    const raw = JSON.stringify({...text,zh});
    rejectSpeechDraft(ctx.runId, raw);
    const event = {...ctx,lastAssistantMessage:raw};
    const attempts = new Map<string,number>();
    assert.equal(decideFinalize(event,attempts).action,'revise');
    assert.equal(decideFinalize(event,attempts).action,'continue');
    assert.deepEqual(decode({...text,zh}).envelope.parts,[{kind:'text',text:SPEECH_FACT_FALLBACK}]);
    assert.equal(decode({...voice,zh}).status,'structured', 'a changed draft requires a separate review');
    rejectSpeechDraft(ctx.runId, JSON.stringify({...voice,zh}));
    assert.equal(decode({...voice,zh}).status,'malformed');
  }
  for (const zh of ['不需要安装 Sound 插件。','不用装 Sound 插件。','刚才说要安装 Sound 插件是我说错了。','只想打字。']) {
    assert.equal(decode({...text,zh}).status,'structured');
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

test('spoken and visible claims are checked, while ordinary technical advice stays intact', () => {
  rejectSpeechDraft(ctx.runId, JSON.stringify({...voice,ja:'サウンドプラグインが必要です。'}));
  assert.equal(decode({...voice,ja:'サウンドプラグインが必要です。'}).envelope.fallbackReason,'planner_invalid');
  assert.equal(decode({...voice,ja:'サウンドプラグインは要らないよ。'}).status,'structured');
  assert.equal(decode({...text,zh:'我之前说需要安装 Sound 插件，那是不准确的。'}).status,'structured');
  const raw=JSON.stringify({version:2,silent:false,parts:[{kind:'text',text:'请先添加 Sound 插件。'}]});
  rejectSpeechDraft(ctx.runId, raw);
  assert.equal(decodeAgentReply({...ctx,channel:'telegram'},raw).status,'structured');
  assert.equal(decodeAgentReply(ctx,raw).envelope.fallbackReason,'planner_invalid');
  assert.equal(decideFinalize({...ctx,sessionKey:'agent:main:telegram:direct:example',lastAssistantMessage:raw},new Map()).action,'continue');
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
