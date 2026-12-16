import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const root = import.meta.dirname;
const dir = resolve(process.argv[2]);
const { seconds, start, end, loop } = JSON.parse(readFileSync(join(dir, 'story.json'), 'utf8'));
if (!Number.isInteger(seconds) || seconds < 3 || seconds > 10) throw Error('invalid duration');

function caption(text) {
  if (typeof text !== 'string' || !text.trim() || [...text].length > 16 || /\p{C}/u.test(text)) {
    throw Error('invalid caption');
  }
  return text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

const scene = join(dir, 'scene');
mkdirSync(scene);
mkdirSync(join(scene, 'assets'));
// Use Debian's stock libraries for Chromium, Node and FFmpeg, separate from the gateway.
const linux = process.platform === 'linux';
const env = {
  PATH: linux ? join(root, 'bin') + ':/usr/bin:/bin' : process.env.PATH,
  HOME: linux ? dir : process.env.HOME, TMPDIR: dir, LANG: 'C.UTF-8',
  HYPERFRAMES_NO_TELEMETRY: '1', HYPERFRAMES_NO_UPDATE_CHECK: '1', DO_NOT_TRACK: '1',
  ...(linux && { HYPERFRAMES_BROWSER_PATH: '/usr/bin/chromium-headless-shell' }),
};
execFileSync('python3', ['-I', join(root, 'panels.py'), loop ? '3' : '2'], { cwd: dir, env, timeout: 10000 });
if (loop) {
  execFileSync('ffmpeg', [
    '-v', 'error', '-nostdin', '-stream_loop', '-1', '-framerate', '8', '-i', 'scene/assets/%d.png',
    '-frames:v', String(seconds * 8), '-an', '-c:v', 'libx264', '-threads', '2',
    '-pix_fmt', 'yuv420p', '-crf', '16', '-movflags', '+faststart', 'clip.mp4',
  ], { cwd: dir, env, timeout: 30000 });
  process.exit(0);
}

const html = readFileSync(join(root, 'story.html'), 'utf8')
  .replaceAll('{{seconds}}', String(seconds))
  .replace(/{{(start|end)}}/g, (_, key) => caption(key === 'start' ? start : end));

copyFileSync(join(root, 'node_modules/gsap/dist/gsap.min.js'), join(scene, 'assets/gsap.min.js'));
writeFileSync(join(scene, 'index.html'), html);

execFileSync('node', [
  join(root, 'node_modules/hyperframes/bin/hyperframes.mjs'), 'render',
  '--workers', '1', '--fps', '24', '--no-browser-gpu', '--quality', 'looks',
  '--refuse-outside-files', '--max-bitrate', '4M', '--output', join(dir, 'clip.mp4'),
], { cwd: scene, env, timeout: 90000, stdio: 'inherit' });
