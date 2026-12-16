import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const cwd = mkdtempSync(join(tmpdir(), 'loop-test-'));
const env = { PATH: join(import.meta.dirname, 'bin') + ':' + process.env.PATH };
const run = (cmd, args) => execFileSync(cmd, args, { cwd, env, stdio: 'pipe' });
try {
  run('python3', ['-I', '-c', `
from PIL import Image
sheet = Image.new("RGBA", (1024, 1024))
for i in range(9):
    y, x = divmod(i, 3)
    sheet.paste((24 * i,) * 3 + (0 if i == 8 else 255,), (x*341, y*341, (x+1)*341, (y+1)*341))
sheet.save("sheet.img", "PNG")
`]);
  writeFileSync(join(cwd, 'story.json'), JSON.stringify({ seconds: 11 }));
  assert.throws(() => run(process.execPath, [join(import.meta.dirname, 'render.mjs'), cwd]), /invalid duration/);
  writeFileSync(join(cwd, 'story.json'), JSON.stringify({ seconds: 5 }));
  run(process.execPath, [join(import.meta.dirname, 'render.mjs'), cwd]);
  const { streams } = JSON.parse(run('ffprobe', ['-v', 'error', '-show_streams', '-of', 'json', 'clip.mp4']));
  assert.equal(streams.length, 1);
  const [video] = streams;
  assert.equal(video.codec_name, 'h264');
  assert.equal(video.width, 512);
  assert.equal(video.height, 512);
  assert.equal(video.avg_frame_rate, '8/1');
  assert.equal(Number(video.duration), 5);
  const frames = run('ffmpeg', ['-v', 'error', '-i', 'clip.mp4', '-vf', 'crop=2:2,scale=1:1',
    '-pix_fmt', 'rgb24', '-f', 'rawvideo', '-']);
  assert.equal(frames.length, 40 * 3);
  for (let i = 0; i < 40; i++) assert.ok(Math.abs(frames[i * 3] - (i % 9 === 8 ? 255 : 24 * (i % 9))) < 5);
  console.log('Nine-frame loop smoke passed');
} finally {
  rmSync(cwd, { recursive: true, force: true });
}
