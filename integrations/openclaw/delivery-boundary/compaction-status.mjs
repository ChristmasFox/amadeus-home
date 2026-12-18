import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

// OpenClaw 2026.9.4, after the WhatsApp voice queue patch.
export const pins = {
  runner: ['agent-runner.runtime-BVB4SNqA.mjs', '6b80ae996f50c4f9f028cb85a524e0722098131212212f37e4e6aaa993451ad4'],
  command: ['commands-handlers.runtime-D9Kkm_k0.mjs', '6dcde76119b87a7830e86f08a4186ed45afe5add522e63ca409a957ed08b5bf7'],
};

// A preflight check often returns without compacting. Wait for the real start
// signal and pair it with cleanup even if the operation aborts or throws.
export async function withWhatsAppCompaction(opts, run) {
  let started;
  let completed = false;
  const start = () => {
    if (!opts?.onCompactionStart || started) return;
    started = Promise.resolve().then(() => opts.onCompactionStart()).catch(() => {});
  };
  try {
    const result = await run(start);
    completed = true;
    return result;
  } finally {
    if (started) {
      await started;
      try { await opts.onCompactionEnd?.({ completed }); } catch { /* best effort */ }
    }
  }
}

function amadeusPreflight(opts, params) {
  const turn = params.followupRun;
  const channel = turn.originatingChannel ?? turn.run.messageProvider;
  if (channel !== 'whatsapp' || params.isHeartbeat || turn.currentInboundEventKind === 'room_event' || !opts?.onCompactionStart) {
    return runSessionCompactionIfNeeded(params);
  }
  return withWhatsAppCompaction(opts, start => runSessionCompactionIfNeeded({
    ...params,
    onCompactionStart() {
      params.onCompactionStart?.();
      start();
    },
  }));
}

export function patchCompactionStatus(kind, source) {
  if (createHash('sha256').update(source).digest('hex') !== pins[kind][1]) throw Error('unexpected compaction module: ' + kind);
  function replace(anchor, replacement) {
    if (source.split(anchor).length !== 2) throw Error('unexpected compaction anchor: ' + anchor);
    source = source.replace(anchor, replacement);
  }
  if (kind === 'runner') {
    replace('activeEntry = await runSessionCompactionIfNeeded({',
      'activeEntry = await amadeusPreflight(turn.sendPolicy === "allow" ? params.defaults.opts : undefined, {');
    replace('traceAgentPhase("reply.preflight_compaction", () => runSessionCompactionIfNeeded({',
      'traceAgentPhase("reply.preflight_compaction", () => amadeusPreflight(opts, {');
    source += '\n' + amadeusPreflight.toString();
  } else {
    replace('const result = await runtime.compactEmbeddedAgentSession({',
      'const result = await withWhatsAppCompaction(params.command.channel === "whatsapp" ? params.opts : undefined, (start) => { start(); return runtime.compactEmbeddedAgentSession({');
    replace('}).finally(() => replyOperation?.setPhase("running"));',
      '}); }).finally(() => replyOperation?.setPhase("running"));');
  }
  return source + '\n' + withWhatsAppCompaction.toString() + '\n';
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  for (const [kind, [file]] of Object.entries(pins)) {
    const path = join('/app/dist', file);
    await writeFile(path, patchCompactionStatus(kind, await readFile(path, 'utf8')));
  }
}
