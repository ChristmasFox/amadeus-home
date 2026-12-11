import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const MAX_VIDEO_BYTES = 16 * 1024 * 1024;

/** WhatsApp displays looping animations as silent MP4 with the GIF playback flag. */
export async function encodeWhatsAppGif(gif: Buffer): Promise<Buffer> {
  const directory = await mkdtemp(join(tmpdir(), 'amadeus-whatsapp-gif-'));
  try {
    const input = join(directory, 'animation.gif');
    const output = join(directory, 'animation.mp4');
    await writeFile(input, gif);
    const { stdout } = await execFileAsync('ffmpeg', [
      '-hide_banner', '-loglevel', 'error', '-nostdin', '-xerror',
      '-ignore_loop', '1', '-threads', '1', '-f', 'gif', '-i', input,
      '-t', '33', '-filter_threads', '1',
      '-vf', 'scale=640:640:force_original_aspect_ratio=decrease:force_divisible_by=2,setsar=1',
      '-an', '-c:v', 'libx264', '-threads', '1', '-pix_fmt', 'yuv420p',
      '-movflags', '+faststart', '-fs', String(MAX_VIDEO_BYTES), '-progress', 'pipe:1', output,
    ], { timeout: 45_000, killSignal: 'SIGKILL', maxBuffer: 64 * 1024 });
    const frames = [...stdout.matchAll(/^frame=(\d+)$/gmu)].at(-1)?.[1];
    const { size } = await stat(output);
    if (Number(frames ?? 0) < 2 || size <= 0 || size >= MAX_VIDEO_BYTES) {
      throw new Error('whatsapp_gif_video_invalid');
    }
    return await readFile(output);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
