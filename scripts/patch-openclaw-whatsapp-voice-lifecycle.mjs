#!/usr/bin/env node
// WhatsApp adapter patches: native batching plus the Amadeus transport lifecycle.
// Reply delivery semantics belong to the version-pinned typed channel boundary.
import { createHash } from 'node:crypto';
import { chmod, readdir, readFile, rename, stat, writeFile } from 'node:fs/promises';
import { realpathSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveVoiceFollowup, whatsappHelpers, whatsappIngressQueueHelpers } from './openclaw-voice-lease.mjs';
import { VOICE_RUNS_GLOBAL, CORE_MARKER, WHATSAPP_MARKER, WHATSAPP_INGRESS_QUEUE_MARKER, WHATSAPP_NATIVE_BATCHING_MARKER, WHATSAPP_TYPING_INDICATOR_MARKER } from './openclaw-voice-markers.mjs';

export { resolveVoiceFollowup, whatsappHelpers, whatsappIngressQueueHelpers };
export { VOICE_RUNS_GLOBAL, CORE_MARKER, WHATSAPP_MARKER, WHATSAPP_INGRESS_QUEUE_MARKER, WHATSAPP_NATIVE_BATCHING_MARKER, WHATSAPP_TYPING_INDICATOR_MARKER } from './openclaw-voice-markers.mjs';

function replaceOnce(source, before, after, label) {
  const count = source.split(before).length - 1;
  if (count !== 1) throw new Error(`${label} anchor count=${count}`);
  return source.replace(before, after);
}

async function writeAtomic(path, content) {
  const temporary = `${path}.codex-tmp-${process.pid}`;
  const mode = (await stat(path)).mode & 0o777;
  await writeFile(temporary, content);
  await chmod(temporary, mode);
  await rename(temporary, path);
}

export function patchCoreSource(original) {
  if (original.includes(CORE_MARKER)) return original;
  let result = replaceOnce(
    original,
    'const effectiveShouldSteer = !isHeartbeat && !effectiveResetTriggered && shouldSteer;\n\tconst effectiveShouldFollowup = !effectiveResetTriggered && shouldFollowup;',
    `// ${CORE_MARKER}: voice-run concurrency is scoped to a live WhatsApp transport lease.\n\tconst amadeusVoiceLease = sessionKey && globalThis.${VOICE_RUNS_GLOBAL} instanceof Map ? globalThis.${VOICE_RUNS_GLOBAL}.get(sessionKey) : void 0;\n\tconst amadeusCurrentMessageId = sessionCtx.MessageSidFull ?? sessionCtx.MessageSid;\n\tconst amadeusVoiceFollowup = !isHeartbeat && !effectiveResetTriggered && String(sessionCtx.OriginatingChannel ?? '').toLowerCase() === 'whatsapp' && resolveAmadeusVoiceFollowup(amadeusVoiceLease, amadeusCurrentMessageId);\n\tconst effectiveShouldSteer = !amadeusVoiceFollowup && !isHeartbeat && !effectiveResetTriggered && shouldSteer;\n\tconst effectiveShouldFollowup = !effectiveResetTriggered && (shouldFollowup || amadeusVoiceFollowup);`,
    'voice queue policy',
  );
  result = replaceOnce(result, '//#region src/auto-reply/reply/agent-runner-run.ts', `function resolveAmadeusVoiceFollowup(lease, currentMessageId) { return Boolean(lease && lease.messageId !== currentMessageId); }\n//#region src/auto-reply/reply/agent-runner-run.ts`, 'voice queue helper');
  result = replaceOnce(result, 'const questionInput = await runReplyQuestionInput(params);', 'const questionInput = amadeusVoiceFollowup ? { handled: false } : await runReplyQuestionInput(params);', 'voice run defers question steering');
  result = replaceOnce(result, 'if (messageInjectionDisposition === "accepted") {', 'if (messageInjectionDisposition === "accepted" && !amadeusVoiceFollowup) {', 'voice run defers accepted injection');
  result = replaceOnce(result, 'const activeRunQueueAction = resolveActiveRunQueueAction({', 'const activeRunQueueAction = amadeusVoiceFollowup ? "enqueue-followup" : resolveActiveRunQueueAction({', 'voice queue admission');
  result = replaceOnce(result, 'else scheduleFollowupDrain(queueKey, queuedRunFollowupTurn);', 'else if (amadeusVoiceFollowup && amadeusVoiceLease?.settled) void amadeusVoiceLease.settled.then(() => scheduleFollowupDrain(queueKey, queuedRunFollowupTurn));\n\t\telse scheduleFollowupDrain(queueKey, queuedRunFollowupTurn);', 'voice queue drain');
  return result;
}

export function patchWhatsAppSource(original) {
  let result = original;
  if (!result.includes(WHATSAPP_MARKER)) {
    result = replaceOnce(result, 'function createWhatsAppReplyPlan(params) {', `${whatsappHelpers}\nfunction createWhatsAppReplyPlan(params) {`, 'voice lease helper insertion');
    result = replaceOnce(result, '\t\tconst sendComposing = async () => {\n\t\t\tconst currentSock = getCurrentSock();\n\t\t\tif (!currentSock) return;\n\t\t\ttry {\n\t\t\t\tawait assertCanSendToJid(chatJid, currentSock);\n\t\t\t\tawait socketOperations.sendPresenceUpdate("composing", chatJid);\n\t\t\t} catch (err) {\n\t\t\t\tlogWhatsAppVerbose$1(options.verbose, `Presence update failed: ${String(err)}`);\n\t\t\t}\n\t\t};', '\t\tconst sendComposing = async () => {\n\t\t\tconst currentSock = getCurrentSock();\n\t\t\tif (!currentSock) { clearAmadeusVoiceReplyLeasesForChat(chatJid); return; }\n\t\t\ttry {\n\t\t\t\tawait assertCanSendToJid(chatJid, currentSock);\n\t\t\t\tawait socketOperations.sendPresenceUpdate("composing", chatJid);\n\t\t\t} catch (err) {\n\t\t\t\tclearAmadeusVoiceReplyLeasesForChat(chatJid);\n\t\t\t\tlogWhatsAppVerbose$1(options.verbose, `Presence update failed: ${String(err)}`);\n\t\t\t}\n\t\t};', 'voice presence failure cleanup');
    result = replaceOnce(result, '\t\t\tif (update.connection === "close") {', '\t\t\tif (update.connection === "close") {\n\t\t\t\tclearAmadeusVoiceReplyLeases();', 'WhatsApp disconnect cleanup');
    result = replaceOnce(result, '\t});\n\tconst didSendReply = turnResult.dispatched ? finalizeReply?.(turnResult.dispatchResult) ?? false : false;', '\t}).finally(() => closeAmadeusVoiceReplyLeaseForTurn(params.route.sessionKey, params.msg.event.id));\n\tconst didSendReply = turnResult.dispatched ? finalizeReply?.(turnResult.dispatchResult) ?? false : false;', 'voice inbound turn settlement');
  }
  return result;
}

export function patchWhatsAppIngressQueueSource(original) {
  if (original.includes(WHATSAPP_INGRESS_QUEUE_MARKER)) return original;
  if (!original.includes(WHATSAPP_MARKER)) throw new Error('WhatsApp lifecycle base patch must be applied first');
  let result = replaceOnce(original, 'function createWebOnMessageHandler(params) {', `${whatsappIngressQueueHelpers}\nfunction createWebOnMessageHandler(params) {`, 'voice-scoped ingress queue helper insertion');
  result = replaceOnce(result, '\t\treturn processMessage(processParams);', '\t\tconst admission = requireWhatsAppInboundAdmission(msg);\n\t\tconst media = msg.payload.media;\n\t\tconst isVoice = admission.ingress.admission === "dispatch" && (media?.kind === "audio" || String(media?.type ?? "").toLowerCase().startsWith("audio/"));\n\t\treturn runAmadeusWhatsAppVoiceScopedIngress({ sessionKey: route.sessionKey, messageId: msg.event.id, isVoice, chatJid: msg.platform.chatJid, sendComposing: msg.platform.sendComposing, run: () => processMessage(processParams) });', 'voice-scoped WhatsApp ingress dispatch');
  return result;
}

export function patchWhatsAppConversationBatchingSource(original) {
  if (original.includes(WHATSAPP_NATIVE_BATCHING_MARKER)) return original;
  let result = replaceOnce(
    original,
    '\t\tdrain: {\n\t\t\tresolveNonRetryableFailure:',
    `\t\tdrain: {\n\t\t\t// ${WHATSAPP_NATIVE_BATCHING_MARKER}: let deferred debounce candidates release the conversation lane.\n\t\t\tdeferredLaneOccupancy: "release",\n\t\t\tresolveNonRetryableFailure:`,
    'WhatsApp debounce lane release',
  );
  result = replaceOnce(
    result,
    '\tconst buildKey = (msg) => {\n\t\tconst admission = requireWhatsAppInboundAdmission(msg);\n\t\tconst sender = msg.platform.sender;\n\t\tconst senderKey = admission.conversation.kind === "group" ? getPrimaryIdentityId(sender ?? null) ?? msg.platform.senderJid ?? msg.platform.senderE164 ?? msg.platform.senderName ?? admission.sender.id : admission.conversation.id;\n\t\treturn senderKey ? `${admission.accountId}:${admission.conversation.id}:${senderKey}` : null;\n\t};',
    '\tconst buildKey = (msg) => {\n\t\tconst admission = requireWhatsAppInboundAdmission(msg);\n\t\treturn `${admission.accountId}:${admission.conversation.id}`;\n\t};\n\tconst resolveSenderKey = (msg) => {\n\t\tconst admission = requireWhatsAppInboundAdmission(msg);\n\t\tconst sender = msg.platform.sender;\n\t\treturn admission.conversation.kind === "group" ? getPrimaryIdentityId(sender ?? null) ?? msg.platform.senderJid ?? msg.platform.senderE164 ?? msg.platform.senderName ?? admission.sender.id : admission.conversation.id;\n\t};',
    'WhatsApp conversation batching key',
  );
  result = replaceOnce(
    result,
    `\tconst trackKey = (key) => {\n\t\tpendingKeys.set(key, (pendingKeys.get(key) ?? 0) + 1);\n\t};`,
    `\tconst trackKey = (key, senderKey) => {\n\t\tpendingKeys.set(key, { count: (pendingKeys.get(key)?.count ?? 0) + 1, senderKey });\n\t};`,
    'WhatsApp debounce sender tracking',
  );
  result = replaceOnce(
    result,
    `\t\tconst remaining = (pendingKeys.get(entry.debounceKey) ?? 0) - 1;\n\t\tif (remaining > 0) pendingKeys.set(entry.debounceKey, remaining);\n\t\telse pendingKeys.delete(entry.debounceKey);`,
    `\t\tconst pending = pendingKeys.get(entry.debounceKey);\n\t\tif (pending && pending.count > 1) {\n\t\t\tpending.count -= 1;\n\t\t} else {\n\t\t\tpendingKeys.delete(entry.debounceKey);\n\t\t}`,
    'WhatsApp debounce sender release',
  );
  result = replaceOnce(
    result,
    `\t\tif (key) {\n\t\t\tmessage.debounceKey = key;\n\t\t\tif (message.debounceMs > 0 && shouldDebounce(message)) {\n\t\t\t\tmessage.debounceKeyTracked = true;\n\t\t\t\ttrackKey(key);`,
    `\t\tif (key) {\n\t\t\tmessage.debounceKey = key;\n\t\t\tconst senderKey = resolveSenderKey(message);\n\t\t\tconst pending = pendingKeys.get(key);\n\t\t\t// One conversation lane orders dispatch; sender changes end the current batch.\n\t\t\tif (pending && pending.senderKey !== senderKey) await debouncer.flushKey(key);\n\t\t\tif (message.debounceMs > 0 && shouldDebounce(message)) {\n\t\t\t\tmessage.debounceKeyTracked = true;\n\t\t\t\ttrackKey(key, senderKey);`,
    'WhatsApp same-sender batching',
  );
  return result;
}

function readSingleTextV1(source) {
  if (!source.includes('amadeus-whatsapp-single-text-v1')) return;
  const guards = source.match(/\tconst singleTexts = new Map\(\);[\s\S]*?first\.timer\.unref\?\.\(\);\n\t\};/u)?.[0];
  const timer = source.match(/\t\t\t\/\/ amadeus-whatsapp-single-text-v1[\s\S]*?watchSingleText\(key, message\);\n\t\t\t\t\}/u)?.[0];
  if (!guards || !timer || createHash('sha256').update(guards).update(timer).digest('hex') !==
    '72f401e780899c0faf1c0e7ef4ac582443a3e50a7e50520ffda91d9519b67249') {
    throw new Error('WhatsApp v1 single text patch mismatch');
  }
  return { guards, timer };
}

function patchWhatsAppSingleTextSource(original) {
  const marker = 'amadeus-whatsapp-single-text-v2';
  const legacy = readSingleTextV1(original);
  const applied = legacy || original.includes(marker);
  const listener = '\tconst messageDebouncer = createWhatsAppInboundMessageDebouncer({';
  const withAccount = `${listener}
		singleTextAccountId: options.debounceMs === void 0
			? options.cfg?.channels?.whatsapp?.defaultAccount
			: void 0,`;
  const withPreview = `${withAccount}
		previewGroupActivation: ({ accountId, conversation }) => {
			const cfg = options.loadConfig?.() ?? options.cfg;
			if (accountId !== cfg?.channels?.whatsapp?.defaultAccount) return;
			const base = resolveWhatsAppGroupSessionRoute(resolveAgentRoute({
				cfg, channel: "whatsapp", accountId, peer: { kind: "group", id: conversation.id }
			}));
			const { route } = resolveConfiguredBindingRoute({
				cfg, channel: "whatsapp", accountId: base.accountId ?? accountId, route: base, conversationId: conversation.id
			});
			return resolveGroupActivationFor({
				cfg, accountId, agentId: route.agentId, sessionKey: route.sessionKey, conversationId: conversation.id, readOnly: true
			});
		},`;
  let result = replaceOnce(original, legacy ? withAccount : applied ? withPreview : listener, withPreview, 'WhatsApp default text account');
  const backfill = 'if (scopedEntry) await patchSessionEntry({';
  const writable = 'if (!params.readOnly && scopedEntry) await patchSessionEntry({';
  result = replaceOnce(result, original.includes(marker) ? writable : backfill, writable, 'WhatsApp activation backfill');
  const pending = '\tconst pendingKeys = /* @__PURE__ */ new Map();';
  const guards = String.raw`${pending}
	const nativeUser = (jid) => typeof jid === "string"
		? jid.match(/^(\d+)(?::\d+)?@(s\.whatsapp\.net|lid)$/u)?.slice(1).join("@")
		: void 0;
	const groupMentionText = ({ admission, group, platform, event, payload }) => {
		const targets = group?.mentions?.jids;
		if (admission.conversation.kind !== "group" || !Array.isArray(targets) || targets.length !== 1
			|| typeof event?.id !== "string" || !event.id.trim() || payload.channelStructuredContext || payload.mediaList
			|| typeof payload.body !== "string" || payload.body !== payload.commandBody) return;
		const target = nativeUser(targets[0]);
		const sender = nativeUser(platform.senderJid);
		const jid = nativeUser(platform.self?.jid ?? platform.selfJid);
		const lid = nativeUser(platform.self?.lid ?? platform.selfLid);
		if (!target || !sender || (target !== jid && target !== lid) || sender === jid || sender === lid) return;
		const mention = /^@(\d+) +([^@＠]+)$/u.exec(payload.body.trim());
		if (mention && (mention[1] === jid?.split("@")[0] || mention[1] === lid?.split("@")[0])) return mention[2];
	};
	const singleTexts = new Map();
	const isolation = Symbol.for("amadeus.whatsapp.single-text");
	const clearBatchTimer = (batch) => {
		if (!batch?.timer) return;
		clearTimeout(batch.timer);
		delete batch.timer;
		delete batch.splitDeadline;
	};
	const watchSingleText = (key, message) => {
		const first = pendingKeys.get(key);
		const start = performance.now();
		first.timer = setTimeout(async () => {
			if (message.admission.conversation.kind === "group") {
				try {
					if (await options.previewGroupActivation(message.admission) !== "always") return;
					const question = groupMentionText(message);
					if (!question || await globalThis.__amadeusDeliveryBoundaryV2_20260930?.standaloneQuestion?.(question) !== true) return;
				} catch {
					return;
				}
			}
			const remaining = start + message.debounceMs - performance.now();
			if (pendingKeys.get(key) !== first || !first.timer || remaining <= 0) return;
			const isolationCheck = message.admission.conversation.kind === "direct" ? Promise.withResolvers() : void 0;
			const finish = (alone) => {
				if (singleTexts.get(key)?.entry !== message) return;
				singleTexts.delete(key);
				clearTimeout(timer);
				isolationCheck?.resolve(alone);
			};
			const timer = setTimeout(() => finish(true), Math.ceil(remaining));
			timer.unref?.();
			if (isolationCheck) message.amadeusSingleText = { [isolation]: isolationCheck.promise };
			singleTexts.set(key, { entry: message, senderKey: first.senderKey, finish, deadline: start + 5 * message.debounceMs });
			void debouncer.flushKey(key).catch(options.onError);
		}, 400);
		first.timer.unref?.();
	};`;
  let previousTimer;
  let priorWindow;
  if (original.includes(marker) && !original.includes('?.standaloneQuestion?.(question)')) {
    priorWindow = original.match(/\tconst pendingKeys = \/\* @__PURE__ \*\/ new Map\(\);\n\tconst nativeUser[\s\S]*?first\.timer\.unref\?\.\(\);\n\t\};/u)?.[0];
    previousTimer = original.match(/\t\t\t\/\/ amadeus-whatsapp-single-text-v2[\s\S]*?watchSingleText\(key, message\);\n\t\t\t\t\}/u)?.[0];
    if (!priorWindow || !previousTimer || createHash('sha256').update(priorWindow).update(previousTimer).digest('hex') !==
        '4609588853818f76ccf029bd08df959e3a29666c82f99ec390b94f09f0300a84') throw new Error('WhatsApp v2 single text patch mismatch');
  }
  const previousGuards = priorWindow ?? (legacy ? `${pending}\n${legacy.guards}` : applied ? guards : pending);
  result = replaceOnce(result, previousGuards, guards, 'WhatsApp single text window');
  const combined = 'await options.onMessage(combinedMessage);';
  const merged = `delete combinedMessage.amadeusSelfMention;\n\t\t\t\t\t\t${combined}`;
  result = replaceOnce(result, original.includes(marker) ? merged : combined, merged, 'WhatsApp merged mention cleanup');
  const failure = '\t\tonError: options.onError\n\t});';
  const cleanup = `		onError: (error, entries) => {
			for (const entry of entries) {
				const active = singleTexts.get(entry.debounceKey);
				if (active?.entry === entry) active.finish(false);
			}
			options.onError(error, entries);
		}
	});`;
  const previousCleanup = legacy ? cleanup.replace('active?.entry === entry', 'active && active.proof === entry.amadeusSingleText') : applied ? cleanup : failure;
  result = replaceOnce(result, previousCleanup, cleanup, 'WhatsApp failed text window');
  const drain = '\tconst drain = async () => {';
  const drainWindows = `${drain}
		for (const batch of pendingKeys.values()) clearBatchTimer(batch);
		for (const active of singleTexts.values()) active.finish(true);`;
  result = replaceOnce(result, applied ? drainWindows : drain, drainWindows, 'WhatsApp drain text windows');
  const tracking = `			if (message.debounceMs > 0 && shouldDebounce(message)) {
				message.debounceKeyTracked = true;
				trackKey(key, senderKey);`;
  const withTimer = `			// ${marker}
			const { admission, payload } = message;
			const plainText = message.platform.fromMe === false
				&& payload?.amadeusPlainText === true && payload.amadeusHabitatForwarded === false
				&& !payload.media && !payload.albumId && !payload.location && !message.quote && !message.event?.isBatched;
			const mention = plainText && groupMentionText(message);
			message.amadeusSelfMention = mention ? true : void 0;
			const decision = message.debounceMs > 0 && options.shouldDebounce?.(message);
			const active = singleTexts.get(key);
			const prior = active ?? pending;
			const deadline = prior && prior.senderKey === senderKey ? active?.deadline ?? pending?.splitDeadline : void 0;
			clearBatchTimer(pending);
			if (active) active.finish(!(decision ?? true));
			if (decision ?? true) {
				// A sender change may already have flushed the previous batch.
				const startsBatch = !pendingKeys.has(key);
				message.debounceKeyTracked = true;
				trackKey(key, senderKey);
				if (deadline !== void 0) {
					if (active?.entry.amadeusSingleText) message.amadeusSingleText = active.entry.amadeusSingleText;
					const batch = pendingKeys.get(key);
					batch.splitDeadline = deadline;
					batch.timer = setTimeout(() => {
						if (pendingKeys.get(key) !== batch) return;
						delete batch.splitDeadline;
						void debouncer.flushKey(key).catch(options.onError);
					}, Math.min(message.debounceMs, Math.max(0, deadline - performance.now())));
					batch.timer.unref?.();
					// The SDK derives its batch cap from the first delay. The timer above enforces the live quiet period.
					if (active) message.debounceMs = Math.max(900, message.debounceMs);
				} else if (startsBatch && decision === true && message.debounceMs === 900 && plainText
					&& typeof admission.accountId === "string" && admission.accountId.trim()
					&& admission.accountId === options.singleTextAccountId
					&& (admission.conversation.kind === "direct" || Boolean(mention))) {
					watchSingleText(key, message);
				}`;
  return replaceOnce(result, previousTimer ?? legacy?.timer ?? (applied ? withTimer : tracking), withTimer, 'WhatsApp single text timer');
}

export function patchWhatsAppNativeBatchingSource(original) {
  return patchGroupRounds(patchWhatsAppSingleTextSource(patchWhatsAppConversationBatchingSource(original)));
}

const roundMarker = 'amadeus-whatsapp-group-round-v4';

export function createGroupRounds(dispatch) {
  const queues = new Map();
  function optionalRoster(read) {
    try { return read(); } catch { return undefined; }
  }
  async function drain(key, queue) {
    queue.running = true;
    while (queue.pending.length) {
      if (typeof waitForAmadeusWhatsAppIngressIdle === 'function') {
        await waitForAmadeusWhatsAppIngressIdle(queue.pending[0]?.params?.route?.sessionKey);
      }
      const batch = queue.pending.splice(0);
      const roster = queue.roster;
      queue.roster = undefined;
      batch.sort((a, b) => (a.params.msg.receiveOrder ?? 0) - (b.params.msg.receiveOrder ?? 0));
      try {
        if (roster) optionalRoster(() => roster.bind(batch.at(-1).params.msg.event.id));
        const result = await dispatch(batch.map(item => item.params));
        for (const item of batch) item.resolve(result);
      } catch (error) {
        for (const item of batch) item.reject(error);
      } finally {
        if (roster) optionalRoster(() => roster.close());
      }
    }
    queues.delete(key);
  }
  function singleDuelPlay({ route, msg }) {
    const { admission, event, payload, platform } = msg;
    if (payload?.media?.kind !== 'sticker' || !payload.media.path || payload.albumId ||
        payload.mediaList?.length > 1 || payload.amadeusHabitatForwarded !== false || !event?.id || event.isBatched ||
        !platform?.senderJid || platform.fromMe !== false || !route?.accountId || admission?.accountId !== route.accountId ||
        admission.conversation?.kind !== 'group' || admission.conversation.id !== platform.chatJid) return false;
    const round = globalThis.__amadeusDeliveryBoundaryV2_20260930?.stickerDuel?.turn?.(admission.conversation.id, event.id);
    return round?.sticker && round.account === route.accountId && round.number > 0 && round.match?.stopped === false;
  }
  return (key, params, delay) => {
    const queue = queues.get(key) ?? { pending: [], deadline: Date.now() + 12000 };
    queues.set(key, queue);
    const item = Promise.withResolvers();
    queue.pending.push({ ...item, params });
    if (!queue.running) {
      clearTimeout(queue.timer);
      const now = Date.now();
      // A seated native sticker is already a complete move. Respect pending batches
      // and the same ingress lock, but don't start a new media collection window.
      if (queue.pending.length === 1 && singleDuelPlay(params)) delay = 0;
      queue.ready = Math.max(queue.ready ?? 0, now + delay);
      queue.timer = setTimeout(() => drain(key, queue), Math.min(queue.ready, queue.deadline) - now);
    } else if (queue.pending.length === 1) {
      queue.roster = optionalRoster(() => {
        const { route, msg: { admission } } = params;
        if (route.accountId === admission.accountId) {
          return globalThis.__amadeusDeliveryBoundaryV2_20260930?.prepareGroupRoster?.(route, admission.conversation.id);
        }
      });
    }
    return item.promise;
  };
}

export function mergeGroupRound(messages, visibleQuote, mediaFor) {
  const last = messages.at(-1);
  if (messages.length === 1) return last;
  const senders = new Map();
  const mediaList = [];
  const context = [];
  const body = messages.map(msg => {
    const sender = msg.platform.senderJid ?? msg.admission.sender.id;
    if (!senders.has(sender)) senders.set(sender, senders.size + 1);
    const author = { speaker: senders.get(sender), name: msg.platform.senderName };
    const quote = msg.quote && visibleQuote(msg);
    const row = { ...author, text: msg.payload.body };
    if (quote) row.quote = { name: quote.sender?.label, text: quote.body };
    // WhatsApp also downloads media from a quoted message when the reply is
    // text only. Only native attachments have their own media context.
    const entries = msg.payload.channelStructuredContext ?? [];
    const fromQuote = msg.quote?.media && !entries.some(entry => entry.type === 'media');
    const mediaRow = fromQuote ? row.quote : row;
    const media = mediaRow ? mediaFor(msg.payload) ?? [] : [];
    if (media.length) {
      const images = [];
      const descriptions = media.map(item => {
        const kind = item.kind === 'sticker' ? '贴纸' : '图片';
        // Failed downloads have no image slot. Keep later senders' numbers aligned.
        if (!item.path && !item.url) return kind + '（无法加载）';
        const index = mediaList.push(item);
        images.push(index);
        return `${kind}（附件 ${index}）`;
      });
      if (images.length) mediaRow.images = images;
      mediaRow.action = '发了' + descriptions.join('、');
    }
    for (const entry of entries) {
      context.push({ ...entry, payload: { ...entry.payload, ...author, images: row.images } });
    }
    return JSON.stringify(row);
  }).join('\n');
  const mixed = senders.size > 1;
  const jids = [...new Set(messages.flatMap(msg => msg.group?.mentions?.jids ?? []))];
  const mentioned = messages.some(msg => msg.groupMention?.wasMentioned ?? msg.wasMentioned);
  return {
    ...last,
    group: jids.length ? { ...last.group, mentions: { ...last.group?.mentions, jids } } : last.group,
    groupMention: mentioned ? { ...last.groupMention, wasMentioned: true } : last.groupMention,
    platform: mixed ? {
      ...last.platform, sender: undefined, senderJid: undefined, senderE164: undefined,
      senderName: '多位群友', pushName: undefined
    } : last.platform,
    quote: undefined,
    event: { ...last.event, isBatched: true },
    payload: {
      ...last.payload, body, commandBody: body, mediaList, media: mediaList[0],
      channelStructuredContext: context.length ? context : undefined
    },
    amadeusMixedRound: mixed,
    amadeusSelfMention: undefined
  };
}

const roundHelpers = `// ${roundMarker}
${createGroupRounds}
${mergeGroupRound}
function amadeusGroupRoundPrompt(msg, base) {
  if (!msg.amadeusRound) return base;
  return [
    base,
    "请用一条自然的群聊回复回应本轮所有人的所有话题，包括闲聊、图片、表情和贴纸。简短接话即可，不要沉默。",
    msg.amadeusMixedRound && "本轮有多位群友，按 speaker 区分。每行的原话（text）和发图动作（action）都属于该行发言人，哪怕贴纸没有配文。images 是从 1 开始的附件序号，quote 里的话和附件只属于被引用者。不要混用不同人的权限。换人接话时，语音和文字都要点明对象，优先用群内称呼，称呼不明就说「发贴纸的那位」等。别让一个「你」指向两个人，也不要念出编号。"
  ].filter(Boolean).join("\\n");
}
function amadeusRoundCandidate(msg, config) {
  const { admission, platform, payload } = msg;
  if (admission.conversation.kind !== "group" || admission.ingress?.admission !== "dispatch"
    || platform.fromMe || !platform.senderJid || !msg.event.id
    || payload.location || payload.channelStructuredContext?.some(entry => entry.type !== "media")
    || !globalThis.__amadeusDeliveryBoundaryV2_20260930?.groupRoundsEnabled?.(admission.conversation.id)) return false;
  if (payload.media && !["image", "sticker"].includes(payload.media.kind) && !payload.media.type?.startsWith("image/")) return false;
  const cfg = config();
  const text = payload.commandBody ?? payload.body;
  if (hasControlCommand(text, cfg) || isControlCommandMessage(text, cfg) || /(?:^|\\s)\\/\\S/u.test(text)) return false;
  return true;
}
async function dispatchGroupRound(items) {
  const params = items.at(-1);
  const messages = items.map(item => item.msg);
  const { cfg, route } = params;
  const policy = resolveWhatsAppInboundPolicy({
    cfg, accountId: route.accountId, selfE164: getSelfIdentity(params.msg).e164 ?? null
  });
  const mode = resolveChannelContextVisibilityMode({ cfg, channel: "whatsapp", accountId: policy.account.accountId });
  const msg = mergeGroupRound(messages, entry => resolveVisibleWhatsAppReplyContext({
    msg: entry, authDir: policy.account.authDir, mode, groupPolicy: policy.groupPolicy,
    groupAllowFrom: policy.groupAllowFrom
  }), amadeusPayloadMediaList);
  const ingress = fanInChannelIngressLifecycles(messages.map(resolveWhatsAppIngressLifecycle));
  attachWhatsAppIngressLifecycle(msg, ingress.lifecycle);
  try {
    const result = await runAmadeusWhatsAppVoiceScopedIngress({
      sessionKey: route.sessionKey, messageId: msg.event.id, isVoice: false,
      chatJid: msg.platform.chatJid, sendComposing: msg.platform.sendComposing,
      run: () => processMessage({ ...params, msg })
    });
    await ingress.settle();
    return result;
  } catch (error) {
    await ingress.abandon();
    throw error;
  }
}
const enqueueGroupRound = createGroupRounds(dispatchGroupRound);
`;

export function patchGroupRounds(source) {
  if (source.includes(roundMarker)) return source;
  const v3 = source.indexOf('// amadeus-whatsapp-group-round-v3\n');
  const previous = v3 >= 0 ? v3 : source.indexOf('// amadeus-whatsapp-group-round-v2\n');
  if (previous >= 0) {
    const queue = source.slice(previous, source.indexOf('function mergeGroupRound(', previous));
    const expected = v3 >= 0 ? '338c48d14282620a7ec0c711e460f20cdd3fb91076fda92077567442517951ca'
      : '0219d2a3f605ba1e6099eee741ee9400ec287ac85bab05ebb75adf0adafc4365';
    if (createHash('sha256').update(queue).digest('hex') !== expected) {
      throw new Error('WhatsApp group round queue mismatch');
    }
    return replaceOnce(source, queue, `// ${roundMarker}\n${createGroupRounds}\n`, 'WhatsApp group round upgrade');
  }
  const insert = (needle, replacement) => {
    source = replaceOnce(source, needle, replacement, 'WhatsApp group rounds: ' + needle.slice(0,40));
  };
  insert('function createWebOnMessageHandler(params) {', roundHelpers + '\nfunction createWebOnMessageHandler(params) {');
  insert('onMessage: options.onMessage,\n\t\tshouldDebounce: options.shouldDebounce,',
    'onMessage: options.onMessage,\n\t\tconfig: () => options.loadConfig?.() ?? options.cfg,\n\t\tshouldDebounce: msg => msg.amadeusRound || options.shouldDebounce?.(msg),');
  // An immediate SDK flush holds the durable conversation lane until adoption. Defer
  // each candidate independently so every sender passes group gating before fan-in.
  insert('const baseKey = buildKey(message);', `message.amadeusRound = amadeusRoundCandidate(message, options.config);
    const separate = message.amadeusRound && !amadeusIsAlbumChild(message);
    const baseKey = buildKey(message) + (separate ? ":round:" + message.event.id : "");
    if (separate) message.debounceMs = 1;`);
  const voice = 'return runAmadeusWhatsAppVoiceScopedIngress({ sessionKey: route.sessionKey,';
  insert(voice, `if (msg.amadeusRound) {
      const key = JSON.stringify([admission.accountId, admission.conversation.id, route.sessionKey]);
      return enqueueGroupRound(key, processParams, media && !msg.payload.albumId ? 3000 : 900);
    }
    ${voice}`);
  insert('const commandAuthorized = shouldCheckCommandAuth ?', 'const commandAuthorized = params.msg.amadeusMixedRound ? false : shouldCheckCommandAuth ?');
  insert('groupSystemPrompt: conversationSystemPrompt,', 'groupSystemPrompt: amadeusGroupRoundPrompt(params.msg, conversationSystemPrompt),');
  return source;
}

async function patchFile(path, transform) {
  const original = await readFile(path, 'utf8');
  const transformed = transform(original);
  if (transformed === original) return 'already-applied';
  await writeAtomic(path, transformed);
  return 'applied';
}

async function findFile(root, pattern, anchor) {
  for (const entry of await readdir(root, { withFileTypes: true })) {
    const path = join(root, entry.name);
    if (entry.isFile() && pattern.test(entry.name) && (await readFile(path, 'utf8')).includes(anchor)) return path;
    if (entry.isDirectory() && !entry.isSymbolicLink()) { const found = await findFile(path, pattern, anchor); if (found) return found; }
  }
  return null;
}

function parseArgs(argv) {
  const options = {};
  for (let index = 0; index < argv.length; index += 1) {
    const key = argv[index]; const value = argv[index + 1];
    if (!key?.startsWith('--') || !value || value.startsWith('--')) throw new Error('arguments require --core-root/--whatsapp-root values');
    options[key.slice(2)] = value; index += 1;
  }
  if (Object.keys(options).some((key) => !['core-root', 'whatsapp-root'].includes(key))) throw new Error('unsupported option');
  if (!options['core-root'] && !options['whatsapp-root']) throw new Error('provide a patch root');
  return options;
}

export async function main(argv = process.argv.slice(2)) {
  const options = parseArgs(argv);
  if (options['core-root']) {
    const corePath = await findFile(options['core-root'], /^agent-runner\.runtime-.*\.mjs$/u, 'function runReplyAgent(params) {');
    if (!corePath) throw new Error('pinned OpenClaw agent-runner module missing');
    console.log(`CORE_VOICE_QUEUE_PATCH=${await patchFile(corePath, patchCoreSource)}`);
  }
  if (options['whatsapp-root']) {
    const path = await findFile(options['whatsapp-root'], /^monitor-.*\.js$/u, 'function createWhatsAppReplyPlan(params) {');
    if (!path) throw new Error('pinned WhatsApp monitor module missing');
    console.log(`WHATSAPP_VOICE_TYPING_PATCH=${await patchFile(path, patchWhatsAppSource)}`);
    console.log(`WHATSAPP_VOICE_INGRESS_QUEUE_PATCH=${await patchFile(path, patchWhatsAppIngressQueueSource)}`);
    console.log(`WHATSAPP_NATIVE_BATCHING_PATCH=${await patchFile(path, patchWhatsAppNativeBatchingSource)}`);
  }
}

if (process.argv[1] === '-' || (process.argv[1] && realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1]))) await main();
