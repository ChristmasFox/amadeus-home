#!/usr/bin/env node
/** Use WhatsApp Web's live client revision instead of Baileys' stale GitHub default. */
import fs from 'node:fs';
import path from 'node:path';

export const MARKER = 'amadeus-whatsapp-live-web-version-v1';
const OPENCLAW_WHATSAPP_VERSION = '2026.9.4';
const BAILEYS_VERSION = '7.0.0-rc14';
const IMPORT_ANCHOR = 'fetchLatestBaileysVersion, makeCacheableSignalKeyStore';
const EXPORT_OBJECT_ANCHOR = 'fetchLatestBaileysVersion: () => fetchLatestBaileysVersion';
const EXPORT_NAMED_ANCHOR = 'fetchLatestBaileysVersion as r';

function replaceOnce(source, before, after, label) {
  const count = source.split(before).length - 1;
  if (count !== 1) throw new Error(`${label} anchor count=${count}; refusing to patch`);
  return source.replace(before, after);
}

export function patchSessionRuntimeSource(original) {
  if (original.includes(MARKER)) {
    if (!original.includes('fetchLatestWaWebVersion, makeCacheableSignalKeyStore') ||
        !original.includes('fetchLatestBaileysVersion: () => fetchLatestWaWebVersion') ||
        !original.includes('fetchLatestWaWebVersion as r')) {
      throw new Error('incomplete live WhatsApp Web version patch');
    }
    return original;
  }

  let result = replaceOnce(
    original,
    '//#region extensions/whatsapp/src/session.runtime.ts',
    `//#region extensions/whatsapp/src/session.runtime.ts\n// ${MARKER}`,
    'WhatsApp session runtime marker',
  );
  result = replaceOnce(result, IMPORT_ANCHOR, 'fetchLatestWaWebVersion, makeCacheableSignalKeyStore', 'Baileys live-version import');
  result = replaceOnce(result, EXPORT_OBJECT_ANCHOR, 'fetchLatestBaileysVersion: () => fetchLatestWaWebVersion', 'OpenClaw version helper export');
  result = replaceOnce(result, EXPORT_NAMED_ANCHOR, 'fetchLatestWaWebVersion as r', 'OpenClaw version helper export alias');
  return result;
}

function parseArgs(argv) {
  let whatsappRoot;
  let apply = false;
  let verify = false;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--whatsapp-root') whatsappRoot = argv[++index];
    else if (arg === '--apply') apply = true;
    else if (arg === '--verify') verify = true;
    else throw new Error(`unknown option ${arg}`);
  }
  if (!whatsappRoot || !path.isAbsolute(whatsappRoot)) throw new Error('--whatsapp-root must be an absolute path');
  if (apply && verify) throw new Error('--apply and --verify cannot be combined');
  return { whatsappRoot, apply, verify };
}

function findTargets(whatsappRoot) {
  const targets = [];
  for (const project of fs.readdirSync(whatsappRoot, { withFileTypes: true })) {
    if (!project.isDirectory() || project.isSymbolicLink()) continue;
    const packageRoot = path.join(whatsappRoot, project.name, 'node_modules', '@openclaw', 'whatsapp');
    const packageFile = path.join(packageRoot, 'package.json');
    if (!fs.existsSync(packageFile)) continue;
    const pkg = JSON.parse(fs.readFileSync(packageFile, 'utf8'));
    const baileysVersion = pkg.dependencies?.baileys ?? pkg.devDependencies?.baileys;
    if (pkg.version !== OPENCLAW_WHATSAPP_VERSION || baileysVersion !== BAILEYS_VERSION) {
      throw new Error(`unexpected WhatsApp runtime versions: openclaw-whatsapp=${pkg.version} baileys=${baileysVersion}`);
    }
    const dist = path.join(packageRoot, 'dist');
    for (const entry of fs.readdirSync(dist, { withFileTypes: true })) {
      if (!entry.isFile() || !/^session\.runtime-.*\.js$/u.test(entry.name)) continue;
      const file = path.join(dist, entry.name);
      const source = fs.readFileSync(file, 'utf8');
      if (source.includes(IMPORT_ANCHOR) || source.includes(MARKER)) targets.push({ file, source });
    }
  }
  if (targets.length !== 1) throw new Error(`expected exactly one pinned WhatsApp session runtime, found ${targets.length}`);
  return targets[0];
}

function atomicWrite(file, content) {
  const mode = fs.statSync(file).mode & 0o777;
  const temporary = `${file}.amadeus-wa-version-${process.pid}`;
  fs.writeFileSync(temporary, content);
  fs.chmodSync(temporary, mode);
  fs.renameSync(temporary, file);
}

export function main(argv = process.argv.slice(2)) {
  const { whatsappRoot, apply, verify } = parseArgs(argv);
  const target = findTargets(whatsappRoot);
  if (verify) {
    if (!target.source.includes(MARKER)) throw new Error('live WhatsApp Web version patch is missing');
    patchSessionRuntimeSource(target.source);
    console.log('OPENCLAW_WHATSAPP_LIVE_WEB_VERSION=verified');
    return;
  }
  const patched = patchSessionRuntimeSource(target.source);
  if (apply && patched !== target.source) atomicWrite(target.file, patched);
  console.log(`OPENCLAW_WHATSAPP_LIVE_WEB_VERSION=${target.source.includes(MARKER) ? 'already-applied' : apply ? 'applied' : 'patchable'}`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname)) {
  try {
    main();
  } catch (error) {
    console.error(`OPENCLAW_WHATSAPP_LIVE_WEB_VERSION=failed ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}
