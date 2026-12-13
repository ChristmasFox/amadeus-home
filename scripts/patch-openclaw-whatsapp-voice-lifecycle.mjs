#!/usr/bin/env node
// WhatsApp adapter patches: native batching plus the Amadeus transport lifecycle.
// Reply delivery semantics belong to the version-pinned typed channel boundary.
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

function patchWhatsAppSingleTextSource(original) {
  const marker = 'amadeus-whatsapp-single-text-v1';
  const applied = original.includes(marker);
  const listener = '\tconst messageDebouncer = createWhatsAppInboundMessageDebouncer({';
  const withAccount = `${listener}
		singleTextAccountId: options.debounceMs === void 0
			? options.cfg?.channels?.whatsapp?.defaultAccount
			: void 0,`;
  let result = replaceOnce(original, applied ? withAccount : listener, withAccount, 'WhatsApp default text account');
  const pending = '\tconst pendingKeys = /* @__PURE__ */ new Map();';
  const guards = `${pending}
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
		const { promise, resolve } = Promise.withResolvers();
		const proof = { [isolation]: promise };
		const finish = (alone) => {
			if (singleTexts.get(key)?.proof !== proof) return;
			singleTexts.delete(key);
			clearTimeout(timer);
			resolve(alone);
		};
		const timer = setTimeout(() => finish(true), message.debounceMs);
		timer.unref?.();
		first.timer = setTimeout((entry) => {
			if (pendingKeys.get(key) !== first || performance.now() >= start + entry.debounceMs) return;
			entry.amadeusSingleText = proof;
			singleTexts.set(key, { proof, finish, deadline: start + 5 * entry.debounceMs });
			void debouncer.flushKey(key).catch(options.onError);
		}, 400, message);
		first.timer.unref?.();
	};`;
  result = replaceOnce(result, applied ? guards : pending, guards, 'WhatsApp single text window');
  const failure = '\t\tonError: options.onError\n\t});';
  const cleanup = `		onError: (error, entries) => {
			for (const entry of entries) {
				const active = singleTexts.get(entry.debounceKey);
				if (active && active.proof === entry.amadeusSingleText) active.finish(false);
			}
			options.onError(error, entries);
		}
	});`;
  result = replaceOnce(result, applied ? cleanup : failure, cleanup, 'WhatsApp failed text window');
  const drain = '\tconst drain = async () => {';
  const drainWindows = `${drain}
		for (const batch of pendingKeys.values()) clearBatchTimer(batch);
		for (const active of singleTexts.values()) active.finish(true);`;
  result = replaceOnce(result, applied ? drainWindows : drain, drainWindows, 'WhatsApp drain text windows');
  const tracking = `			if (message.debounceMs > 0 && shouldDebounce(message)) {
				message.debounceKeyTracked = true;
				trackKey(key, senderKey);`;
  const withTimer = `			// ${marker}
			const decision = message.debounceMs > 0 && options.shouldDebounce?.(message);
			const active = singleTexts.get(key);
			const deadline = active?.deadline ?? pending?.splitDeadline;
			clearBatchTimer(pending);
			if (active) active.finish(!(decision ?? true));
			if (decision ?? true) {
				message.debounceKeyTracked = true;
				trackKey(key, senderKey);
				const { admission, payload } = message;
				if (deadline !== void 0) {
					if (active) message.amadeusSingleText = active.proof;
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
				} else if (!pending && decision === true && message.debounceMs === 900
					&& admission.conversation.kind === "direct" && message.platform.fromMe === false
					&& payload?.amadeusPlainText === true && payload.amadeusHabitatForwarded === false
					&& !payload.media && !payload.albumId && !payload.location && !message.quote && !message.event?.isBatched
					&& typeof admission.accountId === "string" && admission.accountId.trim()
					&& admission.accountId === options.singleTextAccountId) {
					watchSingleText(key, message);
				}`;
  return replaceOnce(result, applied ? withTimer : tracking, withTimer, 'WhatsApp single text timer');
}

export function patchWhatsAppNativeBatchingSource(original) {
  return patchWhatsAppSingleTextSource(patchWhatsAppConversationBatchingSource(original));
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
