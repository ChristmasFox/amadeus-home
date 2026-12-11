// Canonical typed integration boundary, OpenClaw/@openclaw/whatsapp 2026.9.4.
// This replaces the entire native reply-plan function, not media/TTS bundles.
function createWhatsAppReplyPlan(params) {
  const boundary = globalThis.__amadeusDeliveryBoundaryV2_20260930;
  if (!boundary || boundary.version !== 2) throw new Error('amadeus_delivery_boundary_unavailable');
  const sessionKey = params.route.sessionKey;
  const messageId = params.inbound.event.id;
  const inboundVoice = params.inbound.media?.some((media) => media.kind === 'audio' || String(media.contentType ?? '').startsWith('audio/')) === true;
  let typingStop;
  let voiceLease;
  const sendComposing = params.transport.sendComposing ?? params.context?.sendComposing ?? (() => Promise.resolve());
  const quote = () => buildQuotedMessageOptions({
    messageId, remoteJid: params.transport.chatJid, fromMe: false,
    participant: params.transport.senderJid, messageText: '',
  });
  const receipt = (result) => {
    if (!result?.providerAccepted) throw new Error('whatsapp_provider_not_accepted');
    const id = listWhatsAppSendResultMessageIds(result)[0];
    return id ? { messageId: id } : {};
  };
  const controlToken = /\[\[[^\]\r\n]+\]\]/u;
  const statusReactionController = params.statusReactionController ?? null;
  const directReaction = (emoji) => sendReactionWhatsApp(params.transport.chatJid, messageId, emoji, {
    cfg: params.cfg, accountId: params.route.accountId, fromMe: false,
    ...(String(params.transport.chatJid ?? '').endsWith('@g.us') && params.transport.senderJid ? { participant: params.transport.senderJid } : {}),
  });
  // Convert explicitly named, configured companion agents to native WhatsApp
  // mentions. Provider metadata and the peer account's linked identity are the
  // authority; unknown identities fail closed. Never bounce a self-reply back,
  // and cap consecutive bot-to-bot wakeups per group until a human speaks again.
  const COMPANION_MENTIONS = [
    { marker: /@okabe\b/giu, accountId: 'okabe', fallback: 'Okabe' },
    { marker: /@mayuri\b/giu, accountId: 'mayuri', fallback: 'Mayuri' },
    { marker: /@kurisu\b/giu, accountId: 'secondary', fallback: 'Kurisu' },
  ];
  const MAX_COMPANION_BOT_CHAIN = 3;
  const companionChainByGroup = (globalThis.__amadeusCompanionChainV1 ??= new Map());
  const identitiesMatch = (a, b) => (a?.e164 && b?.e164) ? a.e164 === b.e164 : (a?.lid && b?.lid) ? a.lid === b.lid : false;
  const resolveCompanionMentions = (text) => {
    if (params.transport.conversationKind !== 'group') return text;
    const chatJid = String(params.transport.chatJid ?? '');
    let sender;
    try {
      sender = resolveComparableIdentity({ jid: params.transport.senderJid }, resolveWhatsAppAccount({ cfg: params.cfg, accountId: params.route.accountId }).authDir);
    } catch { /* missing or unstable sender identity fails closed */ }
    let senderIsCompanion = false;
    if (sender) {
      for (const { accountId } of COMPANION_MENTIONS) {
        if (params.cfg.channels?.whatsapp?.accounts?.[accountId]?.enabled !== true) continue;
        try {
          if (identitiesMatch(sender, readWebSelfId(resolveWhatsAppAccount({ cfg: params.cfg, accountId }).authDir))) {
            senderIsCompanion = true;
            break;
          }
        } catch { /* ignore unreadable peer */ }
      }
    }
    if (chatJid && !senderIsCompanion) companionChainByGroup.set(chatJid, 0);
    let chainDepth = chatJid ? (companionChainByGroup.get(chatJid) ?? 0) : 0;
    let wokeAny = false;
    let out = text;
    for (const { marker, accountId, fallback } of COMPANION_MENTIONS) {
      if (!marker.test(out)) continue;
      marker.lastIndex = 0;
      let target;
      try {
        if (chainDepth < MAX_COMPANION_BOT_CHAIN && params.route.accountId !== accountId && params.cfg.channels?.whatsapp?.accounts?.[accountId]?.enabled === true) {
          const peer = readWebSelfId(resolveWhatsAppAccount({ cfg: params.cfg, accountId }).authDir);
          const comparable = (sender?.e164 && peer?.e164) ? [sender.e164, peer.e164]
            : (sender?.lid && peer?.lid) ? [sender.lid, peer.lid] : undefined;
          if (comparable && comparable[0] !== comparable[1] && /^\+?[1-9]\d{6,14}$/u.test(peer.e164 ?? '')) {
            target = `@${peer.e164}`;
            wokeAny = true;
          }
        }
      } catch { /* missing or unstable identities never create a mention */ }
      out = out.replace(marker, target ?? fallback);
    }
    if (chatJid && wokeAny) companionChainByGroup.set(chatJid, chainDepth + 1);
    return out;
  };
  const sendText = async (text) => {
    if (controlToken.test(text)) throw new Error('whatsapp_protocol_text_rejected');
    text = resolveCompanionMentions(text);
    if (params.transport.conversationKind === 'group' && typeof boundary.resolveGroupMemberMentions === 'function') {
      text = boundary.resolveGroupMemberMentions(String(params.transport.chatJid ?? ''), text);
    }
    const chunks = markdownToWhatsAppChunks(text, params.maxMediaTextChunkLimit ?? resolveTextChunkLimit(params.cfg, 'whatsapp'), resolveMarkdownTableMode$1({ cfg: params.cfg, channel: 'whatsapp', accountId: params.route.accountId }), resolveChunkMode(params.cfg, 'whatsapp', params.route.accountId));
    let sent;
    for (const chunk of chunks) sent = receipt(await params.transport.reply(chunk, quote()));
    if (!sent) throw new Error('whatsapp_text_not_sent');
    return sent;
  };
  // A user-visible WhatsApp turn never ends in silence: when the run queued no reply, say so in text.
  const SILENT_TURN_TEXT = '……刚才没接上话，你再说一遍？';
  const FAILED_TURN_TEXT = '……Amadeus 刚才发生了一点同步波动，这次没能顺利传回。你稍后再试一次？';
  let imageStatusPending = false;
  let imageStatusTerminal = false;
  let imageStatusStart;
  let contextualEmoji;
  let statusFinal;
  let settleContextual;
  const contextualSettled = new Promise((resolve) => { settleContextual = resolve; });
  const isCompanionGroupVoice = (() => {
    if (!inboundVoice || params.route.agentId !== 'main' || params.transport.conversationKind !== 'group') return false;
    try {
      const sender = resolveComparableIdentity({ jid: params.transport.senderJid }, resolveWhatsAppAccount({ cfg: params.cfg, accountId: params.route.accountId }).authDir);
      for (const accountId of ['okabe', 'mayuri']) {
        if (params.cfg.channels?.whatsapp?.accounts?.[accountId]?.enabled !== true) continue;
        const peer = readWebSelfId(resolveWhatsAppAccount({ cfg: params.cfg, accountId }).authDir);
        const comparable = (sender?.e164 && peer?.e164) ? [sender.e164, peer.e164]
          : (sender?.lid && peer?.lid) ? [sender.lid, peer.lid] : undefined;
        if (comparable && comparable[0] === comparable[1]) return true;
      }
    } catch { /* ignore */ }
    return false;
  })();
  const plan = boundary.createWhatsAppPlan({
    sessionKey, messageId, inboundVoice,
    accountId: params.route.accountId,
    conversationId: params.inbound.conversation.id,
    start: () => {
      if (inboundVoice) voiceLease ??= startAmadeusVoiceReplyLease({ sessionKey, messageId, sendComposing });
      // Option A: with staged status reactions the 👀→🧠→tool→terminal chain is the
      // only progress indicator, so text turns skip the composing dots (they fight
      // the reaction changes). Voice turns keep the lease: its composing covers TTS
      // preparation and is not a text-turn typing indicator.
      else if (!statusReactionController) typingStop ??= startAmadeusWhatsAppTypingIndicator(sendComposing);
    },
    stop: () => { typingStop?.(); typingStop = undefined; closeAmadeusVoiceReplyLeaseForTurn(sessionKey, messageId); },
    beginImageStatus: async () => {
      imageStatusPending = true;
      imageStatusTerminal = false;
      if (imageStatusStart) return imageStatusStart;
      statusReactionController?.cancelPending();
      imageStatusStart = statusReactionController?.finishWithContextual
        ? statusReactionController.finishWithContextual('🎨')
        : directReaction('🎨');
      statusFinal = imageStatusStart.catch(() => undefined);
      await imageStatusStart;
    },
    endImageStatus: async (emoji) => {
      imageStatusPending = false;
      imageStatusTerminal = true;
      statusReactionController?.cancelPending();
      const write = Promise.resolve(imageStatusStart).catch(() => undefined).then(() => directReaction(emoji));
      statusFinal = write.catch(() => undefined);
      await write;
    },
    sendText,
    sendVoice: async ({ audio, mimeType, waveform }) => {
      const native = await prepareWhatsAppOutboundMedia({ buffer: audio, contentType: mimeType, fileName: mimeType.startsWith('audio/ogg') ? 'kurisu.ogg' : 'kurisu.mp3' });
      return receipt(await params.transport.sendMedia({ audio: native.buffer, ptt: true, mimetype: native.mimetype, ...(waveform ? { waveform } : {}) }, quote()));
    },
    sendImage: async (asset, caption) => {
      const media = asset.mimeType === 'image/gif'
        ? { video: await boundary.encodeWhatsAppGif(asset.bytes), mimetype: 'video/mp4', gifPlayback: true }
        : { image: asset.bytes, mimetype: asset.mimeType };
      return receipt(await params.transport.sendMedia({ ...media, ...(caption ? { caption } : {}) }, quote()));
    },
    // Image MIME cannot affect this payload: no image key/optimizer or fallback.
    sendDocument: async (asset) => receipt(await params.transport.sendMedia({ document: asset.bytes, mimetype: asset.mimeType, fileName: asset.fileName }, quote())),
    // Contextual reply reaction. With staged status reactions it becomes the
    // controller's terminal state (ordered after every queued stage, no
    // ✅/👀 restore); without them it is one direct native reaction.
    sendReaction: (emoji) => {
      if (imageStatusPending || imageStatusTerminal) return Promise.resolve();
      if (!statusReactionController?.finishWithContextual) return directReaction(emoji);
      // Finalize already settled the stages: land strictly after it.
      if (statusFinal) return statusFinal.then(() => directReaction(emoji));
      contextualEmoji = emoji;
      return contextualSettled;
    },
  });
  const replyPolicy = resolveWhatsAppInboundReplyPolicy({
    cfg: params.cfg, ctx: params.context,
    blockStreamingEnabled: resolveChannelStreamingBlockEnabled(params.cfg.channels?.whatsapp),
  });
  plan.afterRecord = () => { if (statusReactionController && !imageStatusPending && !imageStatusTerminal) statusReactionController.setThinking(); };
  plan.dispatcherOptions = { ...params.replyPipeline, ...plan.dispatcherOptions };
  if (!plan.delivery || plan.delivery.observeMessageSent !== true) throw new Error('delivery_adapter_contract_invalid');
  plan.replyOptions = {
    ...plan.replyOptions,
    ...(params.turnAdoptionLifecycle ? { turnAdoptionLifecycle: params.turnAdoptionLifecycle } : {}),
    onModelSelected: params.onModelSelected,
    suppressTyping: statusReactionController ? true : replyPolicy.suppressTyping,
    disableBlockStreaming: true,
    ...(replyPolicy.sourceReplyDeliveryMode ? { sourceReplyDeliveryMode: replyPolicy.sourceReplyDeliveryMode } : {}),
    ...(statusReactionController ? {
      // WhatsApp hides verbose tool-progress text; without this flag OpenClaw
      // wraps onToolStart behind shouldEmitToolLifecycle and never calls setTool,
      // so users only see 👀→🧠 (then stall ⏳) and never the tool emoji (🔎/🌐/🛠️).
      allowToolLifecycleWhenProgressHidden: true,
      onToolStart: async (payload) => { if (!imageStatusPending && !imageStatusTerminal && payload.name?.trim()) await statusReactionController.setTool(payload.name.trim()); return false; },
      onCompactionStart: async () => { if (!imageStatusPending && !imageStatusTerminal) await statusReactionController.setCompacting(); return false; },
      onCompactionEnd: async () => { if (!imageStatusPending && !imageStatusTerminal) { statusReactionController.cancelPending(); await statusReactionController.setThinking(); } return false; },
    } : {}),
  };
  const settleNativeStatus = plan.finalize;
  plan.finalize = (dispatchResult) => {
    const delivered = settleNativeStatus(dispatchResult);
    const terminal = readAgentRunTerminalOutcome(dispatchResult);
    // NO_REPLY / an empty completion is not a successful ending for a user turn: answer in text instead.
    const fallback = delivered ? null : sendText(terminal === 'completed' ? SILENT_TURN_TEXT : FAILED_TURN_TEXT).then(() => true, () => false);
    const visible = delivered || fallback !== null;
    if (statusReactionController && (imageStatusPending || imageStatusTerminal)) {
      statusReactionController.cancelPending();
      statusFinal = imageStatusPending ? Promise.resolve(imageStatusStart).catch(() => undefined) : (statusFinal ?? Promise.resolve());
      void statusFinal.then(() => settleContextual());
    } else if (statusReactionController) {
      // ❌ only for a failed run, or when nothing at all reached the user (not even the fallback).
      const settle = (fallbackSent) => {
        const outcome = terminal === 'failed' || (terminal !== 'completed' && !delivered) || (!delivered && !fallbackSent) ? 'error' : 'done';
        return contextualEmoji && outcome === 'done' && statusReactionController.finishWithContextual
          ? statusReactionController.finishWithContextual(contextualEmoji)
          : finalizeWhatsAppStatusReaction({ controller: statusReactionController, outcome });
      };
      statusFinal = (fallback ? fallback.then(settle) : settle(true)).catch(() => undefined);
      void statusFinal.then(() => settleContextual());
    }
    if (params.shouldClearGroupHistory) params.groupHistories.set(params.groupHistoryKey, []);
    return visible;
  };
  plan.replyResolver = isCompanionGroupVoice ? (async () => undefined) : params.replyResolver;
  if (isCompanionGroupVoice) {
    plan.afterRecord = () => {};
    plan.finalize = () => false;
  }
  return plan;
}
