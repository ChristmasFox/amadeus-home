#!/usr/bin/env node
// Pin to the 2026.9.4 WhatsApp group-gating boundary. Keep external AI admission separate from normal group activation.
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
const SAUL_MARKER = 'amadeus-saul-single-reply-v1';
// One shared allowance per group, independent of the local companion mention chain.
// Check before audio preflight, then claim synchronously after normal group gating.
export const SAUL_HELPER = `// ${SAUL_MARKER}
function amadeusSaulAdmission(params, group, sender, self, accountId) {
  const peer = globalThis.__amadeusDeliveryBoundaryV2_20260930?.saulForGroup?.(group);
  if (!peer) return;
  const states = globalThis.__amadeusSaulAdmissionV1 ??= new Map();
  let state = states.get(group);
  if (!state) {
    state = { used: false, last: 0, seen: new Set() };
    states.set(group, state);
  }
  const event = params.msg.event;
  const timestamp = Number(event.timestamp) || 0;
  if (identitiesOverlap(sender, peer) || identitiesOverlap({ jid: params.msg.platform.senderJid }, peer)) {
    if (state.used || !event.id || state.seen.has(event.id) || (timestamp && timestamp < state.last)) return false;
    // Companion accounts should not transcribe an unaddressed copy of Saul's voice.
    if (accountId !== "secondary" && !getMentionIdentities(params.msg, params.authDir).some(m => identitiesOverlap(self, m))) return false;
    return () => {
      if (state.used || state.seen.has(event.id) || (timestamp && timestamp < state.last)) return false;
      state.used = true;
      amadeusNoteSaulEvent(state, event.id, timestamp);
      return true;
    };
  }
  if (!event.id || state.seen.has(event.id) || (timestamp && timestamp < state.last)) return;
  if (!state.used) {
    // A second account may see this message after Saul consumes the slot.
    amadeusNoteSaulEvent(state, event.id, timestamp);
    return;
  }
  // Only verified non-bot senders can rearm. A missing linked identity must
  // never silence local chat or turn a bot into a human reset.
  if (!sender?.lid && !sender?.e164 && !sender?.jid) return;
  for (const id of ["secondary", "okabe", "mayuri"]) {
    if (params.cfg.channels?.whatsapp?.accounts?.[id]?.enabled !== true) continue;
    try {
      const local = readWebSelfId(resolveWhatsAppAccount({ cfg: params.cfg, accountId: id }).authDir);
      if (!(sender.lid && local.lid || sender.e164 && local.e164 || sender.jid && local.jid) || identitiesOverlap(sender, local)) return;
    } catch { return; }
  }
  state.used = false;
  amadeusNoteSaulEvent(state, event.id, timestamp);
}
function amadeusNoteSaulEvent(state, id, timestamp) {
  state.last = Math.max(state.last, timestamp);
  state.seen.add(id);
  if (state.seen.size > 128) state.seen.delete(state.seen.values().next().value);
}
`;
const ENTER = '\tconst claimSaulReply = amadeusSaulAdmission(params, conversationId, sender, self, admission.accountId);\n\tif (claimSaulReply === false) return { shouldProcess: false };';
const CLAIM = '\tif (claimSaulReply && !claimSaulReply()) return { shouldProcess: false };';
const START = 'async function applyGroupGating(params) {';
const END = '\treturn { shouldProcess: true };\n}';

const PAIR_MARKER = 'amadeus-group-voice-pair-v2';
export const PAIR_HELPER = String.raw`// ${PAIR_MARKER}
const amadeusGroupParts = new Map();
const AMADEUS_PAIR_WINDOW = 4000;
function amadeusGroupBot(cfg, group, sender) {
  const saul = globalThis.__amadeusDeliveryBoundaryV2_20260930?.saulForGroup?.(group, "voice-pair");
  if (saul && identitiesOverlap(sender, saul)) return "saul";
  for (const accountId of ["secondary", "okabe", "mayuri"]) {
    if (cfg.channels?.whatsapp?.accounts?.[accountId]?.enabled !== true) continue;
    const peer = readWebSelfId(resolveWhatsAppAccount({ cfg, accountId }).authDir);
    if (identitiesOverlap(sender, peer)) return accountId;
  }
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
  if (!audio && !quote && !bilingual) return;
  const cfg = options.loadConfig?.() ?? options.cfg;
  const bot = amadeusGroupBot(cfg, inbound.remoteJid, { jid: inbound.participantJid, e164: inbound.senderE164 });
  if (!bot) return;
  const scope = JSON.stringify([options.accountId, inbound.remoteJid, bot]);
  const key = JSON.stringify([options.accountId, inbound.remoteJid, inbound.id]);
  const now = Date.now();
  for (const [id, entry] of amadeusGroupParts) {
    if (now - entry.at > 120000) amadeusGroupParts.delete(id);
  }
  if (amadeusGroupParts.has(key)) return;
  const part = { scope, audio, quote, bilingual, at: now, timestamp: inbound.messageTimestampMs, paired: false };
  for (const other of amadeusGroupParts.values()) {
    if (other.scope !== scope || other.audio === audio || other.paired || now - other.at > AMADEUS_PAIR_WINDOW) continue;
    if (Math.abs(other.timestamp - part.timestamp) > AMADEUS_PAIR_WINDOW) continue;
    if (quote && other.quote ? quote !== other.quote : !(bilingual || other.bilingual)) continue;
    part.paired = other.paired = true;
    other.finish?.();
    break;
  }
  amadeusGroupParts.set(key, part);
  if (amadeusGroupParts.size > 256) amadeusGroupParts.delete(amadeusGroupParts.keys().next().value);
}
function amadeusGroupVoicePaired(accountId, group, msg) {
  const part = amadeusGroupParts.get(JSON.stringify([accountId, group, msg.event.id]));
  if (!part?.audio) return false;
  if (part.paired) return true;
  const remaining = part.at + AMADEUS_PAIR_WINDOW - Date.now();
  if (remaining <= 0) return false;
  if (!part.waiting) part.waiting = new Promise(resolve => {
    const timer = setTimeout(() => resolve(false), remaining);
    part.finish = () => { clearTimeout(timer); resolve(true); };
  });
  return part.waiting;
}
`;
const NORMALIZE = 'finishPreparation(await normalizeInboundMessage(msg), true);';
const OBSERVE = `const amadeusInbound = await normalizeInboundMessage(msg);
					try { if (!skipStaleAppend) amadeusNoteGroupPart(options, msg, amadeusInbound); }
					catch { logWhatsAppVerbose$1(options.verbose, "WhatsApp group voice pairing unavailable"); }
					finishPreparation(amadeusInbound, true);`;
const DROP_PAIR = '\tif (await amadeusGroupVoicePaired(admission.accountId, conversationId, params.msg)) return { shouldProcess: false };';

export function patch(source) {
  let base = patchSaul(source);
  if (base.includes('amadeus-group-voice-pair-v1')) {
    const previous = PAIR_HELPER.replace(PAIR_MARKER, 'amadeus-group-voice-pair-v1').replace('(group, "voice-pair")', '(group)');
    if (base.split(previous).length !== 2) throw new Error('unexpected group voice pairing v1 patch');
    base = base.replace(previous, PAIR_HELPER);
  }
  if (base.includes(PAIR_MARKER)) {
    if (![PAIR_HELPER, OBSERVE, DROP_PAIR].every(part => base.includes(part))) throw new Error('incomplete group voice pairing patch');
    return base;
  }
  if ([NORMALIZE, START, ENTER].some(anchor => base.split(anchor).length !== 2)) throw new Error('pinned group voice pairing anchor mismatch');
  return base.replace(NORMALIZE, OBSERVE).replace(START, PAIR_HELPER + START).replace(ENTER, DROP_PAIR + '\n' + ENTER);
}

function patchSaul(source) {
  if (source.includes(SAUL_MARKER)) {
    if (![SAUL_HELPER, ENTER, CLAIM, MARKER].every(part => source.includes(part))) throw new Error('incomplete Saul admission patch');
    return source;
  }
  const base = patchOkabe(source);
  if (base.split(ANCHOR).length !== 2 || base.split(START).length !== 2 || base.split(END).length !== 2
    || base.indexOf(END) < base.indexOf(ANCHOR)) throw new Error('pinned Saul group admission anchor mismatch');
  return base.replace(START, SAUL_HELPER + START).replace(ANCHOR, ENTER + '\n' + ANCHOR).replace(END, CLAIM + '\n' + END);
}

function patchOkabe(source) {
  if (source.includes(MARKER)) {
    if (!source.includes('amadeusOkabeNativeMentionAllowed(admission.accountId, self, getMentionIdentities(params.msg, params.authDir), identitiesOverlap, shouldBypassMention)')) throw new Error('incomplete Okabe mention patch');
    return source;
  }
  if (source.split(ANCHOR).length !== 2 || source.split('async function applyGroupGating(params) {').length !== 2) throw new Error('pinned WhatsApp group gating anchor mismatch');
  const insertion = `${ANCHOR}\n\tif (!amadeusOkabeNativeMentionAllowed(admission.accountId, self, getMentionIdentities(params.msg, params.authDir), identitiesOverlap, shouldBypassMention)) {\n\t\treturn skipGroupMessageAndStoreHistory(params, "Okabe: no native WhatsApp mention");\n\t}`;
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
