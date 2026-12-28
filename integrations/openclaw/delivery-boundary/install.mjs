#!/usr/bin/env node
import { createHash } from 'node:crypto';
import { gunzipSync } from 'node:zlib';
import { createRequire } from 'node:module';
import { readFile, writeFile, realpath, readdir, mkdtemp, rename, chmod, stat, rm } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';

export const PIN = Object.freeze({
  version: '2026.9.4', module: 'monitor-DaIAK4fT.js',
  moduleSha256: 'ff42ea5b1a4c6146cd85bf1ad0cbb01652a3b328173570afc9fb3b7900ae4696',
  archiveSha512: '7165c4691a4802b72141f6a4410860c3c4406104010ad9b11e662274d2209cdc24f897304ca540c370b2aa3c046d747de58f8af2dd12588641f32a0c79c06c06',
});
function parser(hostRoot) { return createRequire(join(hostRoot, 'package.json'))('acorn'); }
// The pinned WhatsApp client (Baileys 7.0.0-rc14) has StickerPackMessage
// but predates the native pack and sound senders. Keep format additions
// pinned to its exact sources. Remove once the channel ships native support for both.
// https://baileys.wiki/release-notes/v7-2-4
// Outbound only. rc14 drops unknown fields during fromObject, so attach
// these after constructing the ordinary message. No inbound schema changes.
function soundField(type, indent, field, tag, nested) {
  const pad = ' '.repeat(indent);
  const start = `
${pad}${type}.encode = function encode(m, w) {
${pad}    if (!w)
${pad}        w = $Writer.create();`;
  return [start, start + `
${pad}    if (m.${field} != null && Object.hasOwnProperty.call(m, "${field}"))
${pad}        $root.proto.Message.${nested}.encode(m.${field}, w.uint32(${tag * 8 + 2}).fork()).ldelim();`];
}

const packSupport = [
  ['../WAProto/index.js', '87c18c860e17ec66ecd5e1e5d4cf95a901bc4968d3318ad9238a66e20eee1684', [
    soundField('Message', 8, 'audioStickerMessage', 134, 'FutureProofMessage'),
    soundField('StickerMessage', 12, 'audioMessage', 26, 'AudioMessage'),
  ]],
  ['Defaults/index.js', 'e89ef7fb3384c931b96918592b125bbbf96e5d177c0803a72ae437e7c46d7d64', [
    ["sticker: '/mms/image',", "sticker: '/mms/image',\n    'sticker-pack': '/mms/sticker-pack',\n    'thumbnail-sticker-pack': '/mms/thumbnail-sticker-pack',"],
    ["sticker: 'Image',", "sticker: 'Image',\n    'sticker-pack': 'Sticker Pack',\n    'thumbnail-sticker-pack': 'Sticker Pack Thumbnail',"],
  ]],
  ['Socket/messages-send.js', '81387f00b457ea28b481b1320bfdbf5ada766305f6f2bc7033931f49811519dc', [
    ['const getMediaType = (message) => {', 'const getMediaType = (message) => {\n        if (message.audioStickerMessage) return "sticker";'],
    ['else if (message.stickerMessage) {', "else if (message.stickerPackMessage) return 'sticker_pack';\n        else if (message.stickerMessage) {"],
  ]],
  ['Utils/messages-media.js', '22730bc93f1728e6b5866f8d50af67cdcaff6e23a1260450ac7b4bd082e187c0', [
    // WhatsApp downloads the preview using the pack's media key, with the
    // separate thumbnail label above. All other uploads keep fresh keys.
    ['encryptedStream = async (media, mediaType, { logger,', 'encryptedStream = async (media, mediaType, { packKey, logger,'],
    ['const mediaKey = Crypto.randomBytes(32);', "const mediaKey = mediaType === 'thumbnail-sticker-pack' ? packKey : Crypto.randomBytes(32);"],
  ]],
];

export async function installPackSupport(lib, verify = false) {
  const changes = [];
  for (const [file, expected, edits] of packSupport) {
    const path = join(lib, file);
    const current = await readFile(path, 'utf8');
    const original = edits.reduce((text, [before, after]) => text.replace(after, before), current);
    if (createHash('sha256').update(original).digest('hex') !== expected) throw Error('sticker_pack_upstream_changed:' + file);
    const next = edits.reduce((text, [before, after]) => {
      if (text.split(before).length !== 2) throw Error('sticker_pack_anchor:' + file);
      return text.replace(before, after);
    }, original);
    if (current === next) continue;
    // The persistent WhatsApp install can already carry the pack-only patch.
    const previous = file === 'Socket/messages-send.js' && current === original.replace(...edits[1]);
    if (verify || (current !== original && !previous)) throw Error('sticker_pack_patch_mismatch:' + file);
    changes.push({ path, next });
  }
  for (const { path, next } of changes) {
    const temporary = path + '.pack-tmp';
    await writeFile(temporary, next, { mode: (await stat(path)).mode & 0o777 });
    await rename(temporary, path);
  }
}

export async function amadeusRelayStickerPack(sock, jid, pack, messageId, lib, quoted, publication = false) {
  const phone = /^[1-9]\d{6,14}@s\.whatsapp\.net$/u.test(jid);
  const group = /^\d+(?:-\d+)?@g\.us$/u.test(jid);
  // The owner preview is unquoted. All chat deliveries must reply to the
  // current inbound event, including a participant for delegated group sends.
  const valid = publication ? group && !quoted &&
    globalThis.__amadeusDeliveryBoundaryV2_20260930?.mainStickerGroup?.(jid) : quoted ? (phone || group || /^\d+@lid$/u.test(jid)) && quoted.key?.remoteJid === jid &&
    quoted.key.id && quoted.key.fromMe === false && (!group || quoted.key.participant) : phone;
  if (!valid || !/^[0-9A-F]{32}$/u.test(messageId) || !/^[0-9A-F]{32}$/u.test(pack?.stickerPackId) ||
      !Array.isArray(pack.stickers) || pack.stickers.length < 2 || pack.stickers.length > 30 ||
      !Buffer.isBuffer(pack.archive) || !Buffer.isBuffer(pack.preview)) {
    throw Error('invalid_sticker_pack');
  }
  const { encryptedStream, generateWAMessageFromContent, proto } = lib;
  const { unlink } = await import('node:fs/promises');
  async function upload(data, mediaType, packKey) {
    const file = await encryptedStream(data, mediaType, { packKey });
    try {
      const attempt = () => sock.waUploadToServer(file.encFilePath, {
        mediaType, fileEncSha256B64: file.fileEncSha256.toString('base64'), timeoutMs: 15000,
      });
      let result;
      try {
        result = await attempt();
      } catch (error) {
        const code = error?.cause?.code ?? error?.code;
        const msg = String(error?.message ?? '');
        const transient = (typeof code === 'string' && /^(?:ECONNRESET|ETIMEDOUT|ECONNREFUSED|EPIPE|ENOTFOUND|EAI_AGAIN|UND_ERR_)/u.test(code)) ||
          /fetch failed|ECONNRESET|ETIMEDOUT|socket|timeout|network/iu.test(msg);
        if (!transient) throw error;
        const reason = typeof code === 'string' && /^[A-Z0-9_]{1,48}$/u.test(code) ? code : 'NETWORK';
        console.warn('AMADEUS_STICKER_PACK_UPLOAD=retry cause=' + reason);
        await new Promise(resolve => setTimeout(resolve, 300));
        result = await attempt();
      }
      if (!result?.directPath) throw Error('sticker_pack_upload_failed');
      return { ...file, directPath: result.directPath };
    } finally {
      await unlink(file.encFilePath).catch(() => console.warn('STICKER_PACK_CLEANUP=failed'));
    }
  }
  const archive = await upload(pack.archive, 'sticker-pack');
  const preview = await upload(pack.preview, 'thumbnail-sticker-pack', archive.mediaKey);
  const full = generateWAMessageFromContent(jid, { stickerPackMessage: {
    stickerPackId: pack.stickerPackId, name: pack.name, publisher: 'Future Gadget Lab',
    trayIconFileName: pack.trayIconFileName, stickers: pack.stickers, stickerPackSize: pack.archive.length,
    fileLength: archive.fileLength, fileSha256: archive.fileSha256, fileEncSha256: archive.fileEncSha256,
    mediaKey: archive.mediaKey, mediaKeyTimestamp: Math.floor(Date.now() / 1000), directPath: archive.directPath,
    thumbnailDirectPath: preview.directPath, thumbnailSha256: preview.fileSha256, thumbnailEncSha256: preview.fileEncSha256,
  } }, { userJid: sock.user.id, messageId, quoted });
  if (!full.message?.stickerPackMessage || full.key.id !== messageId || full.key.remoteJid !== jid || !full.key.fromMe)
    throw Error('invalid_sticker_pack_message');
  return amadeusRelayWithReceipt(sock, jid, full, messageId, proto, !quoted);
}

export async function amadeusRelaySoundSticker(sock, jid, payload, messageId, lib) {
  const { sticker, sound, seconds } = payload;
  if (!/^[1-9]\d{6,14}@s\.whatsapp\.net$/u.test(jid) || !/^[0-9A-F]{32}$/u.test(messageId) ||
      !Buffer.isBuffer(sticker) || !Buffer.isBuffer(sound) || !Number.isInteger(seconds) || seconds < 1 || seconds > 10)
    throw Error('invalid_sound_sticker');
  const options = { jid, upload: sock.waUploadToServer };
  const { stickerMessage } = await lib.prepareWAMessageMedia({
    sticker, mimetype: 'image/webp', isAnimated: true, width: 512, height: 512,
  }, options);
  const { audioMessage } = await lib.prepareWAMessageMedia({
    audio: sound, mimetype: 'audio/ogg; codecs=opus', seconds,
  }, options);
  if (!stickerMessage?.isAnimated || !audioMessage?.directPath || !stickerMessage.directPath)
    throw Error('invalid_sound_upload');
  const full = lib.generateWAMessageFromContent(jid, { stickerMessage }, { userJid: sock.user.id, messageId });
  if (full.key.id !== messageId || full.key.remoteJid !== jid || !full.key.fromMe)
    throw Error('invalid_sound_message');
  stickerMessage.audioMessage = audioMessage;
  full.message = { audioStickerMessage: { message: { stickerMessage } } };
  return amadeusRelayWithReceipt(sock, jid, full, messageId, lib.proto, true);
}

async function amadeusRelayWithReceipt(sock, jid, full, messageId, proto, waitForDelivery) {
  const relay = async () => {
    if (await sock.relayMessage(jid, full.message, { messageId }) !== messageId) throw Error('missing_pack_receipt');
  };
  // Chat sends use the same provider acceptance boundary as a single sticker.
  // Standalone publications and owner previews also wait for a device receipt.
  if (!waitForDelivery) {
    await relay();
    return full;
  }
  // Listen before relay, since a device receipt can beat the send promise.
  let settle;
  const ack = new Promise(resolve => { settle = resolve; });
  const update = rows => {
    for (const row of rows) {
      if (row.key?.id !== messageId || !row.key.fromMe) continue;
      if (row.update?.status >= proto.WebMessageInfo.Status.DELIVERY_ACK) settle(true);
      if (row.update?.status === proto.WebMessageInfo.Status.ERROR) settle(false);
    }
  };
  let timer;
  sock.ev.on('messages.update', update);
  try {
    await relay();
    timer = setTimeout(() => settle(undefined), 8000);
    const delivered = await ack;
    if (delivered === false) throw Error('sticker_pack_rejected');
    return { ...full, packDelivered: delivered === true };
  } finally {
    clearTimeout(timer);
    sock.ev.off('messages.update', update);
  }
}

export function installSource(original, template, hostRoot, statusTemplate) {
  if (createHash('sha256').update(original).digest('hex') !== PIN.moduleSha256) throw new Error('pinned_whatsapp_module_digest_mismatch');
  const ast = parser(hostRoot).parse(original, { ecmaVersion: 'latest', sourceType: 'module' });
  const nodes = ast.body.filter((node) => node.type === 'FunctionDeclaration' && node.id?.name === 'createWhatsAppReplyPlan');
  if (nodes.length !== 1) throw new Error('pinned_whatsapp_boundary_count_mismatch');
  const node = nodes[0];
  const replacements = [{ node, text: template.trim() }];
  if (statusTemplate !== undefined) {
    const status = ast.body.filter((item) => item.type === 'FunctionDeclaration' && item.id?.name === 'createWhatsAppStatusReactionController');
    if (status.length !== 1) throw new Error('pinned_whatsapp_status_reaction_count_mismatch');
    replacements.push({ node: status[0], text: statusTemplate.trim() });
  }
  // AST-owned whole-function replacements at documented boundaries, applied
  // back to front so earlier offsets stay valid.
  let output = original;
  for (const { node: target, text } of replacements.sort((a, b) => b.node.start - a.node.start)) output = output.slice(0, target.start) + text + output.slice(target.end);
  // Reuse the pinned sender (mentions, quoting, media and tracked receipts)
  // on reconnect without replaying admission or invoking the model again.
  const start = output.indexOf('const reply = async (text, optionsResult) => {');
  const end = output.indexOf('const timestamp = inbound.messageTimestampMs;', start);
  if (start < 0 || end < start) throw Error('whatsapp_transport_anchor');
  const sender = output.slice(start, end);
  output = output.slice(0, start) + 'const { reply, sendMedia } = amadeusReplyTransport(chatJid, groupMetadata, sendTrackedMessage);\n' + output.slice(end);
  output += `
${amadeusRelayStickerPack.toString()}
${amadeusRelaySoundSticker.toString()}
${amadeusRelayWithReceipt.toString()}
// Keep the stanza edit flag and original key. Only the body of the owner DM
// progress edit changes. A failed relay must never become a new text message.
async function amadeusWrappedEdit(sock, jid, content) {
  if (!content?.edit?.id || !content.edit.fromMe || content.edit.remoteJid !== jid ||
      !/@(s\\.whatsapp\\.net|lid)$/u.test(jid) || typeof content.text !== 'string') {
    throw Error('invalid_wrapped_edit');
  }
  const { generateWAMessage, generateMessageIDV2 } = await import('baileys');
  const full = await generateWAMessage(jid, content, {
    userJid: sock.user.id, messageId: generateMessageIDV2(sock.user.id)
  });
  const { protocolMessage, messageContextInfo } = full.message;
  if (protocolMessage?.key?.id !== content.edit.id || !protocolMessage.editedMessage) throw Error('invalid_edit_payload');
  full.message = { editedMessage: { message: { protocolMessage } }, messageContextInfo };
  const id = await sock.relayMessage(jid, full.message, { messageId: full.key.id, additionalAttributes: { edit: '1' } });
  if (!id || id !== full.key.id) throw Error('wrapped_edit_missing_receipt');
  console.info('AMADEUS_WRAPPED_RECEIPT_EDIT=relayed');
  return full;
}
function amadeusReplyTransport(chatJid, groupMetadata, sendTrackedMessage) {
    ${sender}
    const sendReplyMedia = async (payload, options) => {
      if (!payload?.amadeusStickerPack) return sendMedia(payload, options);
      if (options?.quoted?.key?.remoteJid !== chatJid) throw Error('invalid_pack_reply');
      const result = await sendTrackedMessage(chatJid, payload.amadeusStickerPack, options, 'sticker-pack');
      return normalizeWhatsAppSendResult(result, 'sticker');
    };
    return { sendMedia: sendReplyMedia, reply: async (text, options, onAccepted) => {
      const nextOptions = typeof options === 'function' ? options : () => options;
      const sent = await reply(text, nextOptions());
      const key = sent.keys?.[0];
      if (typeof onAccepted === 'function' && sent.providerAccepted && sent.keys?.length === 1 &&
          key?.fromMe && key.id && key.id === sent.messageId && key.remoteJid === chatJid) {
        onAccepted(async (nextText, wrapped = false) => {
          const result = await sendTrackedMessage(chatJid, {
            text: nextText, edit: { remoteJid: chatJid, fromMe: true, id: key.id }
          }, nextOptions(), wrapped);
          if (!result?.key?.id) throw Error('drawing_edit_missing_receipt');
        });
      }
      return sent;
    } };
  }\n`;
  for (const [anchor, replacement] of [
    ['const stream = await downloadMediaMessage(msg, "stream", {}, {',
      'const stream = await amadeusInboundStream(msg, message.stickerMessage, {'],
    ['const replyContext = getReplyContext(params.msg, params.authDir);',
      `const replyContext = getReplyContext(params.msg, params.authDir);
      const artRecipient = !shouldBypassMention && amadeusArtworkRecipient(params, conversationId, replyContext, sender);
      if (artRecipient && artRecipient !== admission.accountId) return { shouldProcess: false };
      const intentRoute = !shouldBypassMention && !activationCommand.hasCommand && typeof amadeusIntentRecipient === "function"
        ? await amadeusIntentRecipient(params, conversationId, replyContext, sender, artRecipient) : undefined;
      if (intentRoute?.skip) return skipGroupMessageAndStoreHistory(params, "Amadeus intent routed to another account");
      if (intentRoute?.claim) {
        params.msg.groupMention = { wasMentioned: true, requireMention: true };
        return { shouldProcess: true };
      }`],
    ['const sendTrackedMessage = async (jid, content, sendOptions) => {',
      'const sendTrackedMessage = async (jid, content, sendOptions, specialSend = false) => {'],
    ['const result = await createWhatsAppSocketOperationTimeoutAdapter(currentSock, sendOperationTimeoutMs, { onSendMessageTimeout:',
      `if (specialSend === true || specialSend === "sound-sticker" || specialSend === "sticker-pack" || specialSend === "main-pack") {
          const send = specialSend === true ? amadeusWrappedEdit(currentSock, jid, content) :
            specialSend === "sound-sticker" ? amadeusRelaySoundSticker(currentSock, jid, content, sendOptions.messageId, await import('baileys')) :
            amadeusRelayStickerPack(currentSock, jid, content, sendOptions.messageId, await import('baileys'), sendOptions.quoted, specialSend === 'main-pack');
          const sent = await withWhatsAppSocketOperationTimeout("sendMessage", send, sendOperationTimeoutMs,
            () => trackLateAcceptedSend(jid, send));
          rememberOutboundMessage(jid, sent);
          return sent;
        }
        const result = await createWhatsAppSocketOperationTimeoutAdapter(currentSock, sendOperationTimeoutMs, { onSendMessageTimeout:`],
    ['if (!shouldRetryDisconnect() || !isRetryableSendDisconnectError(error)) throw error;',
      'if (specialSend === true || specialSend === "sound-sticker" || specialSend === "sticker-pack" || specialSend === "main-pack" || !shouldRetryDisconnect() || !isRetryableSendDisconnectError(error)) throw error;'],
    ['async function processMessage(params) {\n\tconst admission', 'async function processNativeWhatsAppMessage(params) {\n\tconst admission'],
    ['const { finalize, ...replyPlan } = createWhatsAppReplyPlan({', 'const { finalize, ...replyPlan } = createWhatsAppReplyPlan({ amadeusTurn: params.amadeusTurn, amadeusQuoteSender: visibleReplyTo?.sender, amadeusQuoteId: visibleReplyTo?.id, dispatchReplyFromConfig: params.dispatchReplyFromConfig,'],
    ['detachMessagesUpsert = socketSession.listen("messages.upsert", handleMessagesUpsertEvent);',
      'detachMessagesUpsert = socketSession.listen("messages.upsert", handleMessagesUpsertEvent);\n\t\tfor (const batch of sock.amadeusTakeStartupMessages?.() ?? []) handleMessagesUpsertEvent(batch);'],
    ['sendReaction: sendApi.sendReaction', `sendReaction: sendApi.sendReaction,
        sendOwnerSingleSticker: options.accountId === "secondary" ? async (jid, bytes, { messageId }) => {
          const ownerSession = 'agent:main:whatsapp:secondary:direct:+' + jid.split('@')[0];
          if (!/^[1-9][0-9]{6,14}@s[.]whatsapp[.]net$/.test(jid) ||
              !globalThis.__amadeusDeliveryBoundaryV2_20260930?.wrappedReceiptEdit?.(ownerSession, options.accountId))
            throw Error('owner_unavailable');
          const result = await socketSession.sendTrackedMessage(jid, { sticker: bytes, mimetype: "image/webp" }, { messageId });
          return normalizeWhatsAppSendResult(result, "sticker");
        } : undefined,
        sendOwnerSoundSticker: options.accountId === "secondary" ? async (jid, payload, messageId) => {
          const ownerSession = 'agent:main:whatsapp:secondary:direct:+' + jid.split('@')[0];
          if (!globalThis.__amadeusDeliveryBoundaryV2_20260930?.wrappedReceiptEdit?.(ownerSession, options.accountId))
            throw Error('owner_unavailable');
          const result = await socketSession.sendTrackedMessage(jid, payload, { messageId }, "sound-sticker");
          return { ...normalizeWhatsAppSendResult(result, "sticker"), delivered: result.packDelivered };
        } : undefined,
        sendOwnerStickerPack: options.accountId === "secondary" ? async (jid, pack, messageId) => {
          const ownerSession = 'agent:main:whatsapp:secondary:direct:+' + jid.split('@')[0];
          if (!globalThis.__amadeusDeliveryBoundaryV2_20260930?.wrappedReceiptEdit?.(ownerSession, options.accountId))
            throw Error('owner_unavailable');
          const result = await socketSession.sendTrackedMessage(jid, pack, { messageId }, "sticker-pack");
          return { ...normalizeWhatsAppSendResult(result, "sticker"), delivered: result.packDelivered };
        } : undefined,
        publishMainStickerPack: options.accountId === "mayuri" ? async (group, pack, messageId, lineId) => {
          if (!globalThis.__amadeusDeliveryBoundaryV2_20260930?.mainStickerGroup?.(group)) throw Error('invalid_main_group');
          const journal = amadeusTurnJournal();
          journal.registerHandoff(group, 'mayuri', messageId);
          journal.registerHandoff(group, 'mayuri', lineId);
          const result = await socketSession.sendTrackedMessage(group, pack, { messageId }, "main-pack");
          return { ...normalizeWhatsAppSendResult(result, "sticker"), delivered: result.packDelivered };
        } : undefined,
        sendGroupStickerPack: options.accountId === "mayuri" ? async (group, pack, quote) => {
          if (!group.endsWith('@g.us') || !globalThis.__amadeusDeliveryBoundaryV2_20260930?.groupRoundsEnabled?.(group) ||
              quote?.quoted?.key?.remoteJid !== group) throw Error('invalid_pack_reply');
          const result = await socketSession.sendTrackedMessage(group, pack, quote, "sticker-pack");
          return normalizeWhatsAppSendResult(result, "sticker");
        } : undefined,
        sendArtworkIntro: options.accountId === "mayuri" ? async (group, text, nextOptions, accepted) => {
          const result = await socketSession.sendTrackedMessage(group, { text }, nextOptions());
          const key = result?.key;
          if (key?.fromMe && key.id && key.remoteJid === group) {
            accepted(async next => {
              const edit = { remoteJid: group, fromMe: true, id: key.id };
              const sent = await socketSession.sendTrackedMessage(group, { text: next, edit }, nextOptions());
              if (!sent?.key?.id) throw Error("drawing_edit_missing_receipt");
            });
          }
          return normalizeWhatsAppSendResult(result, "text");
        } : undefined,
        sendArtworkImage: options.accountId === "mayuri" ? async (group, bytes, mime, caption, quote) => {
          const result = await socketSession.sendTrackedMessage(group, { image: bytes, mimetype: mime, caption }, quote);
          return normalizeWhatsAppSendResult(result, "image");
        } : undefined,
        sendAnimation: options.accountId === "mayuri" ? async (group, bytes, quote, gifPlayback = true) => {
          const result = await socketSession.sendTrackedMessage(group, { video: bytes, mimetype: "video/mp4", gifPlayback }, quote);
          return normalizeWhatsAppSendResult(result, "video");
        } : undefined,
        sendStickerCaption: options.accountId === "mayuri" ? async (group, text, messageId) => {
          const result = await socketSession.sendTrackedMessage(group, { text }, { messageId });
          return normalizeWhatsAppSendResult(result, "text");
        } : undefined,
        sendSticker: options.accountId === "mayuri" ? async (group, bytes, quote, animated = false) => {
          const result = await socketSession.sendTrackedMessage(group, { sticker: bytes, mimetype: "image/webp", ...(animated ? { isAnimated: true, width: 512, height: 512 } : {}) }, quote);
          return normalizeWhatsAppSendResult(result, "sticker");
        } : undefined`],
    ['groupMetadata.start();', 'groupMetadata.start();\n\tvoid recoverAmadeusReplies(options, socketSession, groupMetadata).catch(() => console.error("AMADEUS_WHATSAPP_RESTART=failed"));'],
  ]) {
    if (output.split(anchor).length !== 2) throw Error('whatsapp_restart_anchor:' + anchor);
    output = output.replace(anchor, replacement);
  }
  parser(hostRoot).parse(output, { ecmaVersion: 'latest', sourceType: 'module' });
  return output;
}
// Property names of the port object handed to boundary.createWhatsAppPlan by
// the one createWhatsAppReplyPlan declaration in `source`.
export function boundaryHookKeys(source, hostRoot) {
  const ast = parser(hostRoot).parse(source, { ecmaVersion: 'latest', sourceType: 'module' });
  const nodes = ast.body.filter((node) => node.type === 'FunctionDeclaration' && node.id?.name === 'createWhatsAppReplyPlan');
  if (nodes.length !== 1) throw new Error('whatsapp_boundary_count_mismatch');
  const calls = [];
  const walk = (node) => {
    if (!node || typeof node.type !== 'string') return;
    if (node.type === 'CallExpression' && node.callee.type === 'MemberExpression' && node.callee.property?.name === 'createWhatsAppPlan') calls.push(node);
    for (const value of Object.values(node)) {
      if (Array.isArray(value)) value.forEach(walk);
      else if (value && typeof value === 'object' && typeof value.type === 'string') walk(value);
    }
  };
  walk(nodes[0]);
  if (calls.length !== 1 || calls[0].arguments[0]?.type !== 'ObjectExpression') throw new Error('whatsapp_boundary_port_missing');
  return calls[0].arguments[0].properties.map((prop) => prop.type === 'Property' ? (prop.key.name ?? String(prop.key.value)) : '...').sort();
}
// The live module must carry every hook the repository template declares;
// later lifecycle patches may add code but never drop a boundary hook.
export function verifyLiveSource(live, template, hostRoot, statusTemplate) {
  const expected = boundaryHookKeys(template, hostRoot);
  const actual = new Set(boundaryHookKeys(live, hostRoot));
  const missing = expected.filter((key) => !actual.has(key));
  if (!live.includes('__amadeusDeliveryBoundaryV2_20260930')) missing.push('boundary_global');
  if (statusTemplate !== undefined && !live.includes(statusTemplate.trim())) missing.push('status_reaction_controller');
  if (!live.includes('sendOwnerSingleSticker:')) missing.push('single_sticker');
  if (!live.includes('sendOwnerSoundSticker:') || !live.includes('amadeusRelaySoundSticker(')) missing.push('sound_sticker');
  if (!live.includes('sendOwnerStickerPack:') || !live.includes('amadeusRelayStickerPack(')) missing.push('sticker_pack');
  if (missing.length) throw new Error(`live_whatsapp_boundary_hooks_missing:${missing.join(',')}`);
  return expected;
}
async function locate(root, found = []) {
  for (const entry of await readdir(root, { withFileTypes: true })) {
    const path = join(root, entry.name);
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) {
      if (entry.name === 'whatsapp' && path.endsWith('/@openclaw/whatsapp')) found.push(path);
      else if (entry.name !== 'baileys') await locate(path, found);
    }
  }
  return found;
}
export async function upstream(archive) {
  const temp = await mkdtemp(join(tmpdir(), 'amadeus-delivery-upstream-'));
  try {
    const path = join(temp, 'upstream.tgz');
    if (archive) await writeFile(path, await readFile(archive));
    else {
      // npm respects the control host's declared HTTPS proxy. The archive is
      // verified before any persistent file is touched, including npm mirrors.
      const npmCli = join(dirname(process.execPath), '../lib/node_modules/npm/bin/npm-cli.js');
      // The pinned image runs Node through a private glibc loader. Invoking the
      // npm shebang via /usr/bin/env inherits that loader and breaks system
      // binaries; launch its JS CLI with the already-working Node executable.
      execFileSync(process.execPath, [npmCli, 'pack', '@openclaw/whatsapp@2026.9.4', '--ignore-scripts', '--silent', '--pack-destination', temp], { stdio: 'pipe', timeout: 120000, maxBuffer: 65536 });
      const bytes = await readFile(join(temp, 'openclaw-whatsapp-2026.9.4.tgz'));
      if (bytes.length > 32 * 1024 * 1024) throw new Error('pinned_whatsapp_archive_limit');
      await writeFile(path, bytes);
    }
    if (createHash('sha512').update(await readFile(path)).digest('hex') !== PIN.archiveSha512) throw new Error('pinned_whatsapp_archive_digest_mismatch');
    // No system `tar` subprocess: it would inherit the private glibc loader.
    const contents = gunzipSync(await readFile(path), { maxOutputLength: 96 * 1024 * 1024 });
    const wanted = `package/dist/${PIN.module}`;
    let found;
    for (let offset = 0; offset + 512 <= contents.length;) {
      const header = contents.subarray(offset, offset + 512);
      const readString = (start, length) => header.subarray(start, start + length).toString('utf8').split('\0')[0];
      const name = readString(0, 100);
      if (!name) break;
      const prefix = readString(345, 155);
      const entryPath = prefix ? `${prefix}/${name}` : name;
      const size = Number.parseInt(readString(124, 12).trim(), 8);
      if (!Number.isSafeInteger(size) || size < 0 || size > contents.length - offset - 512) throw new Error('pinned_whatsapp_archive_invalid');
      if (entryPath === wanted) {
        if (found !== undefined || size > 1024 * 1024 || header[156] !== 48) throw new Error('pinned_whatsapp_module_entry_invalid');
        found = contents.subarray(offset + 512, offset + 512 + size).toString('utf8');
      }
      offset += 512 + Math.ceil(size / 512) * 512;
    }
    if (found === undefined) throw new Error('pinned_whatsapp_module_missing');
    return found;
  } finally { await rm(temp, { recursive: true, force: true }); }
}
export async function main(argv = process.argv.slice(2)) {
  const rootIndex = argv.indexOf('--whatsapp-root'); const root = argv[rootIndex + 1];
  if (rootIndex < 0 || !root) throw new Error('provide --whatsapp-root');
  const hostRoot = argv.includes('--host-root') ? argv[argv.indexOf('--host-root') + 1] : '/app';
  if (JSON.parse(await readFile(join(hostRoot, 'package.json'), 'utf8')).version !== PIN.version) throw new Error('pinned_openclaw_version_mismatch');
  const targets = await locate(root);
  if (targets.length !== 1) throw new Error('pinned_whatsapp_package_count_mismatch');
  const target = await realpath(targets[0]);
  if (JSON.parse(await readFile(join(target, 'package.json'), 'utf8')).version !== PIN.version) throw new Error('pinned_whatsapp_version_mismatch');
  const lib = dirname(createRequire(join(target, 'package.json')).resolve('baileys'));
  if (lib !== join(target, 'node_modules/baileys/lib')) throw Error('unexpected_shared_whatsapp_dependency');
  if (argv.includes('--verify')) {
    await installPackSupport(lib, true);
    const template = await readFile(new URL('./whatsapp-plan.js', import.meta.url), 'utf8');
    const statusTemplate = await readFile(new URL('./whatsapp-status-reaction.js', import.meta.url), 'utf8');
    const hooks = verifyLiveSource(await readFile(join(target, 'dist', PIN.module), 'utf8'), template, hostRoot, statusTemplate);
    console.log(`DELIVERY_BOUNDARY_LIVE=verified hooks=${hooks.length}`);
    return;
  }
  if (!argv.includes('--apply')) { console.log('DELIVERY_BOUNDARY=plan; restore checksum-pinned pristine monitor and install typed reply plan'); return; }
  // Authorized apply restores the pristine single module first. Old edits are
  // not cleaned/translated or kept as compatibility. Lifecycle patches follow.
  const original = await upstream(argv.includes('--archive') ? argv[argv.indexOf('--archive') + 1] : undefined);
  const template = await readFile(new URL('./whatsapp-plan.js', import.meta.url), 'utf8');
  const statusTemplate = await readFile(new URL('./whatsapp-status-reaction.js', import.meta.url), 'utf8');
  const output = installSource(original, template, hostRoot, statusTemplate);
  await installPackSupport(lib);
  const path = join(target, 'dist', PIN.module); const mode = (await stat(path)).mode & 0o777;
  const temporary = `${path}.delivery-tmp`; await writeFile(temporary, output); await chmod(temporary, mode); await rename(temporary, path);
  console.log('DELIVERY_BOUNDARY=installed; host=2026.9.4; channel=2026.9.4; contract=2');
}
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) await main();
