import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const root = import.meta.dirname;
const dir = resolve(process.argv[2]);
const { seconds } = JSON.parse(readFileSync(join(dir, 'story.json'), 'utf8'));
if (!Number.isInteger(seconds) || seconds < 3 || seconds > 10) throw Error('invalid duration');

const scene = join(dir, 'scene');
mkdirSync(scene);
mkdirSync(join(scene, 'assets'));
// Use Debian's stock libraries for Node and FFmpeg, separate from the gateway.
const linux = process.platform === 'linux';
const env = {
  PATH: linux ? join(root, 'bin') + ':/usr/bin:/bin' : process.env.PATH,
  HOME: linux ? dir : process.env.HOME, TMPDIR: dir, LANG: 'C.UTF-8',
};
execFileSync('python3', ['-I', join(root, 'panels.py')], { cwd: dir, env, timeout: 30_000 });
execFileSync('ffmpeg', [
  '-v', 'error', '-nostdin', '-stream_loop', '-1', '-framerate', '8', '-i', 'scene/assets/%d.png',
  '-frames:v', String(seconds * 8), '-an', '-c:v', 'libx264', '-threads', '2',
  '-pix_fmt', 'yuv420p', '-crf', '16', '-movflags', '+faststart', 'clip.mp4',
], { cwd: dir, env, timeout: 75_000 });
