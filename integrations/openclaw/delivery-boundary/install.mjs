#!/usr/bin/env node
import { createHash } from 'node:crypto';
import { gunzipSync } from 'node:zlib';
import { createRequire } from 'node:module';
import { readFile, writeFile, readdir, mkdtemp, rename, chmod, stat, rm } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';

export const PIN = Object.freeze({
  version: '2026.9.4', module: 'monitor-DaIAK4fT.js',
  moduleSha256: 'ff42ea5b1a4c6146cd85bf1ad0cbb01652a3b328173570afc9fb3b7900ae4696',
  archiveSha512: '7165c4691a4802b72141f6a4410860c3c4406104010ad9b11e662274d2209cdc24f897304ca540c370b2aa3c046d747de58f8af2dd12588641f32a0c79c06c06',
});
function parser(hostRoot) { return createRequire(join(hostRoot, 'package.json'))('acorn'); }
export function installSource(original, template, hostRoot, statusTemplate) {
  if (createHash('sha256').update(original).digest('hex') !== PIN.moduleSha256) throw new Error('pinned_whatsapp_module_digest_mismatch');
  const ast = parser(hostRoot).parse(original, { ecmaVersion: 'latest', sourceType: 'module' });
  const nodes = ast.body.filter((node) => node.type === 'FunctionDeclaration' && node.id?.name === 'createWhatsAppReplyPlan');
  if (nodes.length !== 1) throw new Error('pinned_whatsapp_boundary_count_mismatch');
  const node = nodes[0];
  const replacements = [{ node, text: template.trim() }];
  if (statusTemplate !== undefined) {
    const status = ast.body.filter((item) => item.type === 'FunctionDeclaration' && item.id?.name === 'createWhatsAppStatusReactionController');
    if (status.length !== 1) throw new Error('pinned_whatsapp_status_reaction_count_mismatch');
    replacements.push({ node: status[0], text: statusTemplate.trim() });
  }
  // AST-owned whole-function replacements at documented boundaries, applied
  // back to front so earlier offsets stay valid.
  let output = original;
  for (const { node: target, text } of replacements.sort((a, b) => b.node.start - a.node.start)) output = output.slice(0, target.start) + text + output.slice(target.end);
  // Reuse the pinned sender (mentions, quoting, media and tracked receipts)
  // on reconnect without replaying admission or invoking the model again.
  const start = output.indexOf('const reply = async (text, optionsResult) => {');
  const end = output.indexOf('const timestamp = inbound.messageTimestampMs;', start);
  if (start < 0 || end < start) throw Error('whatsapp_transport_anchor');
  const sender = output.slice(start, end);
  output = output.slice(0, start) + 'const { reply, sendMedia } = amadeusReplyTransport(chatJid, groupMetadata, sendTrackedMessage);\n' + output.slice(end);
  output += `\nfunction amadeusReplyTransport(chatJid, groupMetadata, sendTrackedMessage) {
    ${sender}
    return { reply, sendMedia };
  }\n`;
  for (const [anchor, replacement] of [
    ['async function processMessage(params) {\n\tconst admission', 'async function processNativeWhatsAppMessage(params) {\n\tconst admission'],
    ['const { finalize, ...replyPlan } = createWhatsAppReplyPlan({', 'const { finalize, ...replyPlan } = createWhatsAppReplyPlan({ amadeusTurn: params.amadeusTurn,'],
    ['detachMessagesUpsert = socketSession.listen("messages.upsert", handleMessagesUpsertEvent);',
      'detachMessagesUpsert = socketSession.listen("messages.upsert", handleMessagesUpsertEvent);\n\t\tfor (const batch of sock.amadeusTakeStartupMessages?.() ?? []) handleMessagesUpsertEvent(batch);'],
    ['sendMessage: sendApi.sendMessage,', `sendMessage: async (...args) => {
      const sent = await sendApi.sendMessage(...args);
      const [group, text, media] = args;
      if (!media && options.accountId === 'secondary' && typeof text === 'string' && text.startsWith('【绘制小剧场 · 试映】')) {
        const preview = globalThis.__amadeusDeliveryBoundaryV2_20260930?.drawingPreview;
        void preview?.play(options.accountId, group, text, sent, async frame => {
          const result = await socketSession.sendTrackedMessage(group, {
            text: frame, edit: { remoteJid: group, fromMe: true, id: sent.messageId }
          });
          if (!result?.key?.id) throw Error('preview_edit_missing_receipt');
        }).catch(() => console.warn('amadeus drawing preview unavailable'));
      }
      return sent;
    },`],
    ['delivery.start();\n\tsocketSession.start();', `const detachDrawingPreview = ['mayuri', 'okabe'].includes(options.accountId)
      ? socketSession.listen('messages.update', updates => {
          for (const { key, update } of updates) {
            const message = update?.message?.editedMessage?.message;
            if (message && !key?.fromMe) globalThis.__amadeusDeliveryBoundaryV2_20260930?.drawingPreview?.received(
              options.accountId, key?.remoteJid, key?.id, message.conversation ?? message.extendedTextMessage?.text);
          }
        }) : undefined;
    delivery.start();
    socketSession.start();`],
    ['delivery.stopIntake();', 'detachDrawingPreview?.();\n\t\t\tdelivery.stopIntake();'],
    ['groupMetadata.start();', 'groupMetadata.start();\n\tvoid recoverAmadeusReplies(options, socketSession, groupMetadata).catch(() => console.error("AMADEUS_WHATSAPP_RESTART=failed"));'],
  ]) {
    if (output.split(anchor).length !== 2) throw Error('whatsapp_restart_anchor:' + anchor);
    output = output.replace(anchor, replacement);
  }
  parser(hostRoot).parse(output, { ecmaVersion: 'latest', sourceType: 'module' });
  return output;
}
// Property names of the port object handed to boundary.createWhatsAppPlan by
// the one createWhatsAppReplyPlan declaration in `source`.
export function boundaryHookKeys(source, hostRoot) {
  const ast = parser(hostRoot).parse(source, { ecmaVersion: 'latest', sourceType: 'module' });
  const nodes = ast.body.filter((node) => node.type === 'FunctionDeclaration' && node.id?.name === 'createWhatsAppReplyPlan');
  if (nodes.length !== 1) throw new Error('whatsapp_boundary_count_mismatch');
  const calls = [];
  const walk = (node) => {
    if (!node || typeof node.type !== 'string') return;
    if (node.type === 'CallExpression' && node.callee.type === 'MemberExpression' && node.callee.property?.name === 'createWhatsAppPlan') calls.push(node);
    for (const value of Object.values(node)) {
      if (Array.isArray(value)) value.forEach(walk);
      else if (value && typeof value === 'object' && typeof value.type === 'string') walk(value);
    }
  };
  walk(nodes[0]);
  if (calls.length !== 1 || calls[0].arguments[0]?.type !== 'ObjectExpression') throw new Error('whatsapp_boundary_port_missing');
  return calls[0].arguments[0].properties.map((prop) => prop.type === 'Property' ? (prop.key.name ?? String(prop.key.value)) : '...').sort();
}
// The live module must carry every hook the repository template declares;
// later lifecycle patches may add code but never drop a boundary hook.
export function verifyLiveSource(live, template, hostRoot, statusTemplate) {
  const expected = boundaryHookKeys(template, hostRoot);
  const actual = new Set(boundaryHookKeys(live, hostRoot));
  const missing = expected.filter((key) => !actual.has(key));
  if (!live.includes('__amadeusDeliveryBoundaryV2_20260930')) missing.push('boundary_global');
  if (statusTemplate !== undefined && !live.includes(statusTemplate.trim())) missing.push('status_reaction_controller');
  if (missing.length) throw new Error(`live_whatsapp_boundary_hooks_missing:${missing.join(',')}`);
  return expected;
}
async function locate(root, found = []) {
  for (const entry of await readdir(root, { withFileTypes: true })) {
    const path = join(root, entry.name);
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) {
      if (entry.name === 'whatsapp' && path.endsWith('/@openclaw/whatsapp')) found.push(path);
      else if (entry.name !== 'baileys') await locate(path, found);
    }
  }
  return found;
}
export async function upstream(archive) {
  const temp = await mkdtemp(join(tmpdir(), 'amadeus-delivery-upstream-'));
  try {
    const path = join(temp, 'upstream.tgz');
    if (archive) await writeFile(path, await readFile(archive));
    else {
      // npm respects the control host's declared HTTPS proxy. The archive is
      // verified before any persistent file is touched, including npm mirrors.
      const npmCli = join(dirname(process.execPath), '../lib/node_modules/npm/bin/npm-cli.js');
      // The pinned image runs Node through a private glibc loader. Invoking the
      // npm shebang via /usr/bin/env inherits that loader and breaks system
      // binaries; launch its JS CLI with the already-working Node executable.
      execFileSync(process.execPath, [npmCli, 'pack', '@openclaw/whatsapp@2026.9.4', '--ignore-scripts', '--silent', '--pack-destination', temp], { stdio: 'pipe', timeout: 120000, maxBuffer: 65536 });
      const bytes = await readFile(join(temp, 'openclaw-whatsapp-2026.9.4.tgz'));
      if (bytes.length > 32 * 1024 * 1024) throw new Error('pinned_whatsapp_archive_limit');
      await writeFile(path, bytes);
    }
    if (createHash('sha512').update(await readFile(path)).digest('hex') !== PIN.archiveSha512) throw new Error('pinned_whatsapp_archive_digest_mismatch');
    // No system `tar` subprocess: it would inherit the private glibc loader.
    const contents = gunzipSync(await readFile(path), { maxOutputLength: 96 * 1024 * 1024 });
    const wanted = `package/dist/${PIN.module}`;
    let found;
    for (let offset = 0; offset + 512 <= contents.length;) {
      const header = contents.subarray(offset, offset + 512);
      const readString = (start, length) => header.subarray(start, start + length).toString('utf8').split('\0')[0];
      const name = readString(0, 100);
      if (!name) break;
      const prefix = readString(345, 155);
      const entryPath = prefix ? `${prefix}/${name}` : name;
      const size = Number.parseInt(readString(124, 12).trim(), 8);
      if (!Number.isSafeInteger(size) || size < 0 || size > contents.length - offset - 512) throw new Error('pinned_whatsapp_archive_invalid');
      if (entryPath === wanted) {
        if (found !== undefined || size > 1024 * 1024 || header[156] !== 48) throw new Error('pinned_whatsapp_module_entry_invalid');
        found = contents.subarray(offset + 512, offset + 512 + size).toString('utf8');
      }
      offset += 512 + Math.ceil(size / 512) * 512;
    }
    if (found === undefined) throw new Error('pinned_whatsapp_module_missing');
    return found;
  } finally { await rm(temp, { recursive: true, force: true }); }
}
export async function main(argv = process.argv.slice(2)) {
  const rootIndex = argv.indexOf('--whatsapp-root'); const root = argv[rootIndex + 1];
  if (rootIndex < 0 || !root) throw new Error('provide --whatsapp-root');
  const hostRoot = argv.includes('--host-root') ? argv[argv.indexOf('--host-root') + 1] : '/app';
  if (JSON.parse(await readFile(join(hostRoot, 'package.json'), 'utf8')).version !== PIN.version) throw new Error('pinned_openclaw_version_mismatch');
  const targets = await locate(root);
  if (targets.length !== 1) throw new Error('pinned_whatsapp_package_count_mismatch');
  const target = targets[0];
  if (JSON.parse(await readFile(join(target, 'package.json'), 'utf8')).version !== PIN.version) throw new Error('pinned_whatsapp_version_mismatch');
  if (argv.includes('--verify')) {
    const template = await readFile(new URL('./whatsapp-plan.js', import.meta.url), 'utf8');
    const statusTemplate = await readFile(new URL('./whatsapp-status-reaction.js', import.meta.url), 'utf8');
    const hooks = verifyLiveSource(await readFile(join(target, 'dist', PIN.module), 'utf8'), template, hostRoot, statusTemplate);
    console.log(`DELIVERY_BOUNDARY_LIVE=verified hooks=${hooks.length}`);
    return;
  }
  if (!argv.includes('--apply')) { console.log('DELIVERY_BOUNDARY=plan; restore checksum-pinned pristine monitor and install typed reply plan'); return; }
  // Authorized apply restores the pristine single module first. Old edits are
  // not cleaned/translated or kept as compatibility. Lifecycle patches follow.
  const original = await upstream(argv.includes('--archive') ? argv[argv.indexOf('--archive') + 1] : undefined);
  const template = await readFile(new URL('./whatsapp-plan.js', import.meta.url), 'utf8');
  const statusTemplate = await readFile(new URL('./whatsapp-status-reaction.js', import.meta.url), 'utf8');
  const output = installSource(original, template, hostRoot, statusTemplate);
  const path = join(target, 'dist', PIN.module); const mode = (await stat(path)).mode & 0o777;
  const temporary = `${path}.delivery-tmp`; await writeFile(temporary, output); await chmod(temporary, mode); await rename(temporary, path);
  console.log('DELIVERY_BOUNDARY=installed; host=2026.9.4; channel=2026.9.4; contract=2');
}
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) await main();
