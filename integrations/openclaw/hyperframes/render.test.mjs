import './loop.test.mjs';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dir = mkdtempSync(join(tmpdir(), 'story-test-'));
const env = {
  PATH: process.platform === 'linux' ? join(import.meta.dirname, 'bin') + ':/usr/bin:/bin' : process.env.PATH,
  HOME: process.env.HOME,
};
function run(file, args) {
  return execFileSync(file, args, { cwd: dir, env, stdio: ['ignore', 'pipe', 'inherit'] });
}
function render(seconds) {
  writeFileSync(join(dir, 'story.json'), JSON.stringify({ start: '<script>&', end: '顺序正确！', seconds }));
  execFileSync('node', [join(import.meta.dirname, 'render.mjs'), dir], { cwd: dir, env, stdio: 'pipe' });
}

try {
  run('python3', ['-I', '-c', `
from PIL import Image
im = Image.new("RGB", (1024, 1024))
for n, color in enumerate(["red", "lime", "blue", "yellow"]):
    im.paste(Image.new("RGB", (512, 512), color), (n % 2 * 512, n // 2 * 512))
im.save("sheet.img", "PNG")
`]);
  assert.throws(() => render(11), /invalid duration/);
  render(3);
  const html = readFileSync(join(dir, 'scene/index.html'), 'utf8');
  assert.ok(html.includes('&lt;script&gt;&amp;'));
  const { streams } = JSON.parse(run('ffprobe', ['-v', 'error', '-show_streams', '-of', 'json', 'clip.mp4']));
  assert.equal(streams.length, 1);
  const [video] = streams;
  assert.equal(video.codec_name, 'h264');
  assert.equal(video.width, 512);
  assert.equal(video.height, 512);
  assert.equal(Number(video.duration), 3);
  assert.equal(Number(video.nb_frames), 72);
  const pixels = run('ffmpeg', ['-v', 'error', '-i', 'clip.mp4', '-vf',
    'select=eq(mod(n\\,18)\\,9),crop=2:2,scale=1:1', '-fps_mode', 'passthrough', '-pix_fmt', 'rgb24', '-f', 'rawvideo', '-']);
  assert.deepEqual([...pixels].map(c => Number(c > 128)), [1,0,0, 0,1,0, 0,0,1, 1,1,0]);
  console.log('HyperFrames storyboard smoke passed');
} finally {
  rmSync(dir, { recursive: true, force: true });
}
