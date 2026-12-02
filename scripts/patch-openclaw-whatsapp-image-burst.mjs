#!/usr/bin/env node
// Pinned @openclaw/whatsapp 2026.9.4: a multi-image send arrives as one parent
// `albumMessage {expectedImageCount}` plus one image message per picture, each
// tagged `messageContextInfo.messageAssociation {MEDIA_ALBUM, parentMessageKey}`.
// Every image used to start its own turn (the phone also uploads them seconds
// apart). Hold only album children, keyed by their parent, until the expected
// count has arrived (short timeout as a fallback) and dispatch ONE turn with
// all images. Single images carry no association and are never delayed.
import { chmod, readdir, readFile, rename, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const MARKER = 'amadeus-whatsapp-image-album-v6';
// The parent announces how many images to wait for; wait for all of them (their
// downloads can be many seconds apart) up to a generous cap. Without an
// announcement fall back to a quiet window.
export const ALBUM_QUIET_MS = 12_000;
export const ALBUM_MAX_MS = 20_000;
export const ALBUM_EXPECTED_MAX_MS = 45_000;
export const HD_DUP_WINDOW_MS = 15_000;

const helpers = `// ${MARKER}
const AMADEUS_ALBUM_QUIET_MS = ${ALBUM_QUIET_MS};
const AMADEUS_ALBUM_MAX_MS = ${ALBUM_MAX_MS};
const AMADEUS_ALBUM_EXPECTED_MAX_MS = ${ALBUM_EXPECTED_MAX_MS};
const AMADEUS_HD_DUP_WINDOW_MS = ${HD_DUP_WINDOW_MS};
const AMADEUS_PAIRED_ASSOCIATION_TYPES = new Set([
	5, "HD_VIDEO_DUAL_UPLOAD",
	10, "HD_IMAGE_DUAL_UPLOAD",
	12, "MOTION_PHOTO",
	19, "HEVC_VIDEO_DUAL_UPLOAD",
]);
const AMADEUS_PAIRED_CHILD_MEDIA_TYPES = new Set([
	2, "HD_VIDEO_CHILD",
	4, "HD_IMAGE_CHILD",
	6, "MOTION_PHOTO_CHILD",
	8, "HEVC_VIDEO_CHILD",
]);
const amadeusAlbumParents = new Map();
const amadeusRecentSingleImages = new Map();
function amadeusNextWrappedMessage(message) {
	const wrapper = message?.ephemeralMessage
		?? message?.viewOnceMessage
		?? message?.documentWithCaptionMessage
		?? message?.viewOnceMessageV2
		?? message?.viewOnceMessageV2Extension
		?? message?.editedMessage
		?? message?.associatedChildMessage
		?? message?.groupStatusMessage
		?? message?.groupStatusMessageV2;
	return wrapper?.message;
}
function amadeusMessageChain(message) {
	const chain = [];
	let current = message;
	for (let depth = 0; current && typeof current === "object" && depth < 6; depth++) {
		chain.push(current);
		const next = amadeusNextWrappedMessage(current);
		if (!next || chain.includes(next)) break;
		current = next;
	}
	return chain;
}
function amadeusUnwrapMessage(message) {
	const chain = amadeusMessageChain(message);
	return chain.length > 0 ? chain[chain.length - 1] : message;
}
function amadeusAssociationOf(raw) {
	for (const layer of amadeusMessageChain(raw?.message)) {
		const association = layer?.messageContextInfo?.messageAssociation;
		if (association) return association;
	}
	return void 0;
}
function amadeusIsPairedCompanionMessage(msg) {
	if (!msg || msg.key?.fromMe) return false;
	const remoteJid = msg.key?.remoteJid?.trim();
	if (!remoteJid || amadeusAlbumIdOf(msg)) return false;
	const chain = amadeusMessageChain(msg.message);
	if (chain.length === 0) return false;
	const sender = (msg.key?.participant ?? remoteJid).trim();
	const senderKey = \`\${remoteJid}\\u0000\${sender}\`;
	const now = Date.now();
	for (const [k, v] of amadeusRecentSingleImages) if (now - v.at > AMADEUS_HD_DUP_WINDOW_MS) amadeusRecentSingleImages.delete(k);
	const association = amadeusAssociationOf(msg);
	if (association && AMADEUS_PAIRED_ASSOCIATION_TYPES.has(association.associationType)) {
		amadeusRecentSingleImages.delete(senderKey);
		amadeusAlbumLog(\`skipped paired association=\${String(association.associationType)} parent=\${association.parentMessageKey?.id ?? "?"} in \${remoteJid}\`);
		return true;
	}
	const content = chain[chain.length - 1];
	const mediaNode = content?.imageMessage ?? content?.videoMessage ?? content?.ptvMessage ?? content?.documentMessage;
	const pairedMediaType = mediaNode?.contextInfo?.pairedMediaType;
	if (pairedMediaType !== void 0 && pairedMediaType !== null && AMADEUS_PAIRED_CHILD_MEDIA_TYPES.has(pairedMediaType)) {
		amadeusRecentSingleImages.delete(senderKey);
		amadeusAlbumLog(\`skipped pairedMediaType=\${String(pairedMediaType)} id=\${msg.key?.id ?? "?"} in \${remoteJid}\`);
		return true;
	}
	if (chain.some((layer) => Boolean(layer?.associatedChildMessage?.message))) {
		amadeusRecentSingleImages.delete(senderKey);
		amadeusAlbumLog(\`skipped associatedChildMessage id=\${msg.key?.id ?? "?"} in \${remoteJid}\`);
		return true;
	}
	const prev = amadeusRecentSingleImages.get(senderKey);
	const img = content?.imageMessage;
	if (img) {
		const width = Number(img.width ?? 0);
		const height = Number(img.height ?? 0);
		if (!(width > 0 && height > 0)) return false;
		const caption = typeof img.caption === "string" ? img.caption.trim() : "";
		if (prev && now - prev.at <= AMADEUS_HD_DUP_WINDOW_MS && prev.caption === caption) {
			const ratioDiff = Math.abs(prev.width / prev.height - width / height);
			const prevMax = Math.max(prev.width, prev.height);
			const curMax = Math.max(width, height);
			if (ratioDiff <= 0.02 && prev.width !== width && prev.height !== height && Math.max(prevMax, curMax) / Math.min(prevMax, curMax) >= 1.2) {
				amadeusRecentSingleImages.delete(senderKey);
				amadeusAlbumLog(\`deduped dual-quality image \${prev.width}x\${prev.height} -> \${width}x\${height} in \${remoteJid}\`);
				return true;
			}
		}
		amadeusRecentSingleImages.set(senderKey, { width, height, caption, at: now });
		return false;
	}
	const vid = content?.videoMessage;
	if (vid && prev && now - prev.at <= AMADEUS_HD_DUP_WINDOW_MS) {
		const seconds = Number(vid.seconds ?? 0);
		const width = Number(vid.width ?? 0);
		const height = Number(vid.height ?? 0);
		const caption = typeof vid.caption === "string" ? vid.caption.trim() : "";
		const ratioMatch = !(width > 0 && height > 0) || Math.abs(prev.width / prev.height - width / height) <= 0.03;
		if (seconds > 0 && seconds <= 4 && (caption === "" || caption === prev.caption) && ratioMatch) {
			amadeusRecentSingleImages.delete(senderKey);
			amadeusAlbumLog(\`skipped companion motion clip \${width}x\${height} (\${seconds}s) in \${remoteJid}\`);
			return true;
		}
	}
	return false;
}
// Child images name their album; the parent message announces the expected count.
function amadeusAlbumIdOf(raw) {
	const association = amadeusAssociationOf(raw);
	if (!association) return void 0;
	const type = association.associationType;
	if (type !== 1 && type !== "MEDIA_ALBUM") return void 0;
	const parentId = association.parentMessageKey?.id;
	return parentId ? \`\${raw.key?.remoteJid ?? ""}:\${parentId}\` : void 0;
}
function amadeusRememberAlbumParent(raw) {
	const album = amadeusUnwrapMessage(raw?.message)?.albumMessage;
	const id = raw?.key?.id;
	if (!album || !id) return;
	const expected = Number(album.expectedImageCount ?? 0) + Number(album.expectedVideoCount ?? 0);
	if (!(expected > 0)) return;
	const now = Date.now();
	for (const [key, value] of amadeusAlbumParents) if (now - value.at > 600000) amadeusAlbumParents.delete(key);
	amadeusAlbumParents.set(\`\${raw.key?.remoteJid ?? ""}:\${id}\`, { expected, at: now });
}
function amadeusIsAlbumChild(msg) {
	return Boolean(msg?.payload?.albumId) && Boolean(msg?.payload?.media);
}
function amadeusAlbumWindowMs(configured, startedAt, now, expected) {
	if (expected !== void 0) return Math.max(configured, Math.max(1, startedAt + AMADEUS_ALBUM_EXPECTED_MAX_MS - now));
	return Math.max(configured, Math.max(1, Math.min(AMADEUS_ALBUM_QUIET_MS, startedAt + AMADEUS_ALBUM_MAX_MS - now)));
}
// The durable ingress lane is the chat; a deferred (held) turn keeps its lane busy until adoption,
// so sibling album images would not even be processed until the first one was flushed.
// Every album image gets a lane of its own so they all reach the debouncer together.
function amadeusAlbumLaneKey(message, remoteJid) {
	const albumId = amadeusAlbumIdOf(message);
	return albumId ? \`album:\${albumId}:\${message.key?.id ?? ""}\` : remoteJid;
}
function amadeusInspectForClaim(facts, message, context) {
	const remoteJid = message?.key?.remoteJid?.trim();
	if (context?.phase === "claim" && remoteJid && context.claimedLaneKey === remoteJid) return { ...facts, laneKey: remoteJid };
	return facts;
}
function amadeusAlbumLog(text) {
	try { console.info(\`[amadeus-album] \${text}\`); } catch {}
}
function amadeusPayloadMediaList(payload) {
	if (Array.isArray(payload?.mediaList) && payload.mediaList.length > 0) return payload.mediaList;
	return payload?.media ? [payload.media] : void 0;
}
`;

function replaceOnce(source, before, after, label) {
  const count = source.split(before).length - 1;
  if (count !== 1) throw new Error(`${label} anchor count=${count}`);
  return source.replace(before, after);
}

export function patchWhatsAppMonitorSource(original) {
  if (original.includes(MARKER)) return original;
  let result = replaceOnce(original, 'function createWhatsAppInboundMessageDebouncer(options) {', `${helpers}function createWhatsAppInboundMessageDebouncer(options) {`, 'debouncer helper insertion');
  result = replaceOnce(result, '\t\tlaneKey: remoteJid\n\t};', '\t\tlaneKey: amadeusAlbumLaneKey(message, remoteJid)\n\t};', 'album ingress lane');
  result = replaceOnce(result, 'inspect: (admission) => inspectWhatsAppIngressMessage(admission.message),', 'inspect: (admission, context) => amadeusInspectForClaim(inspectWhatsAppIngressMessage(admission.message), admission.message, context),', 'album claim inspect');
  result = replaceOnce(result, 'const pendingKeys = /* @__PURE__ */ new Map();', 'const pendingKeys = /* @__PURE__ */ new Map();\n\tconst amadeusAlbumState = /* @__PURE__ */ new Map();', 'album state');
  result = replaceOnce(result, '\t\tconst message = {\n\t\t\t...input,\n\t\t\tdebounceMs: options.resolveDebounceMs()\n\t\t};\n\t\tconst key = buildKey(message);', '\t\tconst configuredDebounceMs = options.resolveDebounceMs();\n\t\tconst message = {\n\t\t\t...input,\n\t\t\tdebounceMs: configuredDebounceMs\n\t\t};\n\t\tconst baseKey = buildKey(message);\n\t\tconst albumChild = Boolean(baseKey) && amadeusIsAlbumChild(input);\n\t\tconst key = albumChild ? `${baseKey}\\u0000album:${input.payload.albumId}` : baseKey;\n\t\tlet albumComplete = false;\n\t\tif (albumChild) {\n\t\t\tconst state = amadeusAlbumState.get(key) ?? { startedAt: Date.now(), count: 0 };\n\t\t\tstate.count++;\n\t\t\tamadeusAlbumState.set(key, state);\n\t\t\tconst expected = amadeusAlbumParents.get(input.payload.albumId)?.expected;\n\t\t\talbumComplete = expected !== void 0 && state.count >= expected;\n\t\t\tmessage.debounceMs = amadeusAlbumWindowMs(configuredDebounceMs, state.startedAt, Date.now(), expected);\n\t\t\tamadeusAlbumLog(`image ${state.count}/${expected ?? \'?\'} wait=${albumComplete ? 0 : message.debounceMs}ms`);\n\t\t}', 'album child key and window');
  result = replaceOnce(result, '\t\tawait debouncer.enqueue(message);\n\t};', '\t\tawait debouncer.enqueue(message);\n\t\tif (albumComplete) {\n\t\t\tamadeusAlbumState.delete(key);\n\t\t\tawait debouncer.flushKey(key);\n\t\t}\n\t};', 'album complete flush');
  result = replaceOnce(result, 'for (const entry of entries) releaseKey(entry);', 'for (const entry of entries) {\n\t\t\t\treleaseKey(entry);\n\t\t\t\tif (entry.debounceKey) amadeusAlbumState.delete(entry.debounceKey);\n\t\t\t}', 'album state release');
  result = replaceOnce(result, '\t\t\t\t\t\t\t\t...last.payload,\n\t\t\t\t\t\t\t\tbody: combinedBody,', '\t\t\t\t\t\t\t\t...last.payload,\n\t\t\t\t\t\t\t\tmediaList: orderedEntries.flatMap((entry) => amadeusPayloadMediaList(entry.payload) ?? []),\n\t\t\t\t\t\t\t\tbody: combinedBody,', 'merged album media list');
  result = replaceOnce(result, 'const shouldDebounce = (msg) => shouldDebounceTextInbound({', 'const shouldDebounce = (msg) => amadeusIsAlbumChild(msg) || shouldDebounceTextInbound({', 'album debounce gate');
  result = replaceOnce(result, '\t\t\t\tchannelStructuredContext: channelStructuredContext.length > 0 ? channelStructuredContext : void 0,\n\t\t\t\tmedia\n\t\t\t},', '\t\t\t\tchannelStructuredContext: channelStructuredContext.length > 0 ? channelStructuredContext : void 0,\n\t\t\t\tmedia,\n\t\t\t\talbumId: media ? amadeusAlbumIdOf(msg) : void 0\n\t\t\t},', 'album id on inbound payload');
  result = replaceOnce(result, '\t\tfor (const msg of upsert.messages ?? []) {\n\t\t\trememberBaileysMessage(msg.key?.remoteJid, msg.key?.id, msg.message);', '\t\tfor (const msg of upsert.messages ?? []) {\n\t\t\tamadeusRememberAlbumParent(msg);\n\t\t\tif (amadeusIsPairedCompanionMessage(msg)) continue;\n\t\t\trememberBaileysMessage(msg.key?.remoteJid, msg.key?.id, msg.message);', 'album parent announcement');
  result = replaceOnce(result, 'const media = await toInboundMediaFactsWithMetadata(params.msg.payload.media ? [{\n\t\tpath: params.msg.payload.media?.path,\n\t\turl: params.msg.payload.media?.url ?? params.msg.payload.media?.path,\n\t\tcontentType: params.msg.payload.media?.type,\n\t\tkind: params.msg.payload.media?.kind\n\t}] : void 0,', 'const media = await toInboundMediaFactsWithMetadata(amadeusPayloadMediaList(params.msg.payload)?.map((item) => ({\n\t\tpath: item.path,\n\t\turl: item.url ?? item.path,\n\t\tcontentType: item.type,\n\t\tkind: item.kind\n\t})),', 'inbound media facts');
  return result;
}

async function findMonitorModules(dir) {
  const found = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isFile() && /^monitor-.*\.js$/u.test(entry.name)) {
      const text = await readFile(path, 'utf8');
      if (text.includes('function createWhatsAppInboundMessageDebouncer(')) found.push(path);
    } else if (entry.isDirectory() && !entry.isSymbolicLink()) {
      found.push(...await findMonitorModules(path));
    }
  }
  return found;
}

async function main(argv) {
  if (argv.length !== 1) throw new Error('usage: patch-openclaw-whatsapp-image-burst.mjs <whatsapp-projects-root>');
  const paths = await findMonitorModules(argv[0]);
  if (paths.length === 0) throw new Error('pinned WhatsApp monitor module missing');
  let applied = 0;
  for (const path of paths) {
    const original = await readFile(path, 'utf8');
    const patched = patchWhatsAppMonitorSource(original);
    if (patched === original) continue;
    const temporary = `${path}.image-burst-${process.pid}`;
    const mode = (await stat(path)).mode & 0o777;
    await writeFile(temporary, patched);
    await chmod(temporary, mode);
    await rename(temporary, path);
    applied++;
  }
  console.log(`WHATSAPP_IMAGE_BURST_PATCH=${applied > 0 ? 'applied' : 'already-applied'}`);
}

// Deployment pipes this file to `node -`, where argv[1] is "-" and there is no file URL.
function isEntrypoint() {
  if (process.argv[1] === '-') return true;
  try { return Boolean(process.argv[1]) && fileURLToPath(import.meta.url) === process.argv[1]; } catch { return false; }
}

if (isEntrypoint()) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(`WHATSAPP_IMAGE_BURST_PATCH=failed ${error.message}`);
    process.exitCode = 1;
  });
}
