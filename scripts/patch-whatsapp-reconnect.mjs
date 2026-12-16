#!/usr/bin/env node
// Keep transient WhatsApp reconnects alive after a long network outage.
import { readdir, readFile, stat, writeFile, chmod, rename } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const marker = 'amadeus-whatsapp-transient-reconnect-v1';
export function patch(source) {
  if (source.includes(marker)) return source;
  const anchor = '\t\t...DEFAULT_RECONNECT_POLICY,\n\t\t...overrideConfig';
  if (source.split(anchor).length !== 2 || !source.includes('if (normalized.isLoggedOut) return {') || !source.includes('if (this.isNonRetryableStatus(normalized.statusCode)) return {') || !source.includes('this.reconnectPolicy.maxAttempts > 0 && this.reconnectAttempts >= this.reconnectPolicy.maxAttempts')) throw new Error('unsupported WhatsApp reconnect controller');
  return source.replace(anchor, `\t\t...DEFAULT_RECONNECT_POLICY,\n\t\tmaxAttempts: 0, // ${marker}: zero means unlimited transient retries\n\t\t...overrideConfig`);
}

function captureStartupMessages(sock) {
  const pending = [];
  let count = 0;
  function collect(batch) {
    if (batch.type !== 'notify' && batch.type !== 'append') return;
    const messages = batch.messages ?? [];
    if (!messages.length) return;
    pending.push({ ...batch, messages: messages.slice() });
    count += messages.length;
    if (count > 1000) {
      console.warn('WHATSAPP_STARTUP_BUFFER=overflow');
      while (count > 1000) {
        const first = pending[0].messages;
        count -= first.splice(0, count - 1000).length;
        if (!first.length) pending.shift();
      }
    }
  }
  sock.ev.on('messages.upsert', collect);
  sock.amadeusTakeStartupMessages = (discard = false) => {
    sock.ev.off('messages.upsert', collect);
    delete sock.amadeusTakeStartupMessages;
    if (count) console.info('WHATSAPP_STARTUP_BUFFER=' + (discard ? 'abandoned' : 'drained') + ' count=' + count);
    return pending;
  };
}

export function patchStartup(source) {
  const start = 'await this.waitForSetupStep(waitForWaConnection(sock, { timeoutMs: this.socketTiming.connectTimeoutMs }));';
  const end = '\t\t\tthrow err;\n\t\t}\n\t}\n\tasync waitForClose()';
  const begin = 'captureStartupMessages(sock);\n\t\t\t' + start;
  const finish = end.replace('throw err;', 'throw err;\n\t\t} finally {\n\t\t\tsock?.amadeusTakeStartupMessages?.(true);');
  const helper = captureStartupMessages.toString();
  if (source.includes(begin) && source.includes(finish) && source.includes(helper)) return source;
  if (source.includes('amadeusTakeStartupMessages') || source.split(start).length !== 2 || source.split(end).length !== 2)
    throw new Error('unsupported WhatsApp startup listener');
  return source.replace(start, begin).replace(end, finish) + '\n' + helper + '\n';
}

async function find(dir) {
  const found = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory() && !entry.isSymbolicLink()) found.push(...await find(path));
    else if (entry.isFile() && /^connection-controller-.*\.js$/.test(entry.name) && path.includes('/@openclaw/whatsapp/dist/') && (await readFile(path, 'utf8')).includes('function resolveReconnectPolicy(')) found.push(path);
  }
  return found;
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const files = await find(process.argv[2]);
  if (files.length !== 1) throw new Error(`WhatsApp reconnect controller count: ${files.length}`);
  const file = files[0];
  const original = await readFile(file, 'utf8');
  const updated = patchStartup(patch(original));
  if (updated !== original) {
    const temp = `${file}.amadeus-${process.pid}`;
    await writeFile(temp, updated);
    await chmod(temp, (await stat(file)).mode & 0o777);
    await rename(temp, file);
  }
  console.log('WHATSAPP_TRANSIENT_RECONNECT=enabled');
}
