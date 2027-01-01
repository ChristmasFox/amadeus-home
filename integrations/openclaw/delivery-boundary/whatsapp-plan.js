// Canonical typed integration boundary, OpenClaw/@openclaw/whatsapp 2026.9.4.
// This replaces the entire native reply-plan function, not media/TTS bundles.
// Route replies to Mayuri's work before a second agent can react or start a run.
// Use the provider's quote and native mentions, never text or display names.
function amadeusArtworkRecipient(params, group, reply, sender) {
  const kind = reply?.media?.kind;
  if (!reply?.id || !['image', 'sticker', 'video'].includes(kind) ||
      !globalThis.__amadeusDeliveryBoundaryV2_20260930?.groupRoundsEnabled?.(group) ||
      !params.msg.platform.senderJid || params.msg.platform.fromMe) return;
  const bot = identity => amadeusGroupBot(params.cfg, group, identity);
  if (bot(reply.sender) !== 'mayuri' || bot(sender)) return;
  const mentioned = getMentionIdentities(params.msg, params.authDir).map(bot);
  return mentioned.find(account => ['secondary', 'mayuri', 'okabe'].includes(account)) ?? 'mayuri';
}

// Baileys normally uses the host from the stanza. On a transport error only,
// let Baileys retry the same media through its canonical WhatsApp media host.
// Never replace the attachment, bypass the configured proxy or retry a send.
async function amadeusInboundStream(msg, sticker, context) {
  try {
    return await downloadMediaMessage(msg, 'stream', {}, context);
  } catch (error) {
    if (!sticker || error?.message !== 'fetch failed' || typeof sticker.directPath !== 'string' ||
        !/^\/[^/\\\s]/u.test(sticker.directPath)) throw error;
    const code = error.cause?.code;
    const reason = typeof code === 'string' && /^[A-Z0-9_]{1,48}$/u.test(code) ? code : 'NETWORK';
    console.warn('AMADEUS_STICKER_DOWNLOAD=retry cause=' + reason);
    await new Promise(resolve => setTimeout(resolve, 300));
    return downloadMediaMessage(msg, 'stream', {host:'mmg.whatsapp.net'}, context);
  }
}

// Only a human invitation or subsequent human play may select a single Lab actor.
function amadeusDuelRecipient(params, group, sender, decision) {
  const boundary = globalThis.__amadeusDeliveryBoundaryV2_20260930;
  const { platform, event, payload } = params.msg;
  if (!boundary?.stickerDuel || !boundary.groupRoundsEnabled(group) || !event?.id ||
      !platform.senderJid || platform.fromMe || !sender || params.mentionText !== undefined) return;
  // Enrichment also exposes quoted media as payload.media. A reply about a
  // sticker, or an unavailable attachment, is not a new play.
  const sticker = payload.media?.kind === 'sticker';
  if (sticker && (!payload.media.path || payload.mediaList?.length > 1 ||
      (params.msg.quote && !payload.channelStructuredContext?.some(item =>
        item.type === 'media' && item.payload?.kind === 'sticker')))) return;
  const accounts = ['secondary', 'okabe', 'mayuri'].filter(accountId =>
    params.cfg.channels?.whatsapp?.accounts?.[accountId]?.enabled === true);
  // Never classify an unknown companion as a human.
  for (const accountId of accounts) {
    const peer = readWebSelfId(resolveWhatsAppAccount({ cfg:params.cfg, accountId }).authDir);
    if (!peer?.jid && !peer?.lid && !peer?.e164) return;
  }
  const bot = identity => amadeusGroupBot(params.cfg, group, identity);
  if (bot(sender)) return;
  const mentions = getMentionIdentities(params.msg, params.authDir);
  const target = mentions.map(bot).find(account => accounts.includes(account));
  if (mentions.length && !target) return;
  if (!decision && !sticker) return;
  return boundary.stickerDuel.route(group, event.id, decision,
    sticker, accounts, target);
}

function allGroupCompanionsIdentified(cfg, accounts) {
  return accounts.every(id => {
    const peer = readWebSelfId(resolveWhatsAppAccount({ cfg, accountId: id }).authDir);
    return Boolean(peer?.jid || peer?.lid || peer?.e164);
  });
}

function amadeusMatchExternalAi(boundary, identity) {
  const peers = boundary?.externalAis?.() ?? [];
  if (!peers.length || !identity) return;
  if (typeof identity === 'string') {
    return peers.find(peer => boundary.matchesAi?.(peer, identity));
  }
  const candidates = [identity.jid, identity.lid, identity.e164].filter(v => typeof v === 'string' && v);
  if (!candidates.length) return;
  return peers.find(peer => candidates.some(value =>
    (typeof boundary.matchesAi === 'function' && boundary.matchesAi(peer, value))
    || value === peer.lid || value === peer.e164
  ));
}

function amadeusResolveSpeakerIdentity(cfg, group, boundary, identity) {
  if (!identity) return { speakerKind: 'human' };
  const bot = typeof amadeusGroupBot === 'function' ? amadeusGroupBot(cfg, group, identity) : undefined;
  if (bot === 'secondary' || bot === 'okabe' || bot === 'mayuri') {
    return { speakerKind: bot === 'secondary' ? 'main' : bot, accountId: bot };
  }
  if (typeof bot === 'string' && bot.startsWith('external:')) {
    const peerId = bot.slice('external:'.length);
    const peer = (boundary?.externalAis?.() ?? []).find(item => item.id === peerId);
    return { speakerKind: 'external_ai', ...(peer?.name ? { speakerLabel: peer.name } : {}) };
  }
  const ai = amadeusMatchExternalAi(boundary, identity);
  if (ai) return { speakerKind: 'external_ai', ...(ai.name ? { speakerLabel: ai.name } : {}) };
  return { speakerKind: 'human' };
}

function amadeusResolveMentionTargets(cfg, group, boundary, accounts, mentions, artRecipient) {
  const targets = [];
  const seen = new Set();
  let nativeMention;
  for (const mention of mentions ?? []) {
    const resolved = amadeusResolveSpeakerIdentity(cfg, group, boundary, mention);
    if (resolved.accountId && accounts.includes(resolved.accountId)) {
      if (!nativeMention) nativeMention = resolved.accountId;
      const actor = resolved.speakerKind;
      const key = 'bot:' + actor;
      if (!seen.has(key)) {
        seen.add(key);
        targets.push({ kind: actor, actor });
      }
    } else if (resolved.speakerKind === 'external_ai') {
      const key = 'ai:' + (resolved.speakerLabel ?? '');
      if (!seen.has(key)) {
        seen.add(key);
        targets.push({ kind: 'external_ai', ...(resolved.speakerLabel ? { label: resolved.speakerLabel } : {}) });
      }
    } else if (!seen.has('human')) {
      seen.add('human');
      targets.push({ kind: 'human' });
    }
  }
  const mentionedAccount = nativeMention || (artRecipient && accounts.includes(artRecipient) ? artRecipient : undefined);
  const mentionedOther = Boolean((mentions?.length ?? 0) > 0 && !nativeMention);
  return {
    ...(mentionedAccount ? { mentionedAccount } : {}),
    mentionedOther,
    ...(targets.length ? { mentionedTargets: targets } : {}),
  };
}

function amadeusExtractQuotedMessage(cfg, group, boundary, replyContext) {
  if (!replyContext) return;
  const text = String(replyContext.body ?? replyContext.text ?? '').trim();
  if (!text) return;
  const speaker = amadeusResolveSpeakerIdentity(cfg, group, boundary, replyContext.sender);
  return {
    ...(replyContext.id ? { id: String(replyContext.id) } : {}),
    speakerKind: speaker.speakerKind,
    ...(speaker.speakerLabel ? { speakerLabel: speaker.speakerLabel } : {}),
    text,
  };
}

function amadeusExtractDmQuotedMessage(cfg, accountId, quote) {
  if (!quote) return;
  const text = String(quote.body ?? quote.text ?? '').trim();
  if (!text) return;
  let isSelf = quote.fromMe === true;
  if (!isSelf && quote.sender) {
    try {
      if (typeof resolveWhatsAppAccount === 'function' && typeof readWebSelfId === 'function') {
        const self = readWebSelfId(resolveWhatsAppAccount({ cfg, accountId }).authDir);
        if (typeof identitiesOverlap === 'function') {
          isSelf = Boolean(identitiesOverlap(quote.sender, self));
        } else if (self) {
          isSelf = Boolean(
            (quote.sender.jid && quote.sender.jid === self.jid)
            || (quote.sender.lid && quote.sender.lid === self.lid)
            || (quote.sender.e164 && quote.sender.e164 === self.e164)
          );
        }
      }
    } catch {}
  }
  return {
    ...(quote.id ? { id: String(quote.id) } : {}),
    speakerKind: isSelf ? (accountId === 'secondary' ? 'main' : accountId) : 'human',
    text,
  };
}

function amadeusReadRecentOrders(group, sender, id) {
  if (typeof amadeusTurnJournal !== 'function' || !group || !id) return;
  const humanKey = sender?.lid || sender?.e164;
  if (!humanKey) return;
  try {
    const orders = amadeusTurnJournal()?.artOrders?.(group, humanKey, id);
    if (typeof orders?.recent !== 'function') return;
    const recent = orders.recent();
    if (!Array.isArray(recent) || !recent.length) return;
    return recent
      .filter(item => item && typeof item.medium === 'string' && typeof item.status === 'string')
      .slice(0, 3)
      .map(({ medium, status }) => ({ medium, status }));
  } catch {
    return;
  }
}

function amadeusMergeGroupHistory(cfg, group, boundary, buffered, pending, excludeId) {
  const list = Array.isArray(buffered) ? [...buffered] : [];
  if (!Array.isArray(pending) || !pending.length) return list;
  const seenIds = new Set(list.map(item => item?.id).filter(Boolean));
  for (const entry of pending) {
    const id = entry?.id ? String(entry.id) : undefined;
    if (id && (id === excludeId || seenIds.has(id))) continue;
    const text = String(entry?.body ?? '').trim();
    if (!text) continue;
    const identity = entry?.senderJid ? { jid: entry.senderJid } : undefined;
    const speaker = amadeusResolveSpeakerIdentity(cfg, group, boundary, identity);
    if (id) seenIds.add(id);
    list.push({
      ...(id ? { id } : {}),
      speakerKind: speaker.speakerKind,
      ...(speaker.speakerLabel ? { speakerLabel: speaker.speakerLabel } : {}),
      text,
      ...(typeof entry?.timestamp === 'number' && Number.isFinite(entry.timestamp) ? { timestampMs: entry.timestamp } : {}),
    });
  }
  return list;
}

async function amadeusIntentRecipient(params, group, replyContext, sender, artRecipient) {
  const boundary = globalThis.__amadeusDeliveryBoundaryV2_20260930;
  const { platform, event, payload } = params.msg;
  if (!boundary?.classifyInboundIntent || !boundary.resolveInboundRoute || !boundary.groupRoundsEnabled?.(group)) return;
  if (!event?.id || !platform.senderJid || platform.fromMe || !sender || params.mentionText !== undefined) return;
  if (platform.forwarded === true || payload.forwarded === true || payload.batched === true) return;
  const admission = requireWhatsAppInboundAdmission(params.msg);
  const accountId = admission.accountId;
  if (!['secondary', 'okabe', 'mayuri'].includes(accountId)) return;
  const rawText = String(payload.commandBody ?? payload.body ?? '').trim();
  if (!rawText || rawText.startsWith('/')) return;
  const mediaKind = payload.media?.kind;
  if (mediaKind === 'audio' || String(payload.media?.type ?? '').startsWith('audio/')) return;
  const seated = boundary.stickerDuel?.turn?.(group, event.id);
  if (seated) return seated.account === accountId ? { claim: true } : { skip: true };
  const accounts = ['secondary', 'okabe', 'mayuri'].filter(id =>
    params.cfg.channels?.whatsapp?.accounts?.[id]?.enabled === true);
  if (!allGroupCompanionsIdentified(params.cfg, accounts)) return;
  const speaker = amadeusResolveSpeakerIdentity(params.cfg, group, boundary, sender);
  const contextKey = 'group:' + group;
  const timestampMs = typeof event.timestamp === 'number' && Number.isFinite(event.timestamp) ? event.timestamp : undefined;
  if (speaker.speakerKind !== 'human') {
    boundary.recordIntentContextMessage?.(contextKey, {
      id: String(event.id),
      speakerKind: speaker.speakerKind,
      ...(speaker.speakerLabel ? { speakerLabel: speaker.speakerLabel } : {}),
      text: rawText,
      ...(timestampMs !== undefined ? { timestampMs } : {}),
    });
    return;
  }
  const mentions = getMentionIdentities(params.msg, params.authDir);
  const { mentionedAccount, mentionedOther, mentionedTargets } = amadeusResolveMentionTargets(
    params.cfg,
    group,
    boundary,
    accounts,
    mentions,
    artRecipient,
  );
  const quotedMessage = amadeusExtractQuotedMessage(params.cfg, group, boundary, replyContext);
  const recentOrders = amadeusReadRecentOrders(group, sender, event.id);
  const recentMessages = amadeusMergeGroupHistory(
    params.cfg,
    group,
    boundary,
    boundary.recentIntentContextMessages?.(contextKey, String(event.id)),
    params.groupHistories?.get?.(params.groupHistoryKey),
    String(event.id),
  );
  boundary.recordIntentContextMessage?.(contextKey, {
    id: String(event.id),
    speakerKind: 'human',
    text: rawText,
    ...(timestampMs !== undefined ? { timestampMs } : {}),
  });
  const hasSticker = mediaKind === 'sticker';
  const hasImage = (mediaKind === 'image' || String(payload.media?.type ?? '').startsWith('image/')) && !hasSticker;
  const hasQuote = Boolean(replyContext?.id || params.msg.quote);
  const toActor = id => id === 'secondary' ? 'main' : id;
  const sharedActor = mentionedAccount ? toActor(mentionedAccount) : 'main';
  const input = {
    surface: 'whatsapp_group',
    actor: sharedActor,
    text: rawText,
    hasImage,
    hasSticker,
    hasQuote,
    isGroup: true,
    currentMessageId: String(event.id),
    ...(mentionedAccount ? { mentionedActor: toActor(mentionedAccount) } : {}),
    ...(mentionedOther ? { mentionedOther: true } : {}),
    ...(mentionedTargets?.length ? { mentionedTargets } : {}),
    ...(quotedMessage ? { quotedMessage } : {}),
    ...(recentMessages.length ? { recentMessages } : {}),
    ...(recentOrders?.length ? { recentOrders } : {}),
  };
  const facts = {
    surface: 'whatsapp_group',
    accountId,
    ...(mentionedAccount ? { mentionedAccount } : {}),
    ...(mentionedOther ? { mentionedOther: true } : {}),
    hasInboundMedia: hasImage || hasSticker,
    hasQuote,
    inboundVoice: false,
    duelActive: false,
    groupRoundsEnabled: true,
    stickerContinuation: boundary.resolveStickerContinuation?.(group, String(event.id), rawText, replyContext?.id ?? params.msg.quote?.id),
    latestStickerPack: boundary.latestStickerPackContinuation?.(group, String(event.id), replyContext?.id ?? params.msg.quote?.id),
  };
  let intent;
  try {
    intent = await boundary.classifyInboundIntent({
      chatJid: group,
      messageId: event.id,
      scope: 'group',
      input,
      routeFacts: facts,
    });
  } catch {
    return;
  }
  if (boundary.intentMode?.() !== 'active') return;
  if (intent?.kind === 'classified' && intent.duel?.probability >= 0.88 && intent.duel.confidence >= 0.85 &&
      intent.duel.value !== 'none' && !artRecipient) {
    const seat = amadeusDuelRecipient(params, group, sender, intent.duel.value);
    if (seat) return seat === accountId ? { claim: true } : { skip: true };
  }
  facts.stickerContinuation ??= boundary.resolveStickerContinuation?.(group, String(event.id), rawText, replyContext?.id ?? params.msg.quote?.id);
  const route = boundary.resolveInboundRoute(facts, intent);
  const recipient = route?.ownerAccount ?? route?.targetAccount ?? mentionedAccount ?? 'secondary';
  if (recipient === accountId && (!hasQuote || replyContext?.id || params.msg.quote?.id) && !payload.media && !payload.mediaList?.length &&
      !mentionedOther && (route?.kind === 'chat' || route?.kind === 'direct_art_group' || route?.kind === 'workshop_model_turn') &&
      !route?.continuation && intent?.kind === 'classified' && boundary.sharedArtwork && typeof amadeusTurnJournal === 'function' &&
      (intent.requestRelation?.value === 'revise' || intent.requestRelation?.value === 'continue' ||
       intent.toolDomain?.value === 'art' || (intent.upscale && intent.upscale.value !== 'none'))) {
    try {
      const orders = amadeusTurnJournal().artOrders(group, sender.lid || sender.e164, event.id);
      const image = orders?.scope && await boundary.sharedArtwork(group, orders.scope, rawText, {
        id: String(event.id), relation: intent.requestRelation?.value, recent: recentMessages,
        quote: replyContext?.id ?? params.msg.quote?.id,
        author: boundary.artAuthor?.(group, sender.e164, sender.lid),
      });
      if (image) {
        payload.media = image;
        payload.mediaList = [image];
      }
    } catch { /* An unavailable reference must not block clarification. */ }
  }
  if (route?.kind === 'direct_art_group' || route?.kind === 'clarify_sticker_continuation') {
    return route.ownerAccount !== accountId ? { skip: true } : { claim: true };
  }
  if (route?.kind === 'silent') {
    return { skip: true };
  }
  if (route?.kind === 'chat' && route.targetAccount) {
    return route.targetAccount !== accountId ? { skip: true } : { claim: true };
  }
}

function createWhatsAppReplyPlan(params) {
  const boundary = globalThis.__amadeusDeliveryBoundaryV2_20260930;
  if (!boundary || boundary.version !== 2) throw new Error('amadeus_delivery_boundary_unavailable');
  const sessionKey = params.route.sessionKey;
  const messageId = params.inbound.event.id;
  let typingStop;
  let voiceLease;
  const sendComposing = params.transport.sendComposing ?? params.context?.sendComposing ?? (() => Promise.resolve());
  const peers = params.transport.conversationKind === 'group' ? boundary.externalAis?.() ?? [] : [];
  let fromExternal = peers.some(peer => boundary.matchesAi(peer, String(params.transport.senderJid ?? '')));
  // External AI voice is still transcribed, but does not force a reciprocal voice reply.
  const inboundVoice = !fromExternal && params.inbound.media?.some((media) => media.kind === 'audio' || String(media.contentType ?? '').startsWith('audio/')) === true;
  let wokeExternal = peers.some(peer => params.inbound.identityMentions?.some(
    ({ platformUserId }) => boundary.matchesAi(peer, String(platformUserId))));
  const unsafeMedia = /MEDIA\s*[:：]\s*\S|\/\.openclaw\/media\/|\/var\/lib\/amadeus\/image-assets\//iu;
  const controlToken = /\[\[[^\]\r\n]+\]\]/u;
  const statusReactionController = params.statusReactionController ?? null;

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
  const companionChainByGroup = boundary.companionChain;
  const identitiesMatch = (a, b) => Boolean((a?.e164 && a.e164 === b?.e164) || (a?.lid && a.lid === b?.lid));
  const companionTurn = (() => {
    if (params.transport.conversationKind !== 'group') return;
    const chatJid = String(params.transport.chatJid ?? '');
    if (!chatJid) return;
    let sender;
    try {
      sender = resolveComparableIdentity({ jid: params.transport.senderJid }, resolveWhatsAppAccount({ cfg: params.cfg, accountId: params.route.accountId }).authDir);
    } catch { /* unknown identities cannot reset the chain */ }
    if (peers.some(peer => sender?.lid === peer.lid || sender?.e164 === peer.e164)) fromExternal = true;
    const locals = [];
    let complete = true;
    for (const entry of COMPANION_MENTIONS) {
      const { accountId } = entry;
      if (params.cfg.channels?.whatsapp?.accounts?.[accountId]?.enabled !== true) continue;
      try {
        const peer = readWebSelfId(resolveWhatsAppAccount({ cfg: params.cfg, accountId }).authDir);
        if (!peer?.lid && !peer?.e164) complete = false;
        locals.push({ ...entry, peer });
      } catch { complete = false; }
    }
    const known = fromExternal || Boolean(sender?.e164 || sender?.lid);
    const human = known && complete && !fromExternal && !locals.some(({ peer }) => identitiesMatch(sender, peer));
    if (human) {
      // All accounts see the same WhatsApp event. Reset once on receipt, even for a silent turn.
      const seen = boundary.companionHumanEvents;
      const event = params.inbound?.event?.id;
      const key = JSON.stringify([chatJid, event]);
      if (!event || !seen.has(key)) {
        companionChainByGroup.set(chatJid, 0);
        boundary.resetExternalInvitations?.(chatJid);
        if (event) seen.add(key);
        if (seen.size > 512) seen.delete(seen.values().next().value);
      }
    }
    return { chatJid, known, locals, sender, human };
  })();
  const resolveCompanionMentions = (text, members = []) => {
    if (!companionTurn) return text;
    const { chatJid, known, locals, sender } = companionTurn;
    let depth = companionChainByGroup.get(chatJid) ?? 0;
    let out = typeof boundary.resolveGroupMemberMentions === 'function'
      ? boundary.resolveGroupMemberMentions(chatJid, text) : text;
    for (const { marker, accountId, fallback } of COMPANION_MENTIONS) {
      const peer = locals.find(entry => entry.accountId === accountId)?.peer;
      const comparable = (sender?.e164 && peer?.e164) || (sender?.lid && peer?.lid);
      const allowed = comparable && !identitiesMatch(sender, peer) && params.route.accountId !== accountId
        && /^\+?[1-9]\d{6,14}$/u.test(peer.e164 ?? '');
      let used = false;
      const replace = () => {
        if (!allowed || used || depth >= MAX_COMPANION_BOT_CHAIN) return fallback;
        used = true;
        depth++;
        return '@' + peer.e164;
      };
      // Count a roster alias or raw ID just like a named invitation.
      if (peer) out = out.replace(/@\+?(\d{6,20})(?!\d)/gu, (tag, digits) =>
        '+' + digits === peer.e164 || digits + '@lid' === peer.lid ? replace() : tag);
      out = out.replace(marker, replace);
    }
    // Apply after roster substitution so a saved alias or raw number cannot bypass the guard.
    if (peers.length) {
      const resolved = boundary.resolveAiMentions(out, members,
        known && !wokeExternal && depth < MAX_COMPANION_BOT_CHAIN, chatJid, params.route.accountId);
      out = resolved.message;
      if (resolved.woke) { wokeExternal = true; depth++; }
    }
    companionChainByGroup.set(chatJid, depth);
    return out;
  };

  // A progress notice must leave the journal's final-delivery lease in 'running'.
  const progressTransport = params.transport;
  const reactions = createReactionLifecycle();
  let startedSending = false;
  let continuationAnswered = false;
  let duelOutcome;
  const turn = params.amadeusTurn;
  if (turn) params = withJournalTransport();

  const direct = params.transport.conversationKind === 'direct' && sessionKey?.includes(':direct:');
  const humanGroup = companionTurn?.human && companionTurn.chatJid === params.inbound.conversation.id;
  const nativeSource = params.inbound.context?.amadeusHabitatWhatsAppEvent;
  const transcript = params.inbound.context?.transcript;
  const artTranscript = humanGroup && inboundVoice && nativeSource?.groupJid === companionTurn.chatJid &&
    nativeSource.forwarded === false && nativeSource.fromMe === false && nativeSource.batched === false &&
    typeof transcript === 'string' ? transcript.trim() : undefined;
  const round = humanGroup && boundary.stickerDuel?.turn(companionTurn.chatJid, messageId);
  const duel = round && round.account === params.route.accountId && round.number > 0;
  const allowPack = !duel && !fromExternal && messageId && COMPANION_MENTIONS.some(peer => peer.accountId === params.route.accountId) &&
    (direct ? !params.transport.chatJid.endsWith('@g.us') : humanGroup && boundary.groupRoundsEnabled?.(companionTurn.chatJid));
  const attachment = params.inbound.media?.length === 1 ? params.inbound.media[0] : undefined;
  const preferredArtist = resolvePreferredArtist();
  const { quoteId, groupQuoteMessage, dmQuoteMessage } = readQuoteContext();
  const { artOrders, artRecentContext } = readArtContext();

  const plan = createDeliveryPlan();
  const replyPolicy = resolveWhatsAppInboundReplyPolicy({
    cfg: params.cfg, ctx: params.context,
    blockStreamingEnabled: resolveChannelStreamingBlockEnabled(params.cfg.channels?.whatsapp),
  });
  installIntentDispatch();
  configureReplyOptions(replyPolicy);
  installFinalizer();
  plan.replyResolver = params.replyResolver;
  return plan;

  function withJournalTransport() {
    const transport = params.transport;
    const dispatch = (send) => (...args) => {
      markSending();
      return send(...args);
    };
    return { ...params, transport: { ...transport, reply: dispatch(transport.reply), sendMedia: dispatch(transport.sendMedia) } };
  }

  function markSending() {
    if (!startedSending && turn?.active) {
      turn.sending();
      startedSending = true;
    }
  }

  function resolvePreferredArtist() {
    if (!humanGroup) return;
    const targets = (params.inbound.identityMentions ?? []).map(item => ({ jid: item.platformUserId }));
    if (params.amadeusQuoteSender) targets.push(params.amadeusQuoteSender);
    for (const target of targets) {
      try {
        const identity = resolveComparableIdentity(target, resolveWhatsAppAccount({ cfg: params.cfg, accountId: params.route.accountId }).authDir);
        const peer = companionTurn.locals.find(entry => identitiesMatch(identity, entry.peer));
        if (peer) return peer.accountId === 'secondary' ? 'main' : peer.accountId;
      } catch { /* Only verified account identifiers can select a preferred artist. */ }
    }
  }

  function resolveGroupSpeaker(identity) {
    if (!identity || !companionTurn) return { speakerKind: 'human' };
    let comparable = identity;
    if (typeof identity === 'string') {
      try {
        comparable = resolveComparableIdentity({ jid: identity }, resolveWhatsAppAccount({ cfg: params.cfg, accountId: params.route.accountId }).authDir);
      } catch {
        comparable = { jid: identity };
      }
    } else if (!identity.lid && !identity.e164 && identity.jid) {
      try {
        comparable = resolveComparableIdentity(identity, resolveWhatsAppAccount({ cfg: params.cfg, accountId: params.route.accountId }).authDir);
      } catch {}
    }
    const local = companionTurn.locals.find(entry => identitiesMatch(comparable, entry.peer));
    if (local) return { speakerKind: local.accountId === 'secondary' ? 'main' : local.accountId, accountId: local.accountId };
    const candidates = typeof identity === 'string'
      ? [identity, comparable?.lid, comparable?.e164]
      : [identity.jid, identity.lid, identity.e164, comparable?.lid, comparable?.e164];
    const ai = peers.find(peer => candidates.some(v =>
      typeof v === 'string' && v && ((typeof boundary.matchesAi === 'function' && boundary.matchesAi(peer, v)) || v === peer.lid || v === peer.e164)));
    if (ai) return { speakerKind: 'external_ai', ...(ai.name ? { speakerLabel: ai.name } : {}) };
    return { speakerKind: 'human' };
  }

  function readQuoteContext() {
    const quoteBody = String(params.amadeusQuoteBody ?? params.inbound?.supplemental?.quote?.body ?? '').trim();
    const quoteId = params.amadeusQuoteId ?? params.inbound?.supplemental?.quote?.id;
    const groupQuoteMessage = humanGroup && quoteBody ? groupQuote(quoteId, quoteBody) : undefined;
    const dmQuoteMessage = direct && quoteBody ? directQuote(quoteId, quoteBody) : undefined;
    return { quoteId, groupQuoteMessage, dmQuoteMessage };
  }

  function groupQuote(quoteId, quoteBody) {
    const speaker = resolveGroupSpeaker(params.amadeusQuoteSender);
    return {
      ...(quoteId ? { id: String(quoteId) } : {}),
      speakerKind: speaker.speakerKind,
      ...(speaker.speakerLabel ? { speakerLabel: speaker.speakerLabel } : {}),
      text: quoteBody,
    };
  }

  function directQuote(quoteId, quoteBody) {
    let isSelf = false;
    if (params.amadeusQuoteSender) {
      try {
        const authDir = resolveWhatsAppAccount({ cfg: params.cfg, accountId: params.route.accountId }).authDir;
        const self = readWebSelfId(authDir);
        const senderIdentity = resolveComparableIdentity(params.amadeusQuoteSender, authDir);
        isSelf = identitiesMatch(senderIdentity, self) || Boolean(self?.jid && params.amadeusQuoteSender.jid === self.jid);
      } catch {}
    }
    return {
      ...(quoteId ? { id: String(quoteId) } : {}),
      speakerKind: isSelf ? (params.route.accountId === 'secondary' ? 'main' : params.route.accountId) : 'human',
      text: quoteBody,
    };
  }

  function readArtContext() {
    const artOrders = humanGroup && messageId && boundary.groupRoundsEnabled?.(companionTurn.chatJid)
      ? (typeof amadeusTurnJournal === 'function' ? amadeusTurnJournal().artOrders?.(
          companionTurn.chatJid, companionTurn.sender.lid || companionTurn.sender.e164, messageId,
        ) : undefined)
      : undefined;
    const groupRecentMessages = humanGroup
      ? (boundary.recentIntentContextMessages?.('group:' + companionTurn.chatJid, messageId) ?? [])
      : [];
    const artRecentContext = humanGroup && typeof boundary.buildMayuriReferenceContext === 'function'
      ? boundary.buildMayuriReferenceContext({
          ...(messageId ? { currentMessageId: String(messageId) } : {}),
          ...(groupQuoteMessage ? { quotedMessage: groupQuoteMessage } : {}),
          recentMessages: groupRecentMessages,
        })
      : undefined;
    return { artOrders, artRecentContext };
  }

  // The installer reads the explicit port keys from this object.

  function createDeliveryPlan() {
    return boundary.createWhatsAppPlan({
      preferredArtist,
      artQuoteId: humanGroup ? quoteId : undefined,
      artAuthor: artOrders ? boundary.artAuthor?.(companionTurn.chatJid, companionTurn.sender.e164, companionTurn.sender.lid) : undefined,
      artOrders,
      artRequest: humanGroup && !inboundVoice ? params.inbound.message?.rawBody?.trim() : undefined,
      artTranscript,
      artRecentContext: artRecentContext?.length ? artRecentContext : undefined,
      inboundTimestampMs: params.inbound.event?.timestamp,
      inboundSticker: (direct || humanGroup) && attachment?.kind === 'sticker' ? attachment.path : undefined,
      sendStickerPack: allowPack ? async pack => receipt(await params.transport.sendMedia(
        { amadeusStickerPack: pack }, packOptions(params.route.accountId, pack))) : undefined,
      sendSavedSticker: (direct || humanGroup) && COMPANION_MENTIONS.some(peer => peer.accountId === params.route.accountId)
        ? async (bytes, batch) => receipt(await params.transport.sendMedia(stickerPayload(bytes), stickerOptions(params.route.accountId, batch)))
        : undefined,
      deferAnimation: (job) => { if (turn) turn.animation = job; },
      checkpoint: (envelope, intent, video, delegatedVideo) => {
        const { accountId, agentId } = params.route;
        const { conversationId, conversationKind, chatJid, senderJid, recipientJid } = params.transport;
        turn?.checkpoint({
          route: { accountId, agentId, sessionKey },
          address: { conversationId, conversationKind, chatJid, senderJid, recipientJid },
          inbound: { event: { id: messageId }, conversation: { id: conversationId } },
          envelope, video, delegatedVideo,
        }, intent);
      },
      delivered: () => turn?.delivered(),
      sessionKey, messageId, inboundVoice,
      sendSticker: direct || params.route.accountId === 'mayuri'
        ? (bytes, caption) => amadeusStickerDelivery(params.transport.chatJid, bytes, duel ? undefined : caption,
            async options => receipt(await params.transport.sendMedia(stickerPayload(bytes), { ...stickerOptions('mayuri'), ...options })),
            async (text, messageId) => receipt(await params.transport.reply(text, { messageId })))
        : undefined,
      openMayuri,
      referenceImages: (params.inbound.media ?? [])
        .filter(item => item.kind === 'image' || String(item.contentType ?? '').startsWith('image/'))
        .map(item => item.path).filter(path => typeof path === 'string' && path.startsWith('/')).slice(0, 5),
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
      beginImageStatus: reactions.beginImageStatus,
      endImageStatus: reactions.endImageStatus,
      sendText,
      sendVoice: async ({ audio, mimeType, waveform }) => {
        const native = await prepareWhatsAppOutboundMedia({ buffer: audio, contentType: mimeType, fileName: mimeType.startsWith('audio/ogg') ? 'kurisu.ogg' : 'kurisu.mp3' });
        return receipt(await params.transport.sendMedia({ audio: native.buffer, ptt: true, mimetype: native.mimetype, ...(waveform ? { waveform } : {}) }, quote()));
      },
      sendVideo: async (asset, caption) => receipt(await params.transport.sendMedia({ video: asset.bytes, mimetype: 'video/mp4', gifPlayback: asset.gifPlayback ?? true, ...(caption ? { caption: await prepareMentions(caption) } : {}) }, quote())),
      sendImage: async (asset, caption, batch) => receipt(await params.transport.sendMedia({ image: asset.bytes, mimetype: asset.mimeType, ...(caption ? { caption: await prepareMentions(caption) } : {}) }, batch && humanGroup ? handoffOptions(params.route.accountId)() : quote())),
      // Image MIME cannot affect this payload: no image key/optimizer or fallback.
      sendDocument: async (asset) => receipt(await params.transport.sendMedia({ document: asset.bytes, mimetype: asset.mimeType, fileName: asset.fileName }, quote())),
      sendReaction: (emoji) => reactions.sendReaction(emoji),
    });
  }

  // Replies can themselves count as mentions on another WhatsApp deployment.
  function quote(messageText = '') {
    return fromExternal ? {} : buildQuotedMessageOptions({
      messageId, remoteJid: params.transport.chatJid, fromMe: false,
      participant: params.transport.senderJid, messageText,
    });
  }

  function receipt(result) {
    if (!result?.providerAccepted) throw new Error('whatsapp_provider_not_accepted');
    const id = listWhatsAppSendResultMessageIds(result)[0];
    return id ? { messageId: id } : {};
  }

  // Reserve before relay. A peer can observe the stanza before the sender gets its receipt.
  function handoffOptions(account) {
    return () => ({
      ...quote(),
      messageId: amadeusTurnJournal().registerHandoff(params.transport.chatJid, account),
    });
  }

  async function prepareMentions(text) {
    if (unsafeMedia.test(text)) throw Error('whatsapp_media_text_rejected');
    const members = peers.length && text.includes('@')
      ? await boundary.groupAis(peers, params.route.accountId, params.transport.chatJid) : peers;
    return resolveCompanionMentions(text, members);
  }

  async function sendText(text, progress = false, theater, purpose) {
    const handoff = purpose === 'art_handoff' && humanGroup;
    const options = handoff ? handoffOptions(params.route.accountId) : quote();
    const transport = progress ? progressTransport : params.transport;
    if (controlToken.test(text)) throw new Error('whatsapp_protocol_text_rejected');
    text = await prepareMentions(text);
    const chunks = markdownToWhatsAppChunks(
      text,
      params.maxMediaTextChunkLimit ?? resolveTextChunkLimit(params.cfg, 'whatsapp'),
      resolveMarkdownTableMode$1({ cfg: params.cfg, channel: 'whatsapp', accountId: params.route.accountId }),
      resolveChunkMode(params.cfg, 'whatsapp', params.route.accountId),
    );
    let sent;
    if (progress && theater && chunks.length === 1 && !text.includes('@')) {
      const render = body => {
        const intro = [theater.ack === '' ? '' : chunks[0], theater.receiptNote].filter(Boolean).join(' ');
        return intro ? intro + '\n\n' + body : body;
      };
      const wrapped = transport.conversationKind === 'direct' && params.route.agentId === 'main' &&
        boundary.wrappedReceiptEdit?.(sessionKey, params.route.accountId) === true;
      sent = receipt(await transport.reply(render(theater.first), options, edit => {
        void theater.play(line => edit(render(line), wrapped));
      }));
    } else for (const chunk of chunks) sent = receipt(await transport.reply(chunk, options));
    if (!sent) throw new Error('whatsapp_text_not_sent');
    return sent;
  }

  function animatedSticker(bytes) {
    return bytes.length >= 30 && bytes.toString('latin1', 12, 16) === 'VP8X' && (bytes[20] & 2) !== 0;
  }

  function stickerPayload(bytes) {
    return {
      sticker: bytes, mimetype: 'image/webp',
      ...(animatedSticker(bytes) ? { isAnimated: true, width: 512, height: 512 } : {}),
    };
  }

  function stickerOptions(account, batch = false) {
    return duel || (batch && humanGroup)
      ? { messageId: amadeusTurnJournal().registerHandoff(companionTurn.chatJid, account) }
      : {};
  }

  function packOptions(account, pack) {
    const options = quote(params.inbound.message?.rawBody?.trim().slice(0, 256) || '[图片]');
    if (options?.quoted?.key?.id !== messageId || options.quoted.key.remoteJid !== params.transport.chatJid)
      throw Error('invalid_pack_reply');
    const id = pack.stickerPackId;
    // Reserve the actual pack stanza before relay so no companion answers it.
    if (humanGroup) amadeusTurnJournal().registerHandoff(companionTurn.chatJid, account, id);
    markSending();
    return { ...options, messageId: id };
  }

  async function openMayuri(purpose) {
    const sticker = purpose === 'sticker';
    const animation = purpose === 'animation';
    if (!['secondary', 'okabe'].includes(params.route.accountId)) return;
    const group = companionTurn?.chatJid;
    const participant = params.transport.senderJid;
    if (!companionTurn?.human || !group || group !== params.inbound.conversation.id ||
        !participant || !messageId ||
        (!purpose && (params.inbound.mentions?.wasMentioned || params.inbound.identityMentions?.length)) ||
        !companionTurn.locals.some(entry => entry.accountId === 'mayuri')) return;
    const { getActiveWebListener } = await import('./light-runtime-api.js');
    const listener = () => getActiveWebListener('mayuri');
    const ready = listener();
    if (!ready || (sticker && !ready.sendSticker) || (animation && !ready.sendAnimation)) return;
    await ready.assertSendReady(group);
    return {
      online: () => Boolean(listener()),
      sendArtistText: ready.sendArtworkIntro ? async text => {
        const sender = listener();
        if (!sender || unsafeMedia.test(text) || controlToken.test(text)) throw Error('invalid_artist_text');
        markSending();
        return receipt(await sender.sendArtworkIntro(group, text, handoffOptions('mayuri'), () => {}));
      } : undefined,
      sendIntro: ready.sendArtworkIntro ? async (text, theater) => {
        const sender = listener();
        if (!sender) throw Error('artist_offline');
        if (unsafeMedia.test(text)) throw Error('whatsapp_media_text_rejected');
        if (controlToken.test(text)) throw Error('whatsapp_protocol_text_rejected');
        if (!theater) return receipt(await sender.sendArtworkIntro(group, text, handoffOptions('mayuri'), () => {}));
        const render = body => text + '\n\n' + body;
        return receipt(await sender.sendArtworkIntro(group, render(theater.first), handoffOptions('mayuri'), edit => {
          void theater.play(line => edit(render(line)));
        }));
      } : undefined,
      react: emoji => listener()?.sendReaction(group, messageId, emoji, false, participant),
      sendVideo: animation ? async asset => {
        const sender = listener();
        if (!sender?.sendAnimation) throw Error('animation_delegate_unavailable');
        markSending();
        return receipt(await sender.sendAnimation(group, asset.bytes, quote(), asset.gifPlayback));
      } : undefined,
      sendStickerPack: sticker && allowPack && ready.sendGroupStickerPack ? async pack => {
        const sender = listener();
        if (!sender?.sendGroupStickerPack) throw Error('sticker_delegate_unavailable');
        return receipt(await sender.sendGroupStickerPack(group, pack, packOptions('mayuri', pack)));
      } : undefined,
      sendSticker: sticker ? async (bytes, caption) => {
        const sender = listener();
        if (!sender) return;
        markSending();
        return amadeusStickerDelivery(group, bytes, duel || unsafeMedia.test(caption) ? undefined : caption,
          async options => receipt(await sender.sendSticker(group, bytes, { ...stickerOptions('mayuri'), ...options }, animatedSticker(bytes))),
          async (text, id) => receipt(await sender.sendStickerCaption(group, text, id)));
      } : undefined,
      sendImage: async (asset, caption, batch) => {
        if (animation) throw Error('animation_delegate_image_rejected');
        if (sticker) throw Error('sticker_delegate_image_rejected');
        const prepared = await prepareWhatsAppOutboundMedia({ buffer: asset.bytes, contentType: asset.mimeType });
        const sender = listener();
        if (!sender) return;
        markSending();
        if (batch) return receipt(await sender.sendArtworkImage(group, prepared.buffer, prepared.contentType ?? asset.mimeType,
          unsafeMedia.test(caption) ? '' : caption ?? '', handoffOptions('mayuri')()));
        return receipt(await sender.sendMessage(group, unsafeMedia.test(caption) ? '' : caption ?? '', prepared.buffer, prepared.contentType ?? asset.mimeType, {
          accountId: 'mayuri',
          quotedMessageKey: { id: messageId, remoteJid: group, fromMe: false, participant, messageText: '' },
        }));
      },
    };
  }

  function resolveGroupMentions() {
    if (!humanGroup) return { mentionedOther: false };
    const targets = [];
    const seen = new Set();
    let nativeMention;
    for (const item of params.inbound.identityMentions ?? []) {
      const resolved = resolveGroupSpeaker(item?.platformUserId);
      if (resolved.accountId) {
        if (!nativeMention) nativeMention = resolved.accountId;
        const key = 'bot:' + resolved.speakerKind;
        if (!seen.has(key)) {
          seen.add(key);
          targets.push({ kind: resolved.speakerKind, actor: resolved.speakerKind });
        }
      } else if (resolved.speakerKind === 'external_ai') {
        const key = 'ai:' + (resolved.speakerLabel ?? '');
        if (!seen.has(key)) {
          seen.add(key);
          targets.push({ kind: 'external_ai', ...(resolved.speakerLabel ? { label: resolved.speakerLabel } : {}) });
        }
      } else if (!seen.has('human')) {
        seen.add('human');
        targets.push({ kind: 'human' });
      }
    }
    return {
      ...(nativeMention ? { nativeMention } : {}),
      mentionedOther: Boolean((params.inbound.identityMentions?.length ?? 0) > 0 && !nativeMention),
      ...(targets.length ? { mentionedTargets: targets } : {}),
    };
  }

  function readIntentFacts() {
    const isLabAccount = ['secondary', 'okabe', 'mayuri'].includes(params.route.accountId);
    const groupMentions = resolveGroupMentions();
    const nativeMentionAccount = groupMentions.nativeMention;
    const intentMentionedOther = groupMentions.mentionedOther;
    const intentMentionedAccount = nativeMentionAccount || (params.route.accountId === 'mayuri' && preferredArtist === 'mayuri' ? 'mayuri' : undefined);
    const intentHasMedia = Boolean(
      (params.inbound.media ?? []).some(item => item.kind === 'image' || item.kind === 'sticker' || String(item.contentType ?? '').startsWith('image/')),
    );
    const intentHasQuote = Boolean(quoteId);
    const intentScope = direct ? params.route.accountId : humanGroup ? 'group' : undefined;
    const intentRouteFacts = isLabAccount && (direct || humanGroup) ? {
      surface: direct ? 'whatsapp_dm' : 'whatsapp_group',
      accountId: params.route.accountId,
      ...(intentMentionedAccount ? { mentionedAccount: intentMentionedAccount } : {}),
      ...(intentMentionedOther ? { mentionedOther: true } : {}),
      hasInboundMedia: intentHasMedia,
      hasQuote: intentHasQuote,
      inboundVoice,
      duelActive: Boolean(duel),
      groupRoundsEnabled: humanGroup ? Boolean(boundary.groupRoundsEnabled?.(companionTurn.chatJid)) : false,
      stickerContinuation: humanGroup && messageId && !fromExternal
        ? boundary.resolveStickerContinuation?.(
            companionTurn.chatJid, String(messageId), artTranscript ?? params.inbound.message?.rawBody?.trim() ?? '', quoteId,
          )
        : undefined,
      latestStickerPack: humanGroup && messageId && !fromExternal
        ? boundary.latestStickerPackContinuation?.(companionTurn.chatJid, String(messageId), quoteId)
        : undefined,
    } : undefined;
    return { groupMentions, intentMentionedOther, intentMentionedAccount, intentHasQuote, intentScope, intentRouteFacts };
  }

  function mayuriWorkshopEligible() {
    return Boolean(
      humanGroup && !duel && messageId && params.route.accountId === 'mayuri'
      && boundary.intentMode?.() === 'active'
      && boundary.groupRoundsEnabled?.(companionTurn.chatJid)
      && (inboundVoice ? artTranscript?.trim() : params.inbound.message?.rawBody?.trim()),
    );
  }

  function bindCachedIntent(intentScope, intentRouteFacts) {
    const cachedIntent = intentScope && messageId
      ? boundary.peekInboundIntent?.(String(params.transport.chatJid ?? ''), messageId, intentScope)
      : undefined;
    const resolvedIntentRoute = cachedIntent && intentRouteFacts && boundary.resolveInboundRoute
      ? boundary.resolveInboundRoute(intentRouteFacts, cachedIntent)
      : undefined;
    const workshopEligible = mayuriWorkshopEligible();
    boundary.bindTurnIntent?.(sessionKey, cachedIntent && resolvedIntentRoute && messageId
      ? {
          messageId,
          intent: cachedIntent,
          route: resolvedIntentRoute,
          ...(params.route.accountId === 'mayuri' ? { workshopHandoff: workshopEligible && resolvedIntentRoute.kind === 'chat' } : {}),
        }
      : workshopEligible
        ? { messageId, intent: { kind: 'skipped', reason: 'deterministic' }, route: { kind: 'chat' }, workshopHandoff: true }
        : undefined);
    return resolvedIntentRoute;
  }

  function recordVoiceContext(key, text) {
    const voiceTs = typeof params.inbound?.event?.timestamp === 'number' && Number.isFinite(params.inbound.event.timestamp)
      ? params.inbound.event.timestamp : undefined;
    if (key) boundary.recordIntentContextMessage?.(key, {
      ...(messageId ? { id: String(messageId) } : {}),
      speakerKind: 'human',
      text,
      ...(voiceTs !== undefined ? { timestampMs: voiceTs } : {}),
    });
  }

  function recentVoiceOrders() {
    if (typeof artOrders?.recent !== 'function') return undefined;
    try {
      const items = artOrders.recent();
      return Array.isArray(items) && items.length
        ? items.filter(item => item && typeof item.medium === 'string' && typeof item.status === 'string')
            .slice(0, 3)
            .map(({ medium, status }) => ({ medium, status }))
        : undefined;
    } catch { return undefined; }
  }

  function classifyGroupVoice(facts) {
    const { groupMentions, intentMentionedAccount, intentMentionedOther, intentHasQuote, intentRouteFacts } = facts;
    const voiceContextKey = 'group:' + companionTurn.chatJid;
    const voiceRecentMessages = boundary.recentIntentContextMessages?.(voiceContextKey, messageId) ?? [];
    recordVoiceContext(voiceContextKey, artTranscript);
    const voiceRecentOrders = recentVoiceOrders();
    const voiceActor = intentMentionedAccount ? (intentMentionedAccount === 'secondary' ? 'main' : intentMentionedAccount) : 'main';
    return boundary.classifyInboundIntent({
      chatJid: companionTurn.chatJid,
      messageId,
      scope: 'group:asr',
      input: {
        surface: 'whatsapp_group',
        actor: voiceActor,
        text: artTranscript,
        hasImage: false,
        hasSticker: false,
        hasQuote: intentHasQuote,
        isGroup: true,
        ...(messageId ? { currentMessageId: String(messageId) } : {}),
        ...(intentMentionedAccount ? { mentionedActor: intentMentionedAccount === 'secondary' ? 'main' : intentMentionedAccount } : {}),
        ...(intentMentionedOther ? { mentionedOther: true } : {}),
        ...(groupMentions.mentionedTargets?.length ? { mentionedTargets: groupMentions.mentionedTargets } : {}),
        ...(groupQuoteMessage ? { quotedMessage: groupQuoteMessage } : {}),
        ...(voiceRecentMessages.length ? { recentMessages: voiceRecentMessages } : {}),
        ...(voiceRecentOrders?.length ? { recentOrders: voiceRecentOrders } : {}),
      },
      routeFacts: intentRouteFacts,
    });
  }

  function classifyDirectVoice(dmVoiceTranscript, facts) {
    const { intentHasQuote, intentRouteFacts } = facts;
    const dmTarget = String(params.inbound.conversation?.id || params.transport.chatJid || '');
    const dmContextKey = dmTarget ? 'dm:' + params.route.accountId + ':' + dmTarget : '';
    const dmRecentMessages = dmContextKey
      ? (boundary.recentIntentContextMessages?.(dmContextKey, messageId) ?? [])
      : [];
    recordVoiceContext(dmContextKey, dmVoiceTranscript);
    const dmActor = params.route.accountId === 'secondary' ? 'main' : params.route.accountId;
    return boundary.classifyInboundIntent({
      chatJid: String(params.transport.chatJid ?? ''),
      messageId,
      scope: `${params.route.accountId}:asr`,
      input: {
        surface: 'whatsapp_dm',
        actor: dmActor,
        text: dmVoiceTranscript,
        hasImage: false,
        hasSticker: false,
        hasQuote: intentHasQuote,
        isGroup: false,
        ...(messageId ? { currentMessageId: String(messageId) } : {}),
        ...(dmQuoteMessage ? { quotedMessage: dmQuoteMessage } : {}),
        ...(dmRecentMessages.length ? { recentMessages: dmRecentMessages } : {}),
      },
      routeFacts: intentRouteFacts,
    });
  }

  function bindVoiceIntent(intentRouteFacts, voiceIntent) {
    const voiceRoute = boundary.resolveInboundRoute(intentRouteFacts, voiceIntent);
    boundary.bindTurnIntent?.(sessionKey, {
      messageId,
      intent: voiceIntent,
      route: voiceRoute,
      ...(params.route.accountId === 'mayuri' ? { workshopHandoff: mayuriWorkshopEligible() && voiceRoute.kind === 'chat' } : {}),
    });
    return voiceRoute;
  }

  function resolveDispatchOptions(facts) {
    const { intentScope, intentRouteFacts } = facts;
    const intentMode = boundary.intentMode?.() ?? 'off';
    const resolvedIntentRoute = bindCachedIntent(intentScope, intentRouteFacts);
    const canDirectArt = intentMode === 'active'
      && humanGroup
      && intentRouteFacts?.groupRoundsEnabled === true
      && !duel
      && Boolean(boundary.prepareDirectArt);
    const clarifyStickerContinuation = intentMode === 'active'
      && resolvedIntentRoute?.kind === 'clarify_sticker_continuation'
      && resolvedIntentRoute.ownerAccount === params.route.accountId;
    const directTextArt = canDirectArt
      && resolvedIntentRoute?.kind === 'direct_art_group'
      && resolvedIntentRoute.ownerAccount === params.route.accountId;
    const directVoiceArt = canDirectArt
      && inboundVoice
      && Boolean(artTranscript)
      && typeof params.dispatchReplyFromConfig === 'function'
      && Boolean(boundary.classifyInboundIntent)
      && Boolean(boundary.resolveInboundRoute);
    const dmVoiceTranscript = direct && inboundVoice && typeof transcript === 'string' ? transcript.trim() : undefined;
    const classifyDmVoice = intentMode !== 'off'
      && Boolean(dmVoiceTranscript)
      && Boolean(intentRouteFacts)
      && Boolean(messageId)
      && typeof params.dispatchReplyFromConfig === 'function'
      && Boolean(boundary.classifyInboundIntent)
      && Boolean(boundary.resolveInboundRoute);
    if (humanGroup && artTranscript && !directVoiceArt) {
      recordVoiceContext('group:' + companionTurn.chatJid, artTranscript);
    }
    const singleDuelPlay = duel && round.sticker && turn?.active && !inboundVoice &&
      attachment?.kind === 'sticker' && attachment.path && nativeSource?.groupJid === companionTurn.chatJid &&
      nativeSource.senderJid === params.transport.senderJid && nativeSource.fromMe === false &&
      nativeSource.forwarded === false && nativeSource.batched === false && typeof plan.playDuelSticker === 'function';
    return { singleDuelPlay, clarifyStickerContinuation, directTextArt, directVoiceArt, classifyDmVoice, dmVoiceTranscript, resolvedIntentRoute };
  }

  function installIntentDispatch() {
    const facts = readIntentFacts();
    const { intentRouteFacts } = facts;
    const {
      singleDuelPlay, clarifyStickerContinuation, directTextArt, directVoiceArt,
      classifyDmVoice, dmVoiceTranscript, resolvedIntentRoute,
    } = resolveDispatchOptions(facts);
    if (!(singleDuelPlay || clarifyStickerContinuation || directTextArt || directVoiceArt || classifyDmVoice)) return;

    const fallbackDispatch = params.dispatchReplyFromConfig;
    plan.dispatchReplyFromConfig = async (dispatchParams) => {
      if (singleDuelPlay) {
        duelOutcome = await plan.playDuelSticker(() => turn.active);
        // Only an empty album needs the existing creative workflow. Never dispatch
        // another agent turn after an uncertain provider receipt or a stopped game.
        if (duelOutcome !== 'empty') return { queuedFinal: false, counts: { tool: 0, block: 0, final: 0 } };
      }
      if (clarifyStickerContinuation) return clarifyContinuation();
      let targetRoute = directTextArt ? resolvedIntentRoute : undefined;
      if (!targetRoute && directVoiceArt && intentRouteFacts) {
        try {
          const voiceIntent = await classifyGroupVoice(facts);
          const voiceRoute = bindVoiceIntent(intentRouteFacts, voiceIntent);
          if (voiceRoute?.kind === 'clarify_sticker_continuation' && voiceRoute.ownerAccount === params.route.accountId) {
            return clarifyContinuation();
          }
          if (voiceRoute?.kind === 'direct_art_group' && voiceRoute.ownerAccount === params.route.accountId) {
            targetRoute = voiceRoute;
          }
        } catch {}
      } else if (classifyDmVoice && intentRouteFacts) {
        try {
          const voiceIntent = await classifyDirectVoice(dmVoiceTranscript, facts);
          bindVoiceIntent(intentRouteFacts, voiceIntent);
        } catch {}
      }
      if (targetRoute) {
        const directRunId = 'jev-art-' + process.getBuiltinModule('node:crypto').randomUUID();
        dispatchParams.replyOptions?.onAgentRunStart?.(directRunId);
        const prepared = await boundary.prepareDirectArt(directRunId, sessionKey, targetRoute);
        if (prepared) {
          await (targetRoute.ownerAccount === 'mayuri' ? reactions.beginImageStatus('🎨') : reactions.clearImageStatus()).catch(() => undefined);
          return { queuedFinal: false, counts: { tool: 1, block: 0, final: 0 } };
        }
        if (targetRoute.continuation) return { queuedFinal: false, counts: { tool: 0, block: 0, final: 0 } };
      }
      if (typeof fallbackDispatch === 'function') return fallbackDispatch(dispatchParams);
      return { queuedFinal: false, counts: { tool: 0, block: 0, final: 0 } };
    };
  }

  async function clarifyContinuation() {
    await sendText('你想接着做哪一套贴纸？可以引用那套作品，再说一次想怎么做。');
    continuationAnswered = true;
    turn?.delivered();
    return { queuedFinal: false, counts: { tool: 0, block: 0, final: 0 } };
  }

  function createReactionLifecycle() {
    const directReaction = (emoji) => sendReactionWhatsApp(params.transport.chatJid, messageId, emoji, {
      cfg: params.cfg, accountId: params.route.accountId, fromMe: false,
      ...(String(params.transport.chatJid ?? '').endsWith('@g.us') && params.transport.senderJid ? { participant: params.transport.senderJid } : {}),
    });
    let imageStatusPending = false;
    let imageStatusTerminal = false;
    let imageStatusStart;
    let contextualEmoji;
    let statusFinal;
    let settleContextual;
    const contextualSettled = new Promise((resolve) => { settleContextual = resolve; });

    const startImageStatus = async (emoji) => {
      imageStatusPending = true;
      imageStatusTerminal = false;
      if (imageStatusStart) return imageStatusStart;
      statusReactionController?.cancelPending();
      imageStatusStart = emoji === null
        ? (statusReactionController?.clear?.() ?? Promise.resolve())
        : statusReactionController?.finishWithContextual
          ? statusReactionController.finishWithContextual(emoji)
          : directReaction(emoji);
      statusFinal = imageStatusStart.catch(() => undefined);
      await imageStatusStart;
    };
    const beginImageStatus = (emoji = '🎨') => startImageStatus(emoji === '' ? null : emoji);
    const clearImageStatus = () => startImageStatus(null);
    const endImageStatus = async (emoji) => {
      imageStatusPending = false;
      imageStatusTerminal = true;
      statusReactionController?.cancelPending();
      const write = Promise.resolve(imageStatusStart).catch(() => undefined).then(() => directReaction(emoji));
      statusFinal = write.catch(() => undefined);
      await write;
    };

    // Contextual reply reaction. With staged status reactions it becomes the
    // controller's terminal state (ordered after every queued stage, no
    // ✅/👀 restore); without them it is one direct native reaction.
    const sendReaction = (emoji) => {
      if (imageStatusPending || imageStatusTerminal) return Promise.resolve();
      if (!statusReactionController?.finishWithContextual) return directReaction(emoji);
      // Finalize already settled the stages: land strictly after it.
      if (statusFinal) return statusFinal.then(() => directReaction(emoji));
      contextualEmoji = emoji;
      return contextualSettled;
    };

    function settleStatus({ delivered, duelWithoutReply, terminal, fallback }) {
      if (statusReactionController && (imageStatusPending || imageStatusTerminal)) {
        statusReactionController.cancelPending();
        statusFinal = imageStatusPending ? Promise.resolve(imageStatusStart).catch(() => undefined) : (statusFinal ?? Promise.resolve());
        void statusFinal.then(() => settleContextual());
      } else if (statusReactionController) {
        // ❌ only for a failed run, or when nothing at all reached the user (not even the fallback).
        const settle = (fallbackSent) => {
          const outcome = duelWithoutReply || terminal === 'failed' || (terminal !== 'completed' && !delivered) || (!delivered && !fallbackSent) ? 'error' : 'done';
          return contextualEmoji && outcome === 'done' && statusReactionController.finishWithContextual
            ? statusReactionController.finishWithContextual(contextualEmoji)
            : finalizeWhatsAppStatusReaction({ controller: statusReactionController, outcome });
        };
        statusFinal = (fallback ? fallback.then(settle) : settle(true)).catch(() => undefined);
        void statusFinal.then(() => settleContextual());
      }
    }

    return {
      beginImageStatus, clearImageStatus, endImageStatus, sendReaction, settleStatus,
      imageActive: () => imageStatusPending || imageStatusTerminal,
    };
  }

  function configureReplyOptions(replyPolicy) {
    plan.afterRecord = () => { if (statusReactionController && !reactions.imageActive()) statusReactionController.setThinking(); };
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
        // so users only see 👀→🧠 and never the tool emoji (🔎/🌐/🛠️).
        allowToolLifecycleWhenProgressHidden: true,
        onToolStart: async (payload) => { if (!reactions.imageActive() && payload.name?.trim()) await statusReactionController.setTool(payload.name.trim()); return false; },
        onCompactionStart: async () => { if (!reactions.imageActive()) await statusReactionController.setCompacting(); return false; },
        onCompactionEnd: async () => { if (!reactions.imageActive()) { statusReactionController.cancelPending(); await statusReactionController.setThinking(); } return false; },
      } : {}),
    };
  }

  function installFinalizer() {
    // A user-visible WhatsApp turn never ends in silence: when the run queued no reply, say so in text.
    const SILENT_TURN_TEXT = '……刚才没接上话，你再说一遍？';
    const FAILED_TURN_TEXT = '……Amadeus 刚才发生了一点同步波动，这次没能顺利传回。你稍后再试一次？';
    const settleNativeStatus = plan.finalize;
    plan.finalize = (dispatchResult) => {
      const delivered = settleNativeStatus(dispatchResult) || continuationAnswered || duelOutcome === 'sent';
      const duelWithoutReply = duelOutcome === 'failed' || duelOutcome === 'stale';
      const terminal = readAgentRunTerminalOutcome(dispatchResult);
      // NO_REPLY / an empty completion is not a successful ending for a user turn: answer in text instead.
      const fallback = delivered || startedSending || duelWithoutReply
        ? null
        : sendText(terminal === 'completed' ? SILENT_TURN_TEXT : FAILED_TURN_TEXT).then(() => true, () => false);
      const visible = delivered || fallback !== null;
      reactions.settleStatus({ delivered, duelWithoutReply, terminal, fallback });
      if (params.shouldClearGroupHistory) params.groupHistories.set(params.groupHistoryKey, []);
      return visible;
    };
  }
}

async function amadeusStickerDelivery(group, bytes, caption, sendSticker, sendText) {
  if (!caption) return sendSticker({});
  const journal = amadeusTurnJournal();
  let pair;
  try { pair = journal.registerSticker(group, bytes); }
  catch { return sendSticker({}); }
  try {
    const sent = await sendSticker({ messageId: pair.sticker });
    if (sent?.messageId !== pair.sticker) return sent;
    try {
      const line = await sendText(caption, pair.line);
      if (line?.messageId === pair.line) pair.finish(caption);
    } catch { console.warn('AMADEUS_STICKER_CAPTION=unconfirmed'); }
    return sent;
  } finally {
    pair.finish();
  }
}

// OpenClaw owns inbound adoption and interrupted inference. The journal only
// replays typed replies that crossed direct dispatch but never entered WhatsApp.
function amadeusTurnJournal() {
  if (globalThis.__amadeusTurnJournal) return globalThis.__amadeusTurnJournal;
  const { DatabaseSync } = process.getBuiltinModule('node:sqlite');
  const file = process.getBuiltinModule('node:path').join(process.env.OPENCLAW_STATE_DIR, 'state', 'wa-restart.sqlite');
  const db = new DatabaseSync(file, { timeout: 3000 });
  process.getBuiltinModule('node:fs').chmodSync(file, 0o600);
  const owner = process.getBuiltinModule('node:crypto').randomUUID();
  const horizon = 30 * 60_000;
  db.exec(`PRAGMA secure_delete=ON;
    CREATE TABLE IF NOT EXISTS turns (
      id TEXT PRIMARY KEY, account TEXT NOT NULL, owner TEXT NOT NULL,
      state TEXT NOT NULL, updated INTEGER NOT NULL, payload TEXT, intent TEXT);
    CREATE TABLE IF NOT EXISTS art_orders (
      scope TEXT NOT NULL, request TEXT NOT NULL, owner TEXT NOT NULL, medium TEXT NOT NULL,
      status TEXT NOT NULL, created INTEGER NOT NULL, PRIMARY KEY(scope, request));
    CREATE TABLE IF NOT EXISTS art_handoffs (
      id TEXT PRIMARY KEY, chat TEXT NOT NULL, account TEXT NOT NULL, created INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS art_handoff_age ON art_handoffs(created);
    CREATE TABLE IF NOT EXISTS sticker_pairs (
      sticker TEXT PRIMARY KEY, line TEXT UNIQUE, chat TEXT, digest TEXT, created INTEGER);
    CREATE INDEX IF NOT EXISTS turn_age ON turns(updated)`);
  const captions = new Map();
  const crypto = process.getBuiltinModule('node:crypto');
  const digest = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
  const prune = () => {
    db.prepare("DELETE FROM art_orders WHERE created < ?").run(Date.now() - horizon);
    db.prepare("DELETE FROM art_handoffs WHERE created < ?").run(Date.now() - 86400000);
    db.prepare("DELETE FROM sticker_pairs WHERE created < ?").run(Date.now() - 86400000);
    for (const [id, item] of captions) if (Date.now() - item.at > horizon) captions.delete(id);
    db.prepare("DELETE FROM turns WHERE updated < ?").run(Date.now() - 86400000);
    db.prepare("UPDATE turns SET payload=NULL, state='expired' WHERE payload IS NOT NULL AND updated < ?").run(Date.now() - horizon);
  };
  prune();
  setInterval(() => {
    try { prune(); } catch { console.warn('AMADEUS_WHATSAPP_RESTART=cleanup_failed'); }
  }, 60_000).unref();
  const intentKey = (session, intent) => intent ? JSON.stringify([session, intent]) : null;
  globalThis.__amadeusWhatsAppHandled = (session, intent) => Boolean(db.prepare(
    "SELECT 1 FROM turns WHERE intent=? AND (state='sent' OR (state='ready' AND updated>=?))"
  ).get(intentKey(session, intent), Date.now() - horizon));
  function lease(id) {
    const transition = (sql, ...values) => {
      if (!db.prepare(sql).run(...values, Date.now(), id, owner).changes) throw Error('whatsapp_restart_ownership_lost');
    };
    return {
      active: true,
      checkpoint(snapshot, intent) {
        transition("UPDATE turns SET state='ready', payload=?, intent=?, updated=? WHERE id=? AND owner=? AND state='running'",
          JSON.stringify(snapshot), intentKey(snapshot.route.sessionKey, intent));
      },
      sending() {
        transition("UPDATE turns SET state='sending', payload=NULL, updated=? WHERE id=? AND owner=? AND state IN ('running','ready')");
      },
      delivered() {
        transition("UPDATE turns SET state='sent', payload=NULL, updated=? WHERE id=? AND owner=? AND state IN ('sending','ready')");
      },
      finish() {
        this.active = false;
        db.prepare(`UPDATE turns SET state=CASE WHEN state='sending' THEN 'unknown' ELSE 'done' END,
          payload=NULL, updated=? WHERE id=? AND owner=? AND state IN ('running','sending','ready')`).run(Date.now(), id, owner);
      }
    };
  }
  return globalThis.__amadeusTurnJournal = {
    artOrders(group, human, id) {
      if (!group?.endsWith('@g.us') || !human || !id) return;
      // Share only order metadata across accounts. Never persist prompts, paths or media here.
      const scope = digest(JSON.stringify([group, human]));
      const request = digest(id);
      return {
        scope,
        recent() {
          return db.prepare(`SELECT medium, CASE WHEN status='working' AND owner<>? THEN 'unknown'
            ELSE status END AS status FROM art_orders WHERE scope=? AND request<>? AND created>=?
            ORDER BY created DESC, rowid DESC LIMIT 3`).all(owner, scope, request, Date.now() - horizon);
        },
        record(medium, status) {
          if (status === 'working') {
            db.prepare('INSERT OR IGNORE INTO art_orders VALUES(?,?,?,?,?,?)')
              .run(scope, request, owner, medium, status, Date.now());
          } else {
            db.prepare("UPDATE art_orders SET status=? WHERE scope=? AND request=? AND owner=? AND medium=? AND status='working'")
              .run(status, scope, request, owner, medium);
          }
        },
      };
    },
    registerHandoff(group, account, id = crypto.randomBytes(16).toString('hex').toUpperCase()) {
      if (!group?.endsWith('@g.us') || !['secondary','okabe','mayuri'].includes(account) ||
          !/^[0-9A-F]{32}$/u.test(id)) throw Error('invalid_art_handoff');
      db.prepare('INSERT INTO art_handoffs VALUES(?,?,?,?)').run(id, group, account, Date.now());
      return id;
    },
    isHandoff(msg, cfg) {
      const { chatJid, sender } = msg.platform;
      const row = db.prepare('SELECT account FROM art_handoffs WHERE id=? AND chat=?').get(msg.event.id, chatJid);
      return Boolean(row && row.account === amadeusGroupBot(cfg, chatJid, sender));
    },
    registerSticker(group, bytes) {
      const id = () => crypto.randomBytes(16).toString('hex').toUpperCase();
      const sticker = id(), line = id();
      db.prepare('INSERT INTO sticker_pairs VALUES(?,?,?,?,?)').run(sticker, line, group, digest(bytes), Date.now());
      let finish;
      const pending = new Promise(resolve => {
        const timeout = setTimeout(resolve, 15_000);
        timeout.unref?.();
        finish = value => { clearTimeout(timeout); resolve(value); };
      });
      captions.set(sticker, { at: Date.now(), pending });
      return { sticker, line, finish };
    },
    async stickerInput(msg, cfg) {
      const id = msg.event.id;
      const row = db.prepare('SELECT sticker,digest FROM sticker_pairs WHERE (sticker=? OR line=?) AND chat=?').get(id, id, msg.platform.chatJid);
      if (!row) return msg;
      if (id !== row.sticker) return;
      if (amadeusGroupBot(cfg, msg.platform.chatJid, msg.platform.sender) !== 'mayuri') return;
      const media = msg.payload.media;
      if (media?.kind !== 'sticker' || !media.path || msg.payload.mediaList?.length > 1) return;
      try {
        const bytes = await process.getBuiltinModule('node:fs/promises').readFile(media.path);
        if (digest(bytes) !== row.digest) return;
      } catch { return; }
      const item = captions.get(id);
      const text = item ? await item.pending : undefined;
      const image = { ...media, kind: 'image', type: 'image/webp' };
      const body = text || msg.payload.body;
      return { ...msg, payload: { ...msg.payload, body, commandBody: body, media: image, mediaList: [image] } };
    },
    begin(route, msg) {
      const id = JSON.stringify([route.accountId, route.sessionKey, msg.platform.chatJid, msg.event.id]);
      prune();
      // A native redelivery can reclaim only a pre-dispatch turn from a previous boot.
      return db.prepare(`INSERT INTO turns(id,account,owner,state,updated) VALUES(?,?,?,'running',?)
        ON CONFLICT(id) DO UPDATE SET state='running',owner=excluded.owner,updated=excluded.updated
        WHERE state IN ('running','interrupted') AND owner<>excluded.owner`).run(id, route.accountId, owner, Date.now()).changes ? lease(id) : null;
    },
    async recover(account, resume) {
      prune();
      db.prepare("UPDATE turns SET state='unknown' WHERE account=? AND state='sending' AND owner<>?").run(account, owner);
      db.prepare("UPDATE turns SET state='interrupted' WHERE account=? AND state='running' AND owner<>?").run(account, owner);
      const rows = db.prepare("SELECT id,payload FROM turns WHERE account=? AND owner<>? AND state='ready' ORDER BY updated").all(account, owner);
      for (const row of rows) {
        if (!db.prepare("UPDATE turns SET owner=? WHERE id=? AND owner<>? AND state='ready'").run(owner, row.id, owner).changes) continue;
        const turn = lease(row.id);
        try {
          await resume(JSON.parse(row.payload), turn);
          console.info('AMADEUS_WHATSAPP_RESTART=recovered');
        } catch {
          console.warn('AMADEUS_WHATSAPP_RESTART=unconfirmed');
        } finally { turn.finish(); }
      }
    }
  };
}

async function processMessage(params) {
  if (!params.msg.event.id) return processNativeWhatsAppMessage(params);
  const admission = requireWhatsAppInboundAdmission(params.msg);
  if (admission.ingress.admission !== 'dispatch') return processNativeWhatsAppMessage(params);
  const journal = amadeusTurnJournal();
  const { platform } = params.msg;
  // Only the actual handoff stanza is terminal. Never match the quoted target of a new turn.
  if (platform.chatJid?.endsWith('@g.us') && journal.isHandoff(params.msg, params.cfg)) return false;
  if (params.route.accountId === 'secondary' && platform.chatJid?.endsWith('@g.us')) {
    const msg = await journal.stickerInput(params.msg, params.cfg);
    if (!msg) return false;
    params = { ...params, msg };
  }
  const turn = journal.begin(params.route, params.msg);
  if (!turn) return false;
  const boundary = globalThis.__amadeusDeliveryBoundaryV2_20260930;
  const { payload, event } = params.msg;
  const isDm = !platform.chatJid?.endsWith('@g.us') && !platform.fromMe && params.route?.sessionKey?.includes(':direct:');
  const dmText = isDm ? String(payload?.commandBody ?? payload?.body ?? '').trim() : '';
  const dmHasAudio = payload?.media?.kind === 'audio' || String(payload?.media?.type ?? '').startsWith('audio/');
  if (isDm && dmText && !dmText.startsWith('/') && !dmHasAudio && boundary?.classifyInboundIntent && ['secondary', 'okabe', 'mayuri'].includes(params.route.accountId)) {
    const mediaKind = payload?.media?.kind;
    const hasSticker = mediaKind === 'sticker';
    const hasImage = (mediaKind === 'image' || String(payload?.media?.type ?? '').startsWith('image/')) && !hasSticker;
    const hasQuote = Boolean(params.msg.quote);
    const actor = params.route.accountId === 'secondary' ? 'main' : params.route.accountId;
    const dmTarget = String(admission.conversation?.id || platform.chatJid || '');
    const dmContextKey = dmTarget ? 'dm:' + params.route.accountId + ':' + dmTarget : '';
    const dmTimestampMs = typeof event.timestamp === 'number' && Number.isFinite(event.timestamp) ? event.timestamp : undefined;
    const quotedMessage = amadeusExtractDmQuotedMessage(params.cfg, params.route.accountId, params.msg.quote);
    const recentMessages = dmContextKey
      ? (boundary.recentIntentContextMessages?.(dmContextKey, String(event.id)) ?? [])
      : [];
    if (dmContextKey) {
      boundary.recordIntentContextMessage?.(dmContextKey, {
        id: String(event.id),
        speakerKind: 'human',
        text: dmText,
        ...(dmTimestampMs !== undefined ? { timestampMs: dmTimestampMs } : {}),
      });
    }
    try {
      await boundary.classifyInboundIntent({
        chatJid: String(platform.chatJid ?? ''),
        messageId: event.id,
        scope: params.route.accountId,
        input: {
          surface: 'whatsapp_dm',
          actor,
          text: dmText,
          hasImage,
          hasSticker,
          hasQuote,
          isGroup: false,
          currentMessageId: String(event.id),
          ...(quotedMessage ? { quotedMessage } : {}),
          ...(recentMessages.length ? { recentMessages } : {}),
        },
        routeFacts: {
          surface: 'whatsapp_dm',
          accountId: params.route.accountId,
          hasInboundMedia: hasImage || hasSticker,
          hasQuote,
          inboundVoice: false,
          duelActive: false,
          groupRoundsEnabled: false,
        },
      });
    } catch {}
  }
  const dispatch = () => processNativeWhatsAppMessage({ ...params, amadeusTurn: turn });
  try {
    return await (boundary?.afterWhatsAppCaption?.(params.route.sessionKey, dispatch) ?? dispatch());
  }
  finally {
    // Keep the original journal lease for late video delivery without holding the chat lane.
    if (turn.animation) void turn.animation.then(() => turn.finish(), () => turn.finish());
    else turn.finish();
  }
}

async function recoverAmadeusReplies(options, socketSession, groupMetadata) {
  await amadeusTurnJournal().recover(options.accountId, async (snapshot, turn) => {
    const { route, inbound, address, envelope } = snapshot;
    if (route.accountId !== options.accountId || !address.chatJid || !inbound.event.id ||
        address.recipientJid !== (socketSession.self.e164 ?? 'me')) throw Error('whatsapp_recovery_route_changed');
    // A reconnect may install the inbox before the outbound socket is ready.
    for (let attempt = 0; ; attempt++) {
      try {
        await socketSession.assertSendReady(address.chatJid);
        if (globalThis.__amadeusDeliveryBoundaryV2_20260930?.version === 2) break;
      } catch { /* no provider call has been made */ }
      if (attempt >= 10) throw Error('whatsapp_recovery_not_ready');
      await new Promise(resolve => setTimeout(resolve, 1000));
    }
    const transport = { ...address, ...amadeusReplyTransport(address.chatJid, groupMetadata, socketSession.sendTrackedMessage) };
    const plan = createWhatsAppReplyPlan({ route, inbound, transport, cfg: options.loadConfig?.() ?? options.cfg, context: {}, amadeusTurn: turn });
    await plan.resumeWhatsAppDelivery(envelope, snapshot.video, snapshot.delegatedVideo);
  });
}
