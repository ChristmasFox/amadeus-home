#!/usr/bin/env node
import { chownSync, constants, existsSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const patches = {
  'dispatch-from-config-CmAXENud.mjs': [[
    '\t\t\tisGroup: state.hookState.hookContext.isGroup,\n\t\t\ttimestamp: state.hookState.hookContext.timestamp',
    `\t\t\tisGroup: state.hookState.hookContext.isGroup,
			amadeusHabitatNative: {
				body: state.ctx.BodyForCommands ?? state.ctx.CommandBody ?? state.ctx.RawBody,
				transcript: state.inboundAudio ? state.ctx.Transcript : void 0,
				audio: state.inboundAudio,
				transport: state.ctx.AmadeusHabitatWhatsAppEvent,
				provenance: state.ctx.InputProvenance?.kind
			},
			timestamp: state.hookState.hookContext.timestamp`,
  ]],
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
patches[whatsAppMonitor] = [
  [
    '\t\tcommandBody,\n\t\tlocation: location ?? void 0,',
    `\t\tcommandBody,
		amadeusHabitatForwarded: messageProjection.some((layer) => {
			const info = extractContextInfo(layer);
			return info?.isForwarded === true || (info?.forwardingScore ?? 0) > 0;
		}),
		location: location ?? void 0,`,
  ],
  [
    '\t\t\t\tcommandBody: enriched.commandBody,',
    `\t\t\t\tcommandBody: enriched.commandBody,
				amadeusHabitatForwarded: enriched.amadeusHabitatForwarded,`,
  ],
  [
    '\t\t\t\tTranscript: inbound.context?.transcript,',
    `\t\t\t\tTranscript: inbound.context?.transcript,
				AmadeusHabitatWhatsAppEvent: inbound.context?.amadeusHabitatWhatsAppEvent,`,
  ],
  [
    '\t\t\ttranscript: params.transcript,\n\t\t\tgroupSubject:',
    `\t\t\ttranscript: params.transcript,
			amadeusHabitatWhatsAppEvent: {
				forwarded: params.msg.payload.amadeusHabitatForwarded,
				fromMe: params.msg.platform.fromMe,
				batched: params.msg.event.isBatched === true,
				senderE164: params.sender.e164
			},
			groupSubject:`,
  ],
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
  for (const [before, after] of patches[name]) {
    if (source.split(after).length === 2) continue;
    if (source.split(before).length !== 2) throw new Error(`Pinned Habitat context anchor changed: ${name}`);
    source = source.replace(before, after);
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
