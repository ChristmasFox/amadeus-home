import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const cwd = mkdtempSync(join(tmpdir(), 'loop-test-'));
const env = { PATH: join(import.meta.dirname, 'bin') + ':' + process.env.PATH };
const run = (cmd, args) => execFileSync(cmd, args, { cwd, env, stdio: 'pipe' });
try {
  run('python3', ['-I', '-c', `
from PIL import Image
frames = [Image.new("RGB", (320, 240), (i, i, i)) for i in (0, 128, 255)]
frames[0].save("input.gif", duration=200)
frames[0].save("moving.gif", save_all=True, append_images=frames[1:], duration=[100,200,200], loop=0)
`]);
  writeFileSync(join(cwd, 'story.json'), JSON.stringify({ seconds: 5 }));
  const render = () => run(process.execPath, [join(import.meta.dirname, 'render.mjs'), cwd]);
  assert.throws(render, { status: 2 });
  writeFileSync(join(cwd, 'input.gif'), readFileSync(join(cwd, 'moving.gif')));
  render();
  const { streams } = JSON.parse(run('ffprobe', ['-v', 'error', '-show_streams', '-of', 'json', 'clip.mp4']));
  assert.equal(streams.length, 1);
  const [video] = streams;
  assert.equal(video.codec_name, 'h264');
  assert.equal(video.width, 320);
  assert.equal(video.height, 240);
  assert.equal(Number(video.duration), 5);
  const frames = run('ffmpeg', ['-v', 'error', '-i', 'clip.mp4', '-vf', 'scale=1:1',
    '-pix_fmt', 'rgb24', '-f', 'rawvideo', '-']);
  assert.equal(frames.length, 150 * 3);
  for (let i = 0; i < 150; i++) {
    const t = i % 15;
    assert.ok(Math.abs(frames[i * 3] - (t < 3 ? 0 : t < 9 ? 128 : 255)) < 5);
  }
  writeFileSync(join(cwd, 'story.json'), JSON.stringify({ seconds: 11 }));
  assert.throws(render, /invalid duration/);
  console.log('Native GIF playback smoke passed');
} finally {
  rmSync(cwd, { recursive: true, force: true });
}
