#!/usr/bin/env node
// Pin to the 2026.9.4 WhatsApp group-gating boundary. Keep external AI admission separate from normal group activation.
import { createHash } from 'node:crypto';
import { readdir, readFile, writeFile, rename, stat, chmod } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const MARKER = 'amadeus-okabe-native-mention-v2';
const ANCHOR = '\tconst shouldBypassMention = owner && hasControlCommand(commandBody, params.cfg);';
export const HELPER = `// ${MARKER}
function amadeusOkabeNativeMentionAllowed(accountId, self, mentions, overlap, shouldBypassMention = false) {
  return accountId !== "okabe" || shouldBypassMention || (Array.isArray(mentions) && mentions.some((mention) => overlap(self, mention)));
}
`;
const START = 'async function applyGroupGating(params) {';

const PAIR_MARKER = 'amadeus-group-voice-pair-v4';
export const PAIR_HELPER = String.raw`// ${PAIR_MARKER}
const amadeusGroupParts = new Map();
const AMADEUS_PAIR_WINDOW = 4000;
const AMADEUS_EXTERNAL_PAIR_WINDOW = 30000;
const AMADEUS_LINK_WINDOW = 120000;
function amadeusGroupBot(cfg, group, sender) {
  const peers = globalThis.__amadeusDeliveryBoundaryV2_20260930?.externalAis?.() ?? [];
  for (const peer of peers) if (identitiesOverlap(sender, peer)) return "external:" + peer.id;
  for (const accountId of ["secondary", "okabe", "mayuri"]) {
    if (cfg.channels?.whatsapp?.accounts?.[accountId]?.enabled !== true) continue;
    const peer = readWebSelfId(resolveWhatsAppAccount({ cfg, accountId }).authDir);
    if (identitiesOverlap(sender, peer)) return accountId;
  }
}
function amadeusSpokenText(value) {
  const english = /English\s*[:：]\s*\**\s*([\s\S]*?)(?=\**中文\s*[:：]|$)/iu.exec(value);
  return (english?.[1] ?? value).toLowerCase().replace(/[^\p{L}\p{N}]/gu, "").slice(0, 2048);
}
function amadeusSameSpeech(a, b) {
  if (!a || !b) return false;
  if (a === b) return true;
  if (Math.min(a.length, b.length) < 24) return false;
  const grams = new Map();
  for (let i = 0; i <= a.length - 3; i++) {
    const key = a.slice(i, i + 3);
    grams.set(key, (grams.get(key) ?? 0) + 1);
  }
  let hits = 0;
  for (let i = 0; i <= b.length - 3; i++) {
    const key = b.slice(i, i + 3);
    const count = grams.get(key);
    if (count) { hits++; grams.set(key, count - 1); }
  }
  return 2 * hits >= 0.85 * (a.length + b.length - 4);
}
function amadeusMatchGroupPart(part) {
  if (part.paired) return;
  let best, rank = 0;
  for (const other of amadeusGroupParts.values()) {
    if (other.scope !== part.scope || other.audio === part.audio || other.paired) continue;
    const gap = Math.max(Math.abs(part.at - other.at), Math.abs(part.timestamp - other.timestamp));
    const linked = part.quote === other.id || other.quote === part.id;
    if (gap > (linked ? AMADEUS_LINK_WINDOW : part.external ? AMADEUS_EXTERNAL_PAIR_WINDOW : AMADEUS_PAIR_WINDOW)) continue;
    const shared = part.quote && other.quote && part.quote === other.quote;
    if (!linked && part.quote && other.quote && !shared) continue;
    const audio = part.audio ? part : other;
    const text = part.audio ? other : part;
    // An already-dispatched voice may be an unrelated standalone message.
    const same = amadeusSameSpeech(audio.spoken, text.spoken);
    const plausible = !audio.seconds || !text.words || (text.words <= audio.seconds * 5 + 5 && audio.seconds <= text.words + 4);
    const score = linked ? 4 : same ? 3 : audio.dispatched && audio.external ? 0
      : shared ? 2 : text.bilingual && (!audio.external || plausible) ? 1 : 0;
    if (score && score >= rank) { best = other; rank = score; }
  }
  if (!best) return;
  const audio = part.audio ? part : best;
  const text = part.audio ? best : part;
  part.paired = best.paired = true;
  if (audio.dispatched) text.drop = true;
  else audio.drop = true;
  audio.finish?.();
}
// Observe admitted upserts outside the serial conversation lane: the voice
// can be waiting in that lane while the associated text arrives.
function amadeusNoteGroupPart(options, msg, inbound) {
  if (!inbound?.group || !inbound.id || msg.key?.fromMe || !inbound.participantJid) return;
  const content = unwrapMessage(msg.message);
  const audio = Boolean(content?.audioMessage);
  const text = content?.extendedTextMessage?.text ?? content?.conversation;
  if (!audio && !text?.trim()) return;
  const quote = extractContextInfo(content)?.stanzaId;
  const bilingual = !audio && /中文[：:]/u.test(text) && /(?:日本語|English)[：:]/iu.test(text);

  const cfg = options.loadConfig?.() ?? options.cfg;
  const bot = amadeusGroupBot(cfg, inbound.remoteJid, { jid: inbound.participantJid, e164: inbound.senderE164 });
  if (!bot) return;
  const external = bot.startsWith("external:");
  if (!external && !audio && !quote && !bilingual) return;
  const scope = JSON.stringify([options.accountId, inbound.remoteJid, bot]);
  const key = JSON.stringify([options.accountId, inbound.remoteJid, inbound.id]);
  const now = Date.now();
  for (const [id, entry] of amadeusGroupParts) {
    if (now - entry.at > AMADEUS_LINK_WINDOW) amadeusGroupParts.delete(id);
  }
  if (amadeusGroupParts.has(key)) return;
  const part = {
    id: inbound.id, scope, external, audio, quote, bilingual, at: now,
    timestamp: inbound.messageTimestampMs ?? now, paired: false, drop: false,
    seconds: content.audioMessage?.seconds,
    words: bilingual ? text.split(/中文[：:]/u)[0].match(/[a-z]+/giu)?.length : undefined,
    spoken: external && !audio ? amadeusSpokenText(text) : undefined,
  };
  amadeusMatchGroupPart(part);
  amadeusGroupParts.set(key, part);
  if (amadeusGroupParts.size > 256) amadeusGroupParts.delete(amadeusGroupParts.keys().next().value);
}
function amadeusGroupVoicePaired(accountId, group, msg) {
  const part = amadeusGroupParts.get(JSON.stringify([accountId, group, msg.event.id]));
  if (!part?.audio || part.paired) return part?.drop === true;
  const remaining = part.at + AMADEUS_PAIR_WINDOW - Date.now();
  if (remaining <= 0) return false;
  if (!part.waiting) part.waiting = new Promise(resolve => {
    const timer = setTimeout(() => resolve(false), remaining);
    part.finish = () => { clearTimeout(timer); resolve(part.drop); };
  });
  return part.waiting;
}
// Only reached after normal group admission. Late captions can now be
// compared with the transcript without delaying standalone voice messages.
function amadeusCommitGroupVoice(accountId, group, msg, transcript) {
  const part = amadeusGroupParts.get(JSON.stringify([accountId, group, msg.event.id]));
  if (!part?.audio || !part.external) return false;
  if (typeof transcript === "string" && transcript.trim()) {
    part.spoken = amadeusSpokenText(transcript);
    amadeusMatchGroupPart(part);
  }
  if (!part.drop && part.spoken) part.dispatched = true;
  return part.drop;
}
`;
const NORMALIZE = 'finishPreparation(await normalizeInboundMessage(msg), true);';
const OBSERVE = `const amadeusInbound = await normalizeInboundMessage(msg);
					try { if (!skipStaleAppend) amadeusNoteGroupPart(options, msg, amadeusInbound); }
					catch { logWhatsAppVerbose$1(options.verbose, "WhatsApp group voice pairing unavailable"); }
					finishPreparation(amadeusInbound, true);`;
const DROP_PAIR = '\tif (await amadeusGroupVoicePaired(admission.accountId, conversationId, params.msg)) return { shouldProcess: false };';

const POST_ASR = '\t\tconst hasBroadcastTargets = !configuredRoute.bindingResolution && Array.isArray(cfg.broadcast?.[peerId]) && cfg.broadcast[peerId].length > 0;';
const COMMIT_VOICE = `		if (conversationKind === "group" && hasAudioBody && amadeusCommitGroupVoice(admission.accountId, conversationId, msg, preflightAudioTranscript)) {
			await clearPreDispatchReaction();
			return;
		}`;
const LEGACY_PAIRS = [
  'cffc9524a613e26c28cc683308df68392d21de5bd7461f1e886bfcdf2d77dc4c',
  'f330cddc0c288409bd0f132da943cdf33a8506cadfed2b7fc18f79b0a1793096',
  '126ef817549167d0cf9f737decc2b46b78bbdc7e3aa176c4ff81f02c32dfe328',
];
export function patch(source) {
  let base = patchOkabe(removeOldSaulQuota(source));
  for (const [index, digest] of LEGACY_PAIRS.entries()) {
    const start = base.indexOf('// amadeus-group-voice-pair-v' + (index + 1));
    if (start < 0) continue;
    const end = base.indexOf(START, start);
    if (createHash('sha256').update(base.slice(start, end)).digest('hex') !== digest ||
        !base.includes(OBSERVE) || !base.includes(DROP_PAIR)) throw new Error('unexpected group voice pairing patch');
    base = base.slice(0, start) + base.slice(end);
    base = base.replace(OBSERVE, NORMALIZE).replace(DROP_PAIR + '\n', '');
  }
  if (base.includes(PAIR_MARKER)) {
    if (![PAIR_HELPER, OBSERVE, DROP_PAIR, COMMIT_VOICE].every(part => base.includes(part))) throw new Error('incomplete group voice pairing patch');
    return base;
  }
  if ([NORMALIZE, START, ANCHOR, POST_ASR].some(anchor => base.split(anchor).length !== 2)) throw new Error('pinned group voice pairing anchor mismatch');
  return base.replace(POST_ASR, COMMIT_VOICE + '\n' + POST_ASR).replace(NORMALIZE, OBSERVE).replace(START, PAIR_HELPER + START).replace(ANCHOR, DROP_PAIR + '\n' + ANCHOR);
}

function removeOldSaulQuota(source) {
  const start = source.indexOf('// amadeus-saul-single-reply-v1');
  if (start < 0) return source;
  const end = source.includes('// amadeus-group-voice-pair-')
    ? source.indexOf('// amadeus-group-voice-pair-', start) : source.indexOf(START, start);
  const digest = createHash('sha256').update(source.slice(start, end)).digest('hex');
  if (digest !== '327ba8ebc165457025ae9f168bc48eb4c8f091d54f67524197cb29a7168939e5') throw new Error('unexpected legacy Saul quota');
  const clean = (source.slice(0, start) + source.slice(end))
    .replace('\tconst claimSaulReply = amadeusSaulAdmission(params, conversationId, sender, self, admission.accountId);\n\tif (claimSaulReply === false) return { shouldProcess: false };\n', '')
    .replace('\tif (claimSaulReply && !claimSaulReply()) return { shouldProcess: false };\n', '');
  if (clean.includes('claimSaulReply') || clean.includes('amadeusSaulAdmission')) throw new Error('incomplete Saul quota removal');
  return clean;
}

function patchOkabe(source) {
  if (source.includes(MARKER)) {
    if (!source.includes('amadeusOkabeNativeMentionAllowed(admission.accountId, self, getMentionIdentities(params.msg, params.authDir), identitiesOverlap, shouldBypassMention)')) throw new Error('incomplete Okabe mention patch');
    return source;
  }
  if (source.split(ANCHOR).length !== 2 || source.split('async function applyGroupGating(params) {').length !== 2) throw new Error('pinned WhatsApp group gating anchor mismatch');
  const insertion = `${ANCHOR}
  if (!shouldBypassMention && typeof amadeusDuelRecipient === "function" && !activationCommand.hasCommand) {
    let duel = amadeusDuelRecipient(params, conversationId, sender);
    // Text turns are seated by the shared intent decision. Okabe can arrive
    // before either other listener, and a stop removes the active game.
    const game = globalThis.__amadeusDeliveryBoundaryV2_20260930?.stickerDuel;
    if (!duel && admission.accountId === "okabe" && game && typeof amadeusIntentRecipient === "function") {
      const id = params.msg.event?.id;
      if (id && game.active?.(conversationId) && !game.turn?.(conversationId, id)) {
        const reply = getReplyContext(params.msg, params.authDir);
        const artist = amadeusArtworkRecipient(params, conversationId, reply, sender);
        if (!artist) await amadeusIntentRecipient(params, conversationId, reply, sender, artist);
      }
      if (id) duel = game.turn?.(conversationId, id)?.account;
    }
    if (duel) {
      if (duel !== admission.accountId) return { shouldProcess: false };
      params.msg.groupMention = { wasMentioned: true, requireMention: true };
      return { shouldProcess: true };
    }
  }\n\tif (!amadeusOkabeNativeMentionAllowed(admission.accountId, self, getMentionIdentities(params.msg, params.authDir), identitiesOverlap, shouldBypassMention)) {\n\t\treturn skipGroupMessageAndStoreHistory(params, "Okabe: no native WhatsApp mention");\n\t}`;
  return source.replace('async function applyGroupGating(params) {', `${HELPER}async function applyGroupGating(params) {`).replace(ANCHOR, insertion);
}
async function locate(root, matches = []) {
  for (const entry of await readdir(root, { withFileTypes: true })) {
    const path = join(root, entry.name);
    if (entry.isDirectory() && !entry.isSymbolicLink() && entry.name !== 'baileys') await locate(path, matches);
    else if (entry.isFile() && /^monitor-.*\.js$/u.test(entry.name) && (await readFile(path, 'utf8')).includes('async function applyGroupGating(params) {')) matches.push(path);
  }
  return matches;
}
export async function main(root) {
  if (!root) throw new Error('provide WhatsApp package root');
  const paths = await locate(root);
  if (paths.length !== 1) throw new Error(`expected one WhatsApp monitor, found ${paths.length}`);
  const path = paths[0], original = await readFile(path, 'utf8'), result = patch(original);
  if (result !== original) {
    const tmp = `${path}.okabe-tmp-${process.pid}`;
    await writeFile(tmp, result); await chmod(tmp, (await stat(path)).mode & 0o777); await rename(tmp, path);
  }
  console.log('OKABE_NATIVE_MENTION=installed');
}
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) await main(process.argv[2]);
