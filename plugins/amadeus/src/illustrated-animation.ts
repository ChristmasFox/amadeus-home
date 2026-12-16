import { spawn } from 'node:child_process';
import { constants } from 'node:fs';
import { open, realpath, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { OpenClawPluginApi } from 'openclaw/plugin-sdk/core';
import { deliveryRuns } from './delivery-runs.js';
import { animationReferencePaths } from './image-assets.js';

type Storyboard = {
  shots: string[];
  useReference?: boolean;
};
type Turn = { session: string; runId: string };
const root = '/opt/amadeus/hyperframes';

function imageType(bytes: Buffer) {
  if (bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return 'image/png';
  if (bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) return 'image/jpeg';
  if (bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
  throw Error('animation_image_format');
}

async function readReference(state: string, path: string, session: string) {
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
    return { buffer, mimeType: imageType(buffer) };
  } finally {
    await file.close();
  }
}

export async function generateStoryboard(api: OpenClawPluginApi, input: Storyboard, turn: Turn, signal: AbortSignal): Promise<Buffer> {
  const configured = api.config.agents?.defaults?.mediaModels?.image;
  const configuredLogicalModel = (typeof configured === 'string' ? configured : configured?.primary)?.trim();
  if (!configuredLogicalModel) throw Error('animation_image_model_unconfigured');
  const paths = input.useReference ? animationReferencePaths(turn.session, turn.runId) : [];
  if (input.useReference && !paths.length) throw Error('animation_reference_missing');
  const inputImages = await Promise.all(paths.map(path => readReference(api.runtime.state.resolveStateDir(), path, turn.session)));
  const identity = inputImages.length ? 'Preserve the identity and appearance of the supplied subjects.' : 'Use original character designs.';
  const prompt = input.shots.length === 9 ? [
    'Draw a square sprite sheet, exactly 3 by 3 equal square cells. Nine consecutive frames of ONE seamless action cycle, in reading order. No text, numbers, grid lines, shadows, borders or gutters.',
    'Locked camera. Keep the body anchor, proportions, scale, costume, palette and flat white background identical. Center the complete subject inside the middle 80% of each cell. Use clear, distinct in-between poses along a continuous arc. Frame 9 flows into frame 1.',
    identity,
    ...input.shots.map((pose, i) => `Row ${1 + Math.floor(i / 3)}, column ${1 + i % 3}: ${pose}`),
  ].join('\n') : [
    'Draw one square animation contact sheet. Exactly four equal square shots in a precise 2 by 2 grid split at x=50% and y=50%. Full bleed to every edge. No borders, gutters, text, numbers, labels or speech bubbles.',
    'Use expressive hand-drawn animation art unless another style is specified. Keep the same characters, costume, setting and color palette across all four shots. Draw a distinct action pose and progression in each. Center the action in each square, leaving its outer 15% free of essential details.',
    identity,
    ...input.shots.map((shot, i) => ['Top left', 'Top right', 'Bottom left', 'Bottom right'][i] + ': ' + shot),
  ].join('\n');
  // The pinned OpenClaw transport checks the configured logical model before it selects a backend.
  const request = {
    cfg: api.config, imageRouteContext: { configuredLogicalModel, runId: turn.runId },
    prompt, count: 1, size: '1024x1024', quality: 'high' as const, outputFormat: 'png' as const, autoProviderFallback: false, timeoutMs: 160_000,
    ...(inputImages.length ? { inputImages } : {}),
  };
  signal.throwIfAborted();
  if (deliveryRuns.runIdFor(turn.session) !== turn.runId || deliveryRuns.agentFailed(turn.runId)) throw Error('expired_turn');
  const { images } = await api.runtime.imageGeneration.generate(request);
  signal.throwIfAborted();
  const sheet = images[0]?.buffer;
  if (images.length !== 1 || !Buffer.isBuffer(sheet) || sheet.length > 25 * 1024 * 1024 || imageType(sheet) === 'image/webp') {
    throw Error('animation_sheet_invalid');
  }
  return sheet;
}

export async function renderStoryboard(dir: string, sheet: Buffer, story: { loop: boolean; start: string; end: string; seconds: number }, signal: AbortSignal) {
  await writeFile(join(dir, 'sheet.img'), sheet);
  await writeFile(join(dir, 'story.json'), JSON.stringify(story));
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
    const timer = setTimeout(killGroup, 80_000);
    signal.addEventListener('abort', killGroup, { once: true });
    child.once('error', reject);
    child.once('close', code => {
      clearTimeout(timer);
      signal.removeEventListener('abort', killGroup);
      if (code === 0 && !signal.aborted) resolve();
      else {
        killGroup();
        reject(Error('animation_hyperframes_failed'));
      }
    });
  });
}
