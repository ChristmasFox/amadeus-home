#!/usr/bin/env node
// Pin to the 2026.9.4 WhatsApp send-api boundary so every active WhatsApp account
// exposes a direct Status (status@broadcast) and group-image sender on globalThis.
import { readdir, readFile, writeFile, rename, stat, chmod } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const MARKER = 'amadeus-whatsapp-status-v1';
const ANCHOR = 'function createWebSendApi(params) {';
const INSERTION = `function createWebSendApi(params) {
\t// ${MARKER}
\tif (params?.defaultAccountId && params?.sock?.sendMessage) {
\t\t(globalThis.__amadeusWhatsAppStatusSendersV1 ??= new Map()).set(params.defaultAccountId, {
\t\t\tselfJid: () => {
\t\t\t\tconst raw = String(params.sock?.user?.id ?? '').split(/[:@]/u)[0].replace(/\\D/gu, '');
\t\t\t\treturn raw ? \`\${raw}@s.whatsapp.net\` : undefined;
\t\t\t},
\t\t\tsendStatus: async (content, statusJidList) => params.sock.sendMessage('status@broadcast', content, { statusJidList }),
\t\t\tsendGroupImage: async (groupId, image, caption, mentions = []) => params.sock.sendMessage(groupId, {
\t\t\t\timage,
\t\t\t\tmimetype: 'image/png',
\t\t\t\t...(caption ? { caption } : {}),
\t\t\t\t...(Array.isArray(mentions) && mentions.length ? { mentions } : {}),
\t\t\t}),
\t\t});
\t}`;

export function patch(source) {
  if (source.includes(MARKER)) {
    if (!source.includes('__amadeusWhatsAppStatusSendersV1')) throw new Error('incomplete WhatsApp status patch');
    return source;
  }
  if (source.split(ANCHOR).length !== 2) throw new Error('pinned WhatsApp send-api anchor mismatch');
  return source.replace(ANCHOR, INSERTION);
}

async function locate(root, matches = []) {
  for (const entry of await readdir(root, { withFileTypes: true })) {
    const path = join(root, entry.name);
    if (entry.isDirectory() && !entry.isSymbolicLink() && entry.name !== 'baileys') await locate(path, matches);
    else if (entry.isFile() && /^send-api-.*\.js$/u.test(entry.name) && (await readFile(path, 'utf8')).includes(ANCHOR)) matches.push(path);
  }
  return matches;
}

export async function main(root) {
  if (!root) throw new Error('provide WhatsApp package root');
  const paths = await locate(root);
  if (paths.length !== 1) throw new Error(`expected one WhatsApp send-api, found ${paths.length}`);
  const path = paths[0], original = await readFile(path, 'utf8'), result = patch(original);
  if (result !== original) {
    const tmp = `${path}.status-tmp-${process.pid}`;
    await writeFile(tmp, result);
    await chmod(tmp, (await stat(path)).mode & 0o777);
    await rename(tmp, path);
  }
  console.log('WHATSAPP_STATUS_BRIDGE=installed');
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) await main(process.argv[2]);
