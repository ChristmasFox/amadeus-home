import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const root = import.meta.dirname;
const dir = resolve(process.argv[2]);
const { seconds } = JSON.parse(readFileSync(join(dir, 'story.json'), 'utf8'));
if (!Number.isInteger(seconds) || seconds < 3 || seconds > 10) throw Error('invalid duration');

const linux = process.platform === 'linux';
const env = {
  PATH: linux ? join(root, 'bin') + ':/usr/bin:/bin' : process.env.PATH,
  HOME: linux ? dir : process.env.HOME, TMPDIR: dir, LANG: 'C.UTF-8',
};
let duration;
try {
  duration = Number(execFileSync('python3', ['-I', join(root, 'validate-gif.py')], {
    cwd: dir, env, timeout: 30_000, stdio: 'pipe',
  }));
} catch {
  process.exit(2);
}
// Fit whole cycles into the requested playback time, preserving relative delays.
const cycles = Math.max(1, Math.round(seconds * 1000 / duration));
const speed = seconds * 1000 / (cycles * duration);
execFileSync('ffmpeg', [
  '-v', 'error', '-nostdin', '-stream_loop', '-1', '-ignore_loop', '1', '-f', 'gif', '-i', 'input.gif',
  '-t', String(seconds), '-vf', 'setpts=PTS*' + speed + ',fps=30,pad=ceil(iw/2)*2:ceil(ih/2)*2',
  '-an', '-c:v', 'libx264', '-threads', '2', '-pix_fmt', 'yuv420p', '-crf', '16',
  '-movflags', '+faststart', 'clip.mp4',
], { cwd: dir, env, timeout: 75_000 });
