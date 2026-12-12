#!/usr/bin/env node
// Pin to the 2026.9.4 WhatsApp group-gating boundary. Other accounts are unchanged.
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
export function patch(source) {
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
