#!/usr/bin/env node
// Pin to the 2026.9.4 WhatsApp send-api boundary so every active WhatsApp account
// exposes a direct Status (status@broadcast) and group-image sender on globalThis.
import { createHash } from 'node:crypto';
import { readdir, readFile, writeFile, rename, stat, chmod } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const MARKER = 'amadeus-whatsapp-status-v3';
const ANCHOR = 'function createWebSendApi(params) {';
const AFTER_BRIDGE = '\n\tconst resolveOutboundJid = ';
// The npm module persists across releases. Only replace the exact v1 bridge.
const V1_SHA256 = 'bcadd476bdfaa9e59b5a1da1d47dd4bb45ca62c0f0945c697b2961ec12295f40';
const INSERTION = `function createWebSendApi(params) {
\t// ${MARKER}
\tif (params?.defaultAccountId && params?.sock?.sendMessage) {
\t\t(globalThis.__amadeusWhatsAppStatusSendersV1 ??= new Map()).set(params.defaultAccountId, {
\t\t\tresolveGroupMentions: (groupId, text) => resolveMentions(groupId, text),
\t\t\tselfJid: () => {
\t\t\t\tconst raw = String(params.sock?.user?.id ?? '').split(/[:@]/u)[0].replace(/\\D/gu, '');
\t\t\t\treturn raw ? \`\${raw}@s.whatsapp.net\` : undefined;
\t\t\t},
\t\t\tsendStatus: async (content, statusJidList) => params.sock.sendMessage('status@broadcast', content, { statusJidList }),
\t\t\tsendGroupImage: async (groupId, image, caption = '', nameCaption) => {
\t\t\t\tconst resolved = await resolveMentions(groupId, caption);
\t\t\t\tconst unresolved = /@\\+\\d{7,}/u.test(resolved.text);
\t\t\t\tconst text = unresolved
\t\t\t\t\t? (typeof nameCaption === 'string' ? nameCaption : caption).replace(/@\\+?\\d{7,}/gu, '群友')
\t\t\t\t\t: resolved.text;
\t\t\t\treturn params.sock.sendMessage(groupId, {
\t\t\t\t\timage,
\t\t\t\t\tmimetype: 'image/png',
\t\t\t\t\t...(text ? { caption: text } : {}),
\t\t\t\t\t...(!unresolved && resolved.mentionedJids.length ? { mentions: resolved.mentionedJids } : {}),
\t\t\t\t});
\t\t\t},
\t\t});
\t}`;

export function patch(source) {
  const start = source.indexOf(ANCHOR);
  const end = source.indexOf(AFTER_BRIDGE, start);
  if (start < 0 || start !== source.lastIndexOf(ANCHOR) || end < 0 ||
      !source.slice(end).includes('const resolveMentions = async (jid, text) => params.resolveOutboundMentions')) {
    throw new Error('pinned WhatsApp send-api anchor mismatch');
  }
  const current = source.slice(start, end);
  if (current === INSERTION) return source;
  const v2 = INSERTION.replace(MARKER, 'amadeus-whatsapp-status-v2').replace('\t\t\tresolveGroupMentions: (groupId, text) => resolveMentions(groupId, text),\n', '');
  if (current !== ANCHOR && current !== v2 && createHash('sha256').update(current).digest('hex') !== V1_SHA256) {
    throw new Error('unrecognized WhatsApp status bridge');
  }
  return source.slice(0, start) + INSERTION + source.slice(end);
}

async function locate(root, matches = []) {
  for (const entry of await readdir(root, { withFileTypes: true })) {
    const path = join(root, entry.name);
    if (entry.isDirectory() && !entry.isSymbolicLink() && entry.name !== 'baileys') await locate(path, matches);
    else if (entry.isFile() && /^send-api-.*\.js$/u.test(entry.name) && (await readFile(path, 'utf8')).includes(ANCHOR)) matches.push(path);
  }
  return matches;
}

export async function main(root, verifyOnly = false) {
  if (!root) throw new Error('provide WhatsApp package root');
  const paths = await locate(root);
  if (paths.length !== 1) throw new Error(`expected one WhatsApp send-api, found ${paths.length}`);
  const path = paths[0], original = await readFile(path, 'utf8'), result = patch(original);
  if (verifyOnly) {
    if (result !== original) throw new Error('WhatsApp status bridge needs an upgrade');
    console.log('WHATSAPP_STATUS_BRIDGE=verified');
    return;
  }
  if (result !== original) {
    const tmp = `${path}.status-tmp-${process.pid}`;
    await writeFile(tmp, result);
    await chmod(tmp, (await stat(path)).mode & 0o777);
    await rename(tmp, path);
  }
  console.log('WHATSAPP_STATUS_BRIDGE=installed');
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) await main(process.argv[2], process.argv.includes('--verify'));
