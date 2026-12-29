import { artworkSize } from './image-generation-policy.js';
import type { ArtQuality, ReferenceMode } from './mayuri-art.js';
import { spawn } from 'node:child_process';
import { constants } from 'node:fs';
import { open, realpath, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { OpenClawPluginApi } from 'openclaw/plugin-sdk/core';
import { deliveryRuns } from './delivery-runs.js';
import { animationReferencePaths } from './image-assets.js';

type Gif = {
  quality?: ArtQuality | undefined;
  prompt: string;
  size?: string;
  aspectRatio?: string;
  resolution?: string;
  useReference?: boolean;
  referenceMode?: ReferenceMode;
  seconds?: number;
  loop?: boolean;
};

export function animationReferenceMode(input: Gif, attached = false): ReferenceMode {
  return input.referenceMode ?? (input.useReference ? 'edit' : input.useReference === false || !attached ? 'none' : 'inspire');
}

type Turn = { session: string; runId: string; references?: readonly string[] };
const root = '/opt/amadeus/hyperframes';

export function imageType(bytes: Buffer) {
  if (bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return 'image/png';
  if (bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) return 'image/jpeg';
  if (bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
  throw Error('animation_image_format');
}

export function isGif(bytes: Buffer) {
  return /^GIF8[79]a$/u.test(bytes.toString('latin1', 0, 6));
}

export async function readReference(state: string, path: string, session: string, allowGif = false) {
  const canonical = await realpath(path);
  const companion = /^agent:(okabe|mayuri):whatsapp:/u.exec(session)?.[1];
  const roots = companion
    ? [state, join(state, 'workspace-' + companion)]
    : [state, join(state, 'workspace'), join(state, 'workspace', 'main')];
  if (canonical !== path || !roots.some(dir => path.startsWith(join(dir, 'media/inbound') + '/'))) {
    throw Error('animation_reference_path');
  }
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const info = await file.stat();
    if (!info.isFile() || info.size < 1 || info.size > 10 * 1024 * 1024) throw Error('animation_reference_size');
    const buffer = await file.readFile();
    if (allowGif && isGif(buffer)) return { buffer, mimeType: 'image/gif' };
    return { buffer, mimeType: imageType(buffer) };
  } finally {
    await file.close();
  }
}

export async function generateGif(api: OpenClawPluginApi, input: Gif, turn: Turn, signal: AbortSignal,
  progress?: (stage: 'preparing' | 'animating') => void): Promise<Buffer> {
  const configured = api.config.agents?.defaults?.mediaModels?.image;
  const configuredLogicalModel = (typeof configured === 'string' ? configured : configured?.primary)?.trim();
  if (!configuredLogicalModel) throw Error('animation_image_model_unconfigured');
  const available = turn.references ?? animationReferencePaths(turn.session, turn.runId);
  const selection = deliveryRuns.artBrief(turn.runId, turn.session)?.selection;
  const mode = selection?.mode === 'edit' || selection?.mode === 'inspire'
    ? selection.mode : animationReferenceMode(input, available.length > 0);
  const paths = mode === 'none' ? [] : available;
  if (mode !== 'none' && !paths.length) throw Error('animation_reference_missing');
  if (paths.length) progress?.('preparing');
  const inputImages = await Promise.all(paths.map(async path => {
    try { return await readReference(api.runtime.state.resolveStateDir(), path, turn.session); }
    catch (error) {
      if (error instanceof Error && error.message.startsWith('animation_reference_')) throw error;
      throw Error('animation_reference_unreadable');
    }
  }));
  const prompt = [
    'Generate an animated GIF lasting ' + (input.seconds ?? 5) + ' seconds.',
    input.loop ? 'Create a seamless loop.' : 'Play the scene once, without repeating or resetting the action.',
    mode === 'edit' ? 'Preserve the identity and appearance of the supplied subjects except for the requested changes.'
      : mode === 'inspire' ? 'Use the references as inspiration only, following the creative brief.' : '',
    input.prompt,
  ].filter(Boolean).join('\n');
  // The pinned OpenClaw transport checks the configured logical model before it selects a backend.
  const request = {
    cfg: api.config, imageRouteContext: { configuredLogicalModel, runId: turn.runId, nativeGif: true },
    prompt, quality: input.quality ?? 'auto', count: 1, size: artworkSize(input), autoProviderFallback: false, timeoutMs: 300_000,
    ...(inputImages.length ? { inputImages } : {}),
  };
  signal.throwIfAborted();
  if (!deliveryRuns.animationActive(turn.runId, turn.session)) throw Error('expired_turn');
  progress?.('animating');
  const { images } = await api.runtime.imageGeneration.generate(request);
  signal.throwIfAborted();
  const gif = images[0]?.buffer;
  if (images.length !== 1 || !Buffer.isBuffer(gif) || gif.length > 25 * 1024 * 1024 || !isGif(gif)) {
    throw Error('animation_gif_invalid');
  }
  return gif;
}

export async function transcodeGif(dir: string, gif: Buffer, seconds: number, loop: boolean, signal: AbortSignal) {
  await writeFile(join(dir, 'input.gif'), gif);
  await writeFile(join(dir, 'story.json'), JSON.stringify({ seconds, loop }));
  signal.throwIfAborted();
  await new Promise<void>((resolve, reject) => {
    const child = spawn(join(root, 'bin/node'), [join(root, 'render.mjs'), dir], {
      cwd: dir, detached: true, stdio: 'ignore',
      env: { PATH: root + '/bin:/usr/bin:/bin', LANG: 'C.UTF-8', HOME: dir, TMPDIR: dir },
    });
    const killGroup = () => {
      if (!child.pid) return;
      try { process.kill(-child.pid, 'SIGKILL'); } catch { /* already exited */ }
    };
    const timer = setTimeout(killGroup, 120_000);
    signal.addEventListener('abort', killGroup, { once: true });
    child.once('error', reject);
    child.once('close', code => {
      clearTimeout(timer);
      signal.removeEventListener('abort', killGroup);
      if (code === 0 && !signal.aborted) resolve();
      else {
        killGroup();
        reject(Error(code === 2 ? 'animation_gif_invalid' : 'animation_transcode_failed'));
      }
    });
  });
}
