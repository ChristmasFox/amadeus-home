#!/usr/bin/env node
import { chownSync, constants, existsSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const patches = {
  'builtin-openclaw-B-H-7lKk.mjs': [[
    '\t\timagesCount: input.imageCount,\n\t\ttools: input.tools\n',
    '\t\timagesCount: input.imageCount,\n\t\tamadeusVisibleNames: input.effectiveTools.map(tool => tool.name),\n\t\ttools: input.tools\n',
  ], [
    'hookRunner.runAuthorizedPromptBuild(promptEvent, hookCtx, {',
    'hookRunner.runAuthorizedPromptBuild(promptEvent, { ...hookCtx, amadeusDirectToolNames: [...promptCacheToolNames], amadeusCatalogToolNames: input.readAmadeusCatalog() }, {',
  ], [
    '\t\tsetActiveSessionSystemPrompt,\n\t\tapplyPromptBuildToolsAllow: (toolsAllow) => {',
    `\t\tsetActiveSessionSystemPrompt,
		readAmadeusCatalog: () => {
			if (!prepared.toolCatalog.deferredDirectoryToolsCallable) return [];
			const { liveAllowedToolNames } = prepared.toolCatalog.toolSearchRunPlan;
			const entries = prepared.toolBase.toolSearchCatalogRef?.current?.entries ?? [];
			return entries.map((entry) => entry.name).filter((name) => liveAllowedToolNames.has(name));
		},
		applyPromptBuildToolsAllow: (toolsAllow) => {`,
  ], [
    '\t\ttrigger: attempt.trigger,\n\t\tinputProvenance: attempt.inputProvenance,\n\t\t...buildAgentHookContextChannelFields(attempt),',
    `\t\ttrigger: attempt.trigger,
		inputProvenance: attempt.inputProvenance,
		amadeusMessageId: attempt.currentMessageId,
		amadeusSenderIsOwner: attempt.senderIsOwner === true,
		...buildAgentHookContextChannelFields(attempt),`,
  ], [
    '\t\t\t\tsuccess: !lifecycleForAgentEnd.aborted && !promptError,\n\t\t\t\terror: agentEndError,',
    `\t\t\t\tsuccess: !lifecycleForAgentEnd.aborted && !promptError,
				amadeusMessageId: attempt.currentMessageId,
				amadeusAttemptAccepted: !promptError && !lifecycleForAgentEnd.aborted && !lifecycleForAgentEnd.timedOut
					&& !yieldAborted && settled.currentAttemptAssistant?.stopReason === "stop",
				error: agentEndError,`,
  ]],
  'dispatch-from-config-CmAXENud.mjs': [extendPatch(
    '\t\t\tisGroup: state.hookState.hookContext.isGroup,\n\t\t\ttimestamp: state.hookState.hookContext.timestamp',
    `\t\t\tisGroup: state.hookState.hookContext.isGroup,
			amadeusHabitatNative: {
				body: state.ctx.BodyForCommands ?? state.ctx.CommandBody ?? state.ctx.RawBody,`,
    `\t\t\t\tunchanged: typeof state.ctx.RawBody === "string" && state.ctx.RawBody === (state.ctx.BodyForCommands ?? state.ctx.CommandBody),`,
    `\t\t\t\ttranscript: state.inboundAudio ? state.ctx.Transcript : void 0,
				audio: state.inboundAudio,
				transport: state.ctx.AmadeusHabitatWhatsAppEvent,
				provenance: state.ctx.InputProvenance?.kind
			},
			timestamp: state.hookState.hookContext.timestamp`,
  )],
  'get-reply-DlAuUdnm.mjs': [[
    '\t\tenableLocalPathSelfServe = mediaResult?.enableLocalPathSelfServe;\n\t}',
    `\t\tenableLocalPathSelfServe = mediaResult?.enableLocalPathSelfServe;
		if (finalized.Transcript && hasInboundAudio(finalized)) await globalThis.__amadeusHabitatTranscriptV1?.(
			finalized.SessionKey, finalized.MessageSidFull ?? finalized.MessageSid, finalized.Transcript
		);
	}`,
  ]],
  'openclaw-tools-Bo9W_tg_.mjs': [[
    '\t\t\tsenderIsOwner: options?.senderIsOwner,\n\t\t\tconversationReadOrigin:',
    `\t\t\tsenderIsOwner: options?.senderIsOwner,
			amadeusHabitatMessageId: options?.currentMessageId,
			amadeusHabitatRunId: options?.runId,
			conversationReadOrigin:`,
  ]],
  'agent-tools-DXxcrXNI.mjs': [[
    '\treturn finalizeAgentTools({\n\t\ttools: filterRequesterYieldTools(authorizedTools, executionSessionKey),',
    `\tconst habitatTools = globalThis.__amadeusHabitatToolPolicyV1?.({
		agentId: executionAgentId,
		sessionKey: executionSessionKey,
		runId: options?.runId,
		messageId: options?.currentMessageId,
		channel: resolveGatewayMessageChannel(options?.messageChannel ?? options?.messageProvider),
		accountId: options?.agentAccountId,
		senderId: options?.senderId,
		senderIsOwner: options?.senderIsOwner
	});
	const turnTools = habitatTools ? authorizedTools.filter((tool) => habitatTools.includes(tool.name)) : authorizedTools;
	return finalizeAgentTools({
		tools: filterRequesterYieldTools(turnTools, executionSessionKey),`,
  ]],
};

const names = Object.keys(patches);
const whatsAppMonitor = 'monitor-DaIAK4fT.js';

function extendPatch(before, prefix, field, suffix, ...extras) {
  const fields = [field, ...extras];
  const version = (count) => [prefix, ...fields.slice(0, count), suffix].join('\n');
  return [before, version(fields.length), ...fields.map((_, i) => version(i))];
}

patches[whatsAppMonitor] = [
  extendPatch(
    '\t\tcommandBody,\n\t\tlocation: location ?? void 0,',
    `\t\tcommandBody,
		amadeusHabitatForwarded: messageProjection.some((layer) => {
			const info = extractContextInfo(layer);
			return info?.isForwarded === true || (info?.forwardingScore ?? 0) > 0;
		}),`,
    `\t\tamadeusPlainText: !mediaKind && !mediaPath && !location && !replyContext
			&& messageProjection.length === 1 && messageProjection.every((message) => {
				const info = extractContextInfo(message);
				if (info?.quotedMessage || info?.stanzaId || info?.externalAdReply) return false;
				const text = message.conversation || message.extendedTextMessage?.text;
				if (typeof text !== "string" || text.trim() !== commandBody) return false;
				const field = message.conversation ? "conversation" : "extendedTextMessage";
				return Object.keys(message).every((key) => key === "messageContextInfo" || key === field);
			}),`,
    '\t\tlocation: location ?? void 0,',
  ),
  extendPatch(
    '\t\t\t\tcommandBody: enriched.commandBody,\n\t\t\t\tlocation: enriched.location ?? void 0,',
    `\t\t\t\tcommandBody: enriched.commandBody,
				amadeusHabitatForwarded: enriched.amadeusHabitatForwarded,`,
    '\t\t\t\tamadeusPlainText: enriched.amadeusPlainText,',
    '\t\t\t\tlocation: enriched.location ?? void 0,',
  ),
  [
    '\t\t\t\tTranscript: inbound.context?.transcript,\n\t\t\t\t...inbound.context && "groupSubject"',
    `\t\t\t\tTranscript: inbound.context?.transcript,
				AmadeusHabitatWhatsAppEvent: inbound.context?.amadeusHabitatWhatsAppEvent,
				...inbound.context && "groupSubject"`,
  ],
  extendPatch(
    '\t\t\ttranscript: params.transcript,\n\t\t\tgroupSubject:',
    `\t\t\ttranscript: params.transcript,
			amadeusHabitatWhatsAppEvent: {`,
    `\t\t\t\tplainText: params.msg.payload.amadeusPlainText === true && params.msg.payload.amadeusHabitatForwarded === false
					&& params.msg.event.isBatched !== true && params.command?.body === params.msg.payload.commandBody,`,
    `\t\t\t\tforwarded: params.msg.payload.amadeusHabitatForwarded,
				fromMe: params.msg.platform.fromMe,
				batched: params.msg.event.isBatched === true,
				senderE164: params.sender.e164
			},
			groupSubject:`,
    '\t\t\t\t...params.msg.amadeusSingleText && { singleText: params.msg.amadeusSingleText },',
    '\t\t\t\t...params.msg.admission?.conversation?.kind === "group" && { groupJid: params.msg.admission.conversation.id },',
    '\t\t\t\t...params.msg.admission?.conversation?.kind === "group" && params.msg.amadeusSelfMention === true && params.msg.event.isBatched !== true && { selfMention: true },',
    '\t\t\t\t...params.msg.admission?.conversation?.kind === "group" && { senderJid: params.msg.platform.senderJid },',
  ),
];

export function patchWhatsAppTransport(root, apply) {
  const files = readdirSync(root).flatMap((project) => {
    const file = resolve(root, project, 'node_modules/@openclaw/whatsapp/dist', whatsAppMonitor);
    return existsSync(file) ? [file] : [];
  });
  if (files.length !== 1) throw new Error('Expected exactly one pinned WhatsApp transport module');
  const file = files[0];
  const original = readFileSync(file, 'utf8');
  const transformed = patchSource(whatsAppMonitor, original);
  if (apply && original !== transformed) {
    const tmp = `${file}.habitat-${process.pid}`;
    const { mode, uid, gid } = statSync(file);
    writeFileSync(tmp, transformed, { flag: 'wx', mode });
    if (process.getuid?.() === 0) chownSync(tmp, uid, gid);
    renameSync(tmp, file);
  }
  return file;
}
export function patchSource(name, source) {
  for (const [before, after, ...previous] of patches[name]) {
    const matches = [before, after, ...previous].filter((anchor) => anchor && source.includes(anchor));
    if (matches.length !== 1 || source.split(matches[0]).length !== 2) throw new Error(`Pinned Habitat context anchor changed: ${name}`);
    if (matches[0] !== after) source = source.replace(matches[0], after);
  }
  return source;
}

export function patchHabitatContext(root, apply) {
  const results = names.map((name) => {
    const file = resolve(root, name);
    return [file, patchSource(name, readFileSync(file, 'utf8'))];
  });
  if (apply) {
    for (const [file, text] of results) writeFileSync(file, text, { flag: constants.O_WRONLY | constants.O_TRUNC | constants.O_NOFOLLOW });
  }
  return results.map(([file]) => file);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const args = process.argv.slice(2);
  const index = args.indexOf('--core-root');
  const whatsappIndex = args.indexOf('--whatsapp-root');
  const apply = args.includes('--apply');
  if (whatsappIndex >= 0 && args[whatsappIndex + 1]) {
    process.stdout.write(`Habitat WhatsApp transport verified: ${patchWhatsAppTransport(args[whatsappIndex + 1], apply)}\n`);
  } else if (index >= 0 && args[index + 1]) {
    for (const file of patchHabitatContext(args[index + 1], apply)) process.stdout.write(`Habitat context verified: ${file}\n`);
  } else throw new Error('Expected --core-root or --whatsapp-root path [--apply]');
}
