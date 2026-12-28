import test from 'node:test';
import assert from 'node:assert/strict';
import { decodeAgentReply, INVALID_STRUCTURED_OUTPUT_MESSAGE } from '../src/delivery-decoder.js';
import { createAttachmentPart, createDeliveryEnvelope, createSilentDelivery, validateDeliveryEnvelope, type DeliveryPart } from '../src/delivery-envelope.js';
import { createDeliverySettlementContext, settleDelivery, type DeliverySettlementAdapters } from '../src/delivery-settlement.js';
import { stripReactFromEnvelope } from '../src/whatsapp-react.js';
import { createWhatsAppAttachmentSender } from '../src/whatsapp-delivery.js';
import { createTelegramAttachmentSender } from '../src/telegram-delivery.js';
import { DeliveryRuns } from '../src/delivery-runs.js';

const context = { runId: 'run-1', deliveryId: 'delivery-1', sessionKey: 'session-1', channel: 'whatsapp', origin: 'external_user' as const };
const wire = (parts: DeliveryPart[], silent = false) => JSON.stringify({ version: 2, silent, parts });
const text: DeliveryPart = { kind: 'text', text: '中文：结论。\n\n日本語：結論です。' };
const voice: DeliveryPart = { kind: 'voice', speechText: '結論です。', emotion: 'soft' };
const attachment = (mimeType: string, disposition: 'inline' | 'document') => createAttachmentPart({ assetId: `img_${'a'.repeat(32)}`, mimeType, fileName: 'image.png', disposition, byteSize: 4, sha256: 'a'.repeat(64) });
const asset = { bytes: Buffer.from('image'), mimeType: 'image/png', fileName: 'image.png', byteSize: 5, sha256: 'a'.repeat(64) };
function adapters(calls: string[]): DeliverySettlementAdapters {
  return { sendText: async (part) => { calls.push(`text:${part.text}`); return {}; }, synthesize: async (input) => { calls.push(`tts:${input.text}`); return { audio: Buffer.from('audio'), mimeType: 'audio/mpeg' }; }, sendVoice: async () => { calls.push('voice'); return {}; }, sendAttachment: async (part) => { calls.push(part.disposition); return { providerPrimitive: part.disposition === 'document' ? 'document' : 'image' }; } };
}

test('strict v2 decoder: text protocol serialization cannot reach text', async () => {
  const envelope = decodeAgentReply(context, wire([text])).envelope; const calls: string[] = [];
  const result = await settleDelivery(envelope, adapters(calls), createDeliverySettlementContext());
  assert.deepEqual(calls, [`text:${text.text}`]); assert.equal(result.final_status, 'sent');
});
test('voice + visible text preserves explicit order without JSON', async () => {
  const calls: string[] = []; const envelope = decodeAgentReply(context, wire([voice, text])).envelope;
  await settleDelivery(envelope, adapters(calls), createDeliverySettlementContext());
  assert.deepEqual(calls, ['tts:結論です。', 'voice', `text:${text.text}`]);
});
test('speech timings stay in telemetry and each sent timestamp follows its adapter receipt', async () => {
  const calls: string[] = [];
  const envelope = decodeAgentReply(context, wire([voice, text])).envelope;
  const trace = '9602da6e-0d54-4880-a3c6-9bf00212a855';
  const ledger = createDeliverySettlementContext();
  let voiceDone = 0, textDone = 0;
  const timed: DeliverySettlementAdapters = {
    ...adapters(calls),
    synthesize: async () => ({ audio: Buffer.from('audio'), mimeType: 'audio/ogg', durationMs: 12345, ttsTrace: trace }),
    sendVoice: async (_, media) => {
      assert.ok(!('ttsTrace' in media));
      calls.push('voice');
      voiceDone = Date.now();
      return {};
    },
    sendText: async () => { calls.push('text'); textDone = Date.now(); return {}; },
  };
  const result = await settleDelivery(envelope, timed, ledger);
  const timing = result.speech_timing!;
  assert.equal(result.duration_ms, 12345);
  assert.equal(timing.tts_trace, trace);
  assert.ok(timing.prepare_ms! >= 0 && timing.voice_send_ms! >= 0 && timing.text_send_ms! >= 0);
  assert.ok(timing.voice_sent_at_ms! >= voiceDone && timing.voice_sent_at_ms! <= textDone);
  assert.ok(timing.text_sent_at_ms! >= textDone);
  assert.equal((await settleDelivery(envelope, timed, ledger)).speech_timing, undefined);
  assert.deepEqual(calls, ['voice', 'text']);
});
test('decoder accepts reordered keys and whitespace, freezes parts', () => {
  const result = decodeAgentReply(context, ` { "parts": [ {"text":"ok", "kind":"text"} ], "silent": false, "version": 2 } `);
  assert.equal(result.status, 'structured'); assert.ok(Object.isFrozen(result.envelope.parts)); assert.ok(Object.isFrozen(result.envelope.parts[0]));
});
test('decoder repairs literal JSON control characters inside text strings', () => {
  const valid = wire([{ kind: 'text', text: 'line one\nline two\twith a tab' }]);
  const malformed = valid.replace(/\\n/gu, '\n').replace(/\\t/gu, '\t');
  const decoded = decodeAgentReply(context, malformed);
  assert.equal(decoded.status, 'structured');
  assert.equal(decoded.envelope.parts[0]?.kind, 'text');
  assert.equal((decoded.envelope.parts[0] as { text: string }).text, 'line one\nline two\twith a tab');
});
test('decoder ignores legacy MEDIA path prefix and keeps the typed envelope', () => {
  const raw = `MEDIA:/var/lib/amadeus/image-assets/derived/2026/10/img_${'a'.repeat(32)}.png\n${wire([text])}`;
  const decoded = decodeAgentReply(context, raw);
  assert.equal(decoded.status, 'structured');
  assert.deepEqual(decoded.envelope.parts, [text]);
  assert.equal(JSON.stringify(decoded.envelope).includes('/var/lib/amadeus'), false);
});
test('plain external assistant text recovers as one typed text part', async () => {
  const raw = 'VPS 当前状态正常，关键服务都在运行。\n\n没有发现异常。';
  const decoded = decodeAgentReply(context, raw);
  assert.equal(decoded.status, 'structured');
  assert.deepEqual(decoded.envelope.parts, [{ kind: 'text', text: raw }]);
  const calls: string[] = [];
  await settleDelivery(decoded.envelope, adapters(calls), createDeliverySettlementContext());
  assert.deepEqual(calls, [`text:${raw}`]);
});
test('a bare NO_REPLY from a user turn is never delivered as chat text and never ends silent', () => {
  for (const raw of ['NO_REPLY', ' no_reply \n']) {
    const decoded = decodeAgentReply(context, raw);
    assert.equal(decoded.status, 'malformed');
    assert.equal(decoded.envelope.silent, false);
    assert.equal(decoded.envelope.parts.some((part) => part.kind === 'text' && /no_reply/iu.test(part.text)), false);
  }
});
test('control-prefixed silent sentinels are suppressed before channel delivery', async () => {
  const rawText = '[[amadeus:reply-modality=default]]\nNO_REPLY';
  for (const raw of [rawText, wire([{ kind: 'text', text: rawText }])]) {
    const decoded = decodeAgentReply(context, raw);
    assert.equal(decoded.status, 'silent');
    assert.equal(decoded.envelope.silent, true);
    const calls: string[] = [];
    await settleDelivery(decoded.envelope, adapters(calls), createDeliverySettlementContext());
    assert.deepEqual(calls, []);
  }
});
test('decoder restores a text part whose "text" key was dropped', () => {
  for (const raw of ['{"version":2,"silent":false,"parts":[{"kind":"text":"hi\\n[react:👍]"}]}', '{"version":2,"silent":false,"parts":[{"kind":"text":"a\nb"}]}']) {
    const decoded = decodeAgentReply(context, raw);
    assert.equal(decoded.status, 'structured');
    assert.equal(decoded.envelope.parts[0]?.kind, 'text');
  }
  assert.equal(decodeAgentReply(context, '{"version":2,"silent":false,"parts":[{"kind":"voice":"x"}]}').status, 'malformed');
});
test('voice speechText keeps Fish inline delivery tags and the react tag still comes out', async () => {
  const spoken = '[sigh] もう、仕方ないわね。[short pause] 手伝ってあげるわ。';
  const subtitles: DeliveryPart = { kind: 'text', text: '中文：真拿你没办法，我来帮忙。\n\n日本語：もう、仕方ないわね。手伝ってあげるわ。' };
  const decoded = decodeAgentReply(context, wire([{ kind: 'voice', speechText: `${spoken}[react:👍]`, emotion: 'irritated' }, subtitles]));
  assert.equal(decoded.status, 'structured');
  const calls: Array<{ text: string; emotion: string }> = [];
  const sent = stripReactFromEnvelope(decoded.envelope);
  assert.equal(sent.emoji, '👍');
  await settleDelivery(sent.envelope, { ...adapters([]), synthesize: async (request) => { calls.push({ text: request.text, emotion: request.emotion }); return { audio: Buffer.from('mp3'), mimeType: 'audio/mpeg' }; } }, createDeliverySettlementContext());
  assert.deepEqual(calls, [{ text: spoken, emotion: 'irritated' }]);
});
test('decoder does not repair control characters outside JSON strings', () => {
  const malformed = `{"version":2,\u0001"silent":false,"parts":[{"kind":"text","text":"ok"}]}`;
  const decoded = decodeAgentReply(context, malformed);
  assert.equal(decoded.status, 'malformed');
  assert.equal(decoded.envelope.silent, false);
  assert.equal(decoded.envelope.fallbackReason, 'invalid_structured_output');
  assert.deepEqual(decoded.envelope.parts, [{ kind: 'text', text: INVALID_STRUCTURED_OUTPUT_MESSAGE }]);
});
for (const [name, raw] of Object.entries({
  truncated: '{"version":2,"parts":', fenced: '```json\n'+wire([text])+'\n```', embedded: 'prefix\n'+wire([text]),
  extra: '{"version":2,"silent":false,"parts":[{"kind":"text","text":"ok"}],"extra":true}',
  missing: '{"version":2,"parts":[{"kind":"text","text":"ok"}]}', old: '{"visibleText":"private","modality":"voice","speechText":"秘密です。"}',
  wrongVersion: '{"version":1,"silent":false,"parts":[{"kind":"text","text":"ok"}]}',
  invalidEmotion: wire([{ ...voice, emotion: 'invented' } as never, text]),
  invalidSpeech: wire([{ ...voice, speechText: '中文' } as never, text]),
  extraPartKey: '{"version":2,"silent":false,"parts":[{"kind":"text","text":"ok","modality":"voice"}]}',
  modelAttachment: wire([attachment('image/png','document')]),
  protocolShapedPlain: 'version: 2\nparts: [text]', silenceContent: wire([text],true),
})) test(`malformed ${name} uses a bounded visible fallback`, async () => {
  const decoded = decodeAgentReply(context, raw); assert.equal(decoded.status, 'malformed');
  assert.equal(decoded.envelope.silent, false);
  assert.equal(decoded.envelope.fallbackReason, 'invalid_structured_output');
  assert.deepEqual(decoded.envelope.parts, [{ kind: 'text', text: INVALID_STRUCTURED_OUTPUT_MESSAGE }]);
  assert.equal(JSON.stringify(decoded.envelope).includes(raw), false);
  const calls: string[] = []; await settleDelivery(decoded.envelope, adapters(calls), createDeliverySettlementContext()); assert.deepEqual(calls, [`text:${INVALID_STRUCTURED_OUTPUT_MESSAGE}`]);
});
test('incomplete v2 envelopes never become structured success', () => {
  const head = '{"version":2,"silent":false,"parts":[{"kind":"text","text":"unfinished"}';
  const cases: Array<[string, string]> = [
    ['two-character JSON opener', '{"'],
    ['unterminated text string', '{"version":2,"silent":false,"parts":[{"kind":"text","text":"unfinished'],
    ['missing trailing array and object closers', head],
    ['missing object closer', head + ']'],
    ['mismatched closer', '{"version":2,"silent":false,"parts":[{"kind":"text","text":"ok"]}'],
    ['missing field', '{"version":2,"parts":[{"kind":"text","text":"好"}'],
    ['extra unknown field', '{"version":2,"silent":false,"extra":1,"parts":[{"kind":"text","text":"好"}'],
    ['part without text', '{"version":2,"silent":false,"parts":[{"kind":"text"}'],
    ['not v2', '{"version":1,"silent":false,"parts":[{"kind":"text","text":"好"}'],
    ['three closers missing', '{"version":2,"silent":false,"parts":[{"kind":"text","parts":[{"kind":"text","text":"好"'],
    ['cut mid object key', '{"version":2,"silent":false,"parts":[{"kind":"text","text":"好"},{"kind":'],
    ['cut after a comma', '{"version":2,"silent":false,"parts":[{"kind":"text","text":"ok"},'],
    ['wrong part kind', '{"version":2,"silent":false,"parts":[{"kind":"image","text":"好"}'],
  ];
  for (const [label, raw] of cases) {
    const decoded = decodeAgentReply(context, raw);
    assert.equal(decoded.status, 'malformed', label);
    assert.deepEqual(decoded.envelope.parts, [{ kind: 'text', text: INVALID_STRUCTURED_OUTPUT_MESSAGE }], label);
  }
  // A complete object still follows the normal validator, including text with structural characters.
  const tricky = '{"version":2,"silent":false,"parts":[{"kind":"text","text":"看 \\"{a:[1]}\\" 和 ]} 符号"}]}';
  assert.deepEqual(decodeAgentReply(context, tricky).envelope.parts, [{ kind: 'text', text: '看 "{a:[1]}" 和 ]} 符号' }]);
  assert.equal(decodeAgentReply(context, '{"version":2,"silent":false,"parts":[{"kind":"voice","text":"好"}').status, 'malformed');
});
test('only redundant closing punctuation after a complete envelope is repaired', () => {
  const raw = '{"version":2,"silent":false,"parts":[{"kind":"text","text":"完整回复"}]}';
  assert.deepEqual(decodeAgentReply(context, raw + ']}').envelope.parts, [{ kind: 'text', text: '完整回复' }]);
  for (const suffix of ['\n重要补充', ',{"kind":"text","text":"重要补充"}]}', '{"version":2}']) {
    assert.equal(decodeAgentReply(context, raw + suffix).status, 'malformed', suffix);
  }
  assert.equal(decodeAgentReply(context, '{"').status, 'malformed');
});
test('user-requested JSON, including protocol-looking keys, is normal text inside a part', async () => {
  const requested = '{"visibleText":"user example","modality":"text"}'; const calls: string[] = [];
  const envelope = decodeAgentReply(context, wire([{ kind:'text',text:requested }])).envelope;
  await settleDelivery(envelope, adapters(calls), createDeliverySettlementContext()); assert.deepEqual(calls, [`text:${requested}`]);
});
test('internal origins always silence, inbound voice policy uses the visible fallback', () => {
  for (const origin of ['heartbeat','cron','internal_handoff','system'] as const) assert.equal(decodeAgentReply({ ...context, origin }, wire([voice,text])).envelope.silent,true);
  const decoded = decodeAgentReply({ ...context, origin:'inbound_voice' }, wire([text]));
  assert.equal(decoded.status,'malformed');
  assert.deepEqual(decoded.envelope.parts, [{ kind: 'text', text: INVALID_STRUCTURED_OUTPUT_MESSAGE }]);
});
test('TTS failure uses only typed plain-Chinese text fallback, no implicit speech or raw JSON', async () => {
  const calls: string[] = []; const result = await settleDelivery(decodeAgentReply(context,wire([voice,text])).envelope, { ...adapters(calls), synthesize: async () => { throw new Error('private provider detail'); } }, createDeliverySettlementContext());
  assert.deepEqual(calls,['text:结论。']); assert.equal(result.final_status,'text_fallback'); assert.equal(result.fallback_reason,'tts_failed');
  assert.equal(result.speech_timing?.voice_sent_at_ms, undefined);
  assert.ok(result.speech_timing?.text_sent_at_ms);
});
test('text/voice/attachment send failures cannot trigger duplicate text or compression fallback', async () => {
  for (const stage of ['text','voice','attachment'] as const) {
    const calls: string[] = []; const env = createDeliveryEnvelope({ ...context,silent:false,source:'tool_result',parts:[voice,text,attachment('image/png','document')] });
    const a = adapters(calls); const result = await settleDelivery(env,{ ...a,
      ...(stage==='text'?{sendText:async()=>{calls.push('text-failed');throw new Error('fail');}}:{}),
      ...(stage==='voice'?{sendVoice:async()=>{calls.push('voice-failed');throw new Error('fail');}}:{}),
      ...(stage==='attachment'?{sendAttachment:async()=>{calls.push('document-failed');throw new Error('fail');}}:{}),
    },createDeliverySettlementContext()); assert.equal(result.final_status,'failed'); assert.equal(result.failure_stage,stage); assert.equal(calls.filter(x=>x.startsWith('text:')).length,stage==='attachment'?1:0);
    assert.equal(!!result.speech_timing?.voice_sent_at_ms, stage !== 'voice');
    assert.equal(!!result.speech_timing?.text_sent_at_ms, stage === 'attachment');
  }
});
for (const [mimeType, disposition] of [['image/png','document'],['image/jpeg','document'],['image/png','inline']] as const) test(`${mimeType} ${disposition} survives tool -> envelope -> WhatsApp`, async () => {
  const calls: string[]=[]; const part=attachment(mimeType,disposition); const env=createDeliveryEnvelope({ ...context,silent:false,parts:[part],source:'tool_result' });
  const send=createWhatsAppAttachmentSender(async()=>({ ...asset,mimeType }),{sendImage:async()=>{calls.push('image');return{};},sendDocument:async()=>{calls.push('document');return{};}});
  await settleDelivery(env,{...adapters(calls),sendAttachment:send},createDeliverySettlementContext()); assert.deepEqual(calls,[disposition==='document'?'document':'image']);
});
test('document rejection is not downgraded to inline', async () => {
  let imageCalls=0; const send=createWhatsAppAttachmentSender(async()=>asset,{sendImage:async()=>{imageCalls++;return{};},sendDocument:async()=>{throw new Error('rejected');}});
  await assert.rejects(send(attachment('image/png','document'))); assert.equal(imageCalls,0);
});
test('attachment caption preserves Kurisu-selected length while filtering protocol', () => {
  const captioned = createAttachmentPart({ ...attachment('image/png', 'inline'), caption: '  画像\r\nできたわ。  ' });
  assert.equal(captioned.caption, '画像 できたわ。');
  assert.equal(validateDeliveryEnvelope(createDeliveryEnvelope({ ...context, silent:false, source:'tool_result', parts:[captioned] })), true);
  const longCaption = '库瑞斯认真看完这张图后决定把细节说清楚。'.repeat(80);
  const longCaptionPart = createAttachmentPart({ ...attachment('image/png', 'inline'), caption: longCaption });
  assert.equal(longCaptionPart.caption, longCaption);
  assert.throws(() => createAttachmentPart({ ...attachment('image/png', 'inline'), caption: '{"caption":"raw model JSON"}' }), /caption_protocol_rejected/u);
  assert.throws(() => createAttachmentPart({ ...attachment('image/png', 'inline'), caption: '"raw protocol string"' }), /caption_protocol_rejected/u);
  assert.equal(validateDeliveryEnvelope({ ...createDeliveryEnvelope({ ...context, silent:false, source:'tool_result', parts:[captioned] }), parts:[{ ...captioned, filePath:'/tmp/private' }] }), false);
  assert.throws(() => createAttachmentPart({ ...attachment('image/png', 'document'), caption:'must stay a document' }), /invalid_delivery_attachment/u);
});
for (const mimeType of ['image/png', 'image/jpeg']) test(`${mimeType} + caption is one WhatsApp image provider send`, async () => {
  const texts: string[] = []; const provider: Array<{ image:Buffer; mimetype:string; caption?:string }> = [];
  const captionPart = createAttachmentPart({ ...attachment(mimeType, 'inline'), caption:'Kurisu sees the actual generated scene.' });
  const envelope = createDeliveryEnvelope({ ...context, silent:false, source:'tool_result', parts:[captionPart] });
  const send = createWhatsAppAttachmentSender(async () => ({ ...asset, mimeType }), {
    sendImage: async (resolved, caption) => { provider.push({ image:resolved.bytes, mimetype:resolved.mimeType, ...(caption ? { caption } : {}) }); return {}; },
    sendDocument: async () => { throw new Error('document primitive must not be used'); },
  });
  await settleDelivery(envelope, { ...adapters(texts), sendAttachment:send }, createDeliverySettlementContext());
  assert.equal(provider.length, 1);
  assert.deepEqual(provider[0], { image:asset.bytes, mimetype:mimeType, caption:captionPart.caption });
  assert.deepEqual(texts, [], 'successful caption has zero independent text sends');
});
test('Telegram photo/document primitives obey the same disposition without voice regression', async () => {
  const calls:string[]=[]; const send=createTelegramAttachmentSender(async()=>asset,{sendPhoto:async(_asset,caption)=>{calls.push(`photo:${caption ?? ''}`);return{};},sendDocument:async()=>{calls.push('document');return{};}});
  await send(attachment('image/png','document'));await send(createAttachmentPart({...attachment('image/png','inline'),caption:'同じ写真の説明'}));assert.deepEqual(calls,['document','photo:同じ写真の説明']);
});
test('complete-envelope concurrent and repeated idempotency', async () => {
  const calls:string[]=[];const env=createDeliveryEnvelope({...context,silent:false,source:'tool_result',parts:[text,attachment('image/png','document')]});const state=createDeliverySettlementContext();
  const results=await Promise.all([settleDelivery(env,adapters(calls),state),settleDelivery(env,adapters(calls),state)]);await settleDelivery(env,adapters(calls),state);
  assert.deepEqual(calls,[`text:${text.text}`,'document']);assert.equal(results[1]?.final_status,'duplicate');
});
test('run preparation decodes once, waits for registration and deduplicates exact assets', async()=>{
  const runs=new DeliveryRuns();runs.start(context);let resolveJob!:(parts:readonly ReturnType<typeof attachment>[])=>void; const job=new Promise<readonly ReturnType<typeof attachment>[]>(resolve=>{resolveJob=resolve;});runs.addAssets(context.runId,job);
  runs.decode(context.runId,wire([text]));const pending=runs.prepare(context.runId,'raw serialization must not be reconsidered');resolveJob([attachment('image/png','document'),attachment('image/png','document')]);const envelope=await pending;
  assert.deepEqual(envelope.parts,[text,attachment('image/png','document')]);
});
test('overlapping captions preserve queued voice, ordering and failure recovery', async () => {
  const runs = new DeliveryRuns();
  const calls: string[] = [];
  for (const id of ['a', 'b']) {
    const sourceSessionKey = 'image_generate:' + id;
    runs.registerMediaCompletion({ taskId: id, sourceSessionKey, parts: Promise.resolve([]), expiresAt: Date.now() + 60_000 });
    runs.start({ ...context, runId: id, origin: 'media_completion' }, { bindSession: false });
    assert.ok(runs.claimMediaCompletion(id, sourceSessionKey));
  }
  const failed = runs.afterWhatsAppCaption(context.sessionKey, async () => {
    calls.push('first');
    throw new Error('transport failed');
  });
  const rejected = assert.rejects(failed, /transport failed/u);
  const next = runs.afterWhatsAppCaption(context.sessionKey, async () => {
    const { envelope } = decodeAgentReply(context, wire([voice, text]));
    return settleDelivery(envelope, adapters(calls), createDeliverySettlementContext());
  });
  runs.releaseMediaCompletion('b');
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(calls, []);
  runs.markAgentFailure('a');
  await rejected;
  assert.equal((await next).final_status, 'sent');
  assert.deepEqual(calls, ['first', 'tts:結論です。', 'voice', `text:${text.text}`]);
});

test('image completion fallback reclaims unprepared assets without hijacking the session route', async () => {
  const runs = new DeliveryRuns();
  const completion = attachment('image/png', 'inline');
  runs.registerMediaCompletion({ taskId: 'task-1', sourceSessionKey: 'image_generate:task-1', parts: Promise.resolve([completion]), expiresAt: Date.now() + 60_000 });
  runs.start({ runId: 'native-completion', sessionKey: 'session-1', channel: 'whatsapp', origin: 'media_completion' });
  assert.equal(runs.claimMediaCompletion('native-completion', 'image_generate:task-1'), true);
  runs.start({ runId: 'typed-fallback', sessionKey: 'session-1', channel: 'whatsapp', origin: 'media_completion', deliveryId: 'image-completion:task-1' }, { bindSession: false });
  assert.equal(runs.claimMediaCompletion('typed-fallback', 'image_generate:task-1'), true);
  assert.equal(runs.runIdFor('session-1'), 'native-completion');
  const envelope = await runs.prepareToolOnly('typed-fallback');
  assert.deepEqual(envelope.parts, [completion]);
});
test('silent envelope cannot contain parts or accept v1 contract',()=>{
  const env=createSilentDelivery(context);assert.equal(validateDeliveryEnvelope({...env,version:1}),false);assert.throws(()=>createDeliveryEnvelope({...env,version:1} as never),/invalid_delivery_version/u);assert.equal(validateDeliveryEnvelope({...env,parts:[text]}),false);assert.equal(validateDeliveryEnvelope({...env,silent:false}),false);
});


test('recorded voice clip is accepted only for its exact spoken phrase', () => {
  const voice = { kind: 'voice', speechText: 'トゥットゥルー。', emotion: 'default', clipId: 'tuturu-v1' } as const;
  const text = { kind: 'text', text: '中文：嘟嘟噜。\n\n日本語：トゥットゥルー。' } as const;
  assert.equal(decodeAgentReply(context, wire([voice, text])).status, 'structured');
  assert.equal(decodeAgentReply(context, wire([{ ...voice, speechText: 'こんにちは。' }, text])).status, 'malformed');
  assert.equal(decodeAgentReply(context, JSON.stringify({ version: 2, silent: false, parts: [{ ...voice, clipId: '../secret' }, text] })).status, 'malformed');
});

test('selected recorded voice clip reaches the voice synthesis adapter', async () => {
  const decoded = decodeAgentReply(context, wire([
    { kind: 'voice', speechText: 'トゥットゥルー。', emotion: 'default', clipId: 'tuturu-v1' },
    { kind: 'text', text: '中文：嘟嘟噜。\n\n日本語：トゥットゥルー。' },
  ]));
  assert.equal(decoded.status, 'structured');
  let chosen: string | undefined;
  const result = await settleDelivery(decoded.envelope, {
    synthesize: async (input) => { chosen = input.clipId; return { audio: Buffer.from('OggS'), mimeType: 'audio/ogg' }; },
    sendVoice: async () => ({}), sendText: async () => ({}),
    sendAttachment: async () => ({ providerPrimitive: 'document' as const }),
  }, createDeliverySettlementContext());
  assert.equal(result.final_status, 'sent');
  assert.equal(chosen, 'tuturu-v1');
});


test('expressive emotion aliases preserve the bilingual reply and become Fish directions', () => {
  for (const [emotion, cue] of [['delighted', 'delight'], ['happy', 'delight'], ['excited', 'excited']] as const) {
    const input = JSON.stringify({ version: 2, silent: false, parts: [
      { kind: 'voice', speechText: 'じゅわっとジューシー、からあげナンバーワン！', emotion },
      { kind: 'text', text: '中文：多汁炸鸡，No.1！\n\n日本語：じゅわっとジューシー、からあげナンバーワン！' },
    ] });
    const result = decodeAgentReply(context, input);
    assert.equal(result.status, 'structured');
    assert.deepEqual(result.envelope.parts[0], { kind: 'voice', speechText: `[${cue}] じゅわっとジューシー、からあげナンバーワン！`, emotion: 'default' });
    assert.equal(result.envelope.parts[1]?.kind, 'text');
  }
});


test('prose before a complete voice envelope is preserved without exposing protocol', () => {
  const prefix = '可以，我来用语音说一段。';
  const bilingual = '中文：我们赢了！\n\n日本語：私たち、勝ったんだよ！';
  const raw = prefix + '\n\n' + wire([{ kind: 'voice', speechText: '[holding back tears] 私たち、勝ったんだよ！', emotion: 'sad' }, { kind: 'text', text: bilingual }]);
  const decoded = decodeAgentReply(context, raw);
  assert.equal(decoded.status, 'structured');
  assert.deepEqual(decoded.envelope.parts[1], { kind: 'text', text: `${prefix}\n\n${bilingual}`, fallbackText: '我们赢了！' });
  for (const badPrefix of ['version: 2', '[[secret]]', '```json']) {
    assert.equal(decodeAgentReply(context, badPrefix + '\n' + wire([voice, text])).status, 'malformed');
  }
  assert.equal(decodeAgentReply(context, prefix + '\n' + wire([text])).status, 'malformed');
  assert.equal(decodeAgentReply(context, prefix + '\n' + wire([voice, text]) + '\nextra').status, 'malformed');
});

test('mismatched subtitles are deterministically replaced from speechText while keeping voice', async () => {
  const raw = wire([
    { kind: 'voice', speechText: '[slightly embarrassed] こんにちは。', emotion: 'embarrassed' },
    { kind: 'text', text: '中文：你好。\n\n日本語：さようなら。[react:😊]' },
  ]);
  const decoded = decodeAgentReply(context, raw);
  assert.equal(decoded.status, 'structured');
  assert.deepEqual(decoded.envelope.parts, [
    { kind: 'voice', speechText: '[slightly embarrassed] こんにちは。', emotion: 'embarrassed' },
    { kind: 'text', text: '中文：你好。\n\n日本語：こんにちは。[react:😊]', fallbackText: '你好。' },
  ]);
});

test('missing 中文 label triggers a clean Chinese-only text fallback', () => {
  const raw = wire([{ kind: 'voice', speechText: 'こんにちは。', emotion: 'default' }, { kind: 'text', text: '你好。' }]);
  const decoded = decodeAgentReply(context, raw);
  assert.equal(decoded.status, 'malformed');
  assert.deepEqual(decoded.envelope.parts, [{ kind: 'text', text: '你好。' }]);
});

test('voice subtitles ignore acting tags, optional spaces, and the reaction', () => {
  const raw = wire([{ kind: 'voice', speechText: '[sigh] もう、[short pause] 仕方ないわね。', emotion: 'soft' },
    { kind: 'text', text: '说明。\n\n中文：真拿你没办法。\n\n日本語：もう、仕方ないわね。[react:😊]' }]);
  assert.equal(decodeAgentReply(context, raw).status, 'structured');
});

test('a revised valid answer replaces a previously cached malformed reply', () => {
  const runs = new DeliveryRuns();
  runs.start({ ...context, runId: 'format-retry-run' });
  const bad = wire([{ kind: 'voice', speechText: 'こんにちは。', emotion: 'default' }, { kind: 'text', text: '你好。' }]);
  assert.equal(runs.decode('format-retry-run', bad).fallbackReason, 'invalid_structured_output');
  const good = wire([{ kind: 'voice', speechText: 'こんにちは。', emotion: 'default' }, { kind: 'text', text: '中文：你好。\n\n日本語：こんにちは。' }]);
  assert.equal(runs.decode('format-retry-run', good).parts[0]?.kind, 'voice');
});


test('persistent prose after an envelope has a content-preserving text-only fallback', () => {
  const raw = wire([{ kind: 'text', text: '完整正文。' }]) + '\n重要补充。';
  const decoded = decodeAgentReply(context, raw);
  assert.equal(decoded.status, 'malformed');
  assert.equal(decoded.envelope.fallbackReason, 'invalid_structured_output');
  assert.deepEqual(decoded.envelope.parts, [{ kind: 'text', text: '回复格式未完全对齐，本次先以文字呈现：\n\n完整正文。\n\n重要补充。' }]);
});

test('mostly-Chinese speechText has its Japanese subtitle normalized from speechText', () => {
  const raw = wire([{ ...voice, speechText: '「马上睡」这三个字在你们这帮熬夜狂嘴里太不靠谱了！さっさと寝なさい！' } as never, text]);
  const decoded = decodeAgentReply(context, raw);
  assert.equal(decoded.status, 'structured');
  assert.equal(decoded.envelope.parts[0]?.kind, 'voice');
});

test('embedded media directives and internal paths never become a reply or attachment', () => {
  for (const value of ['已经发了\nMEDIA:/tmp/stale.png', '/home/node/.openclaw/media/tool-image-generation/old.png']) {
    for (const raw of [value, wire([{ kind: 'text', text: value }]), wire([{ ...voice, speechText: value }])]) {
      const reply = decodeAgentReply(context, raw);
      assert.equal(reply.status, 'malformed');
      assert.doesNotMatch(JSON.stringify(reply.envelope), /已经发了|MEDIA:|\.png/);
    }
  }
});
