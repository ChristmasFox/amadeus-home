import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { reserve, sample } from './video.mjs';

test('standard WhatsApp video processing leaves ASR separate', () => {
  const { media } = JSON.parse(readFileSync(new URL('openclaw.json.example', import.meta.url))).tools;
  assert.deepEqual(media.models.filter(m => m.capabilities.includes('video')).map(m => m.args),
    [['/opt/amadeus/video.mjs', '{{MediaPath}}', 'standard']]);
  assert.equal(media.models.find(m => m.capabilities.includes('audio')).model, 'amadeus-asr');
  assert.equal(media.video.scope.default, 'deny');
  assert.equal(media.video.scope.rules[0].match.channel, 'whatsapp');
});

test('no daily cap, duplicate suppression, crash recovery and cache expiry', () => {
  const db = new DatabaseSync(':memory:');
  for (let i = 0; i < 100; i++) assert.equal(reserve(db, String(i), 0), undefined);
  assert.match(reserve(db, '1', 1000), /正在分析/);
  assert.equal(reserve(db, '1', 121000), undefined);
  db.prepare('UPDATE jobs SET result=? WHERE key=?').run('summary', '1');
  assert.equal(reserve(db, '1', 86400000), 'summary');
  assert.equal(reserve(db, '1', 86400000 + 121000), undefined);
  db.close();
});

test('sample preserves order, drops identical frames and detects silent clips', t => {
  const dir = mkdtempSync(join(tmpdir(), 'vision-'));
  t.after(() => rmSync(dir, { recursive: true }));
  const file = join(dir, 'return to yellow.mp4');
  execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'color=yellow:s=320x240:r=12:d=2',
    '-f', 'lavfi', '-i', 'color=blue:s=320x240:r=12:d=2', '-f', 'lavfi', '-i', 'color=yellow:s=320x240:r=12:d=2', '-filter_complex',
    '[0:v][1:v][2:v]concat=n=3:v=1:a=0', '-c:v', 'libx264', file]);
  const result = sample(file);
  assert.deepEqual(result.frames.map(f => f.time), ['0.00', '2.00', '4.00']);
  assert.equal(result.audio, false);
  assert.equal(result.truncated, false);
});

function synthetic(t, source) {
  const dir = mkdtempSync(join(tmpdir(), 'vision-'));
  t.after(() => rmSync(dir, { recursive: true }));
  const file = join(dir, 'sample.mp4');
  execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', source, '-c:v', 'libx264', '-preset', 'ultrafast', file]);
  return sample(file);
}

test('short clips use one frame per second and longer clips one per two seconds', t => {
  for (const [seconds, expected] of [[5, 5], [10, 10], [30, 15], [60, 30], [120, 60], [123, 60]]) {
    const clip = synthetic(t, 'testsrc2=size=160x120:rate=8:duration=' + seconds);
    assert.equal(clip.frames.length, expected, String(seconds));
    assert.equal(clip.truncated, seconds > 120);
    const times = clip.frames.map(f => Number(f.time));
    assert.equal(times[0], 0);
    assert.ok(times.every((n, i) => n < 120 && (!i || n > times[i - 1])));
    assert.ok(times.at(-1) >= Math.min(seconds, 120) - 2);
  }
});

test('a brief cut between regular samples and the return both survive', t => {
  const clip = synthetic(t, "color=blue:s=160x120:r=8:d=30,drawbox=color=yellow:t=fill:enable='between(t,4.5,4.9)'");
  assert.deepEqual(clip.frames.map(f => f.time), ['0.00', '4.50', '5.00']);
});

test('subtle changes keep bounded comparison frames and motion receives spare slots', t => {
  const still = synthetic(t, "color=gray:s=160x120:r=8:d=20,noise=alls=2:allf=t");
  assert.equal(still.frames.length, 4);
  const moving = synthetic(t, "color=black:s=160x120:r=8:d=20,drawbox=color=white:t=fill:enable='between(t,6,10)',fade=in:st=6:d=4");
  assert.ok(moving.frames.some(f => Number(f.time) % 2 !== 0));
  assert.ok(moving.frames.length <= 10);
});

test('equally strong cuts stay distributed across the timeline', t => {
  const clip = synthetic(t, "color=blue:s=160x120:r=8:d=30,drawbox=color=yellow:t=fill:enable='lt(mod(t,1),0.5)'");
  const times = clip.frames.map(f => Number(f.time));
  assert.ok(times.length <= 15);
  assert.equal(times[0], 0);
  assert.equal(times.at(-1), 29.5);
  assert.ok(times.every((n, i) => !i || n - times[i - 1] <= 5), String(times));
});

import { wantsDeepVideo, mainVideo } from './video-main.mjs';

test('intent follows the selected model, including negation and indirect requests', async t => {
  const cfg = JSON.parse(readFileSync(new URL('openclaw.json.example', import.meta.url)));
  const ctx = { Provider: 'whatsapp' };
  const active = { provider: 'nine_router', model: 'test-model' };
  cfg.models.providers.nine_router.apiKey = { source: 'env', id: 'VIDEO_TEST_ONLY' };
  process.env.VIDEO_TEST_ONLY = 'fixture';
  t.after(() => delete process.env.VIDEO_TEST_ONLY);
  const classify = (text, content) => wantsDeepVideo(ctx, cfg, text, active, async (_, options) => {
    const body = JSON.parse(options.body);
    assert.equal(body.model, active.model);
    assert.equal(JSON.parse(body.messages[1].content).message, text);
    return Response.json({ choices: [{ message: { content } }] });
  });
  assert.ok(await classify('深度理解一下这个视频', 'DEEP'));
  cfg.models.providers.nine_router.apiKey = 'resolved-fixture';
  assert.ok(await classify('深度理解一下这个视频 猜猜写了什么字', 'DEEP'));
  assert.ok(await classify('落在地上的白点后来怎么样了？', 'DEEP'));
  assert.equal(await classify('不用仔细看', 'STANDARD'), false);
  assert.equal(await classify('深度理解一下这个视频', 'STANDARD'), false);
  assert.equal(await wantsDeepVideo(ctx, cfg, '<media:video>', active), false);
  assert.equal(await wantsDeepVideo({ Provider: 'telegram' }, cfg, '深度分析', active), false);
  cfg.tools.media.video.enabled = false;
  assert.equal(await wantsDeepVideo(ctx, cfg, '深度分析', active), false);
});

test('standard mode preserves subtle motion at higher resolution', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'video-main-'));
  t.after(() => rmSync(dir, { recursive: true }));
  const path = join(dir, 'small changes.mp4');
  execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i',
    'color=gray:s=1280x720:r=8:d=4,drawbox=x=300:y=200:w=4:h=6:color=white:t=fill:enable=gte(t\\,2)',
    '-c:v', 'libx264', path]);
  const clip = sample(path);
  assert.ok(clip.frames.length >= 2);
  const jpeg = Buffer.from(clip.frames[0].url.split(',')[1], 'base64');
  assert.equal(execFileSync('ffprobe', ['-v','error','-show_entries','stream=width,height','-of','csv=p=0','pipe:0'], {input:jpeg}).toString().trim(), '1024,576');
});

test('native reads honor requested audio and frames past 120s, or fall back without guessing', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'native-video-'));
  const path = join(dir, 'fixture.mp4');
  process.env.VIDEO_TEST_ONLY = 'fixture';
  t.after(() => { delete process.env.VIDEO_TEST_ONLY; rmSync(dir, { recursive: true }); });
  execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'color=blue:s=160x120:r=4:d=130',
    '-f', 'lavfi', '-i', 'sine=frequency=440:duration=130', '-c:v', 'libx264', '-c:a', 'aac', path]);
  const cfg = JSON.parse(readFileSync(new URL('openclaw.json.example', import.meta.url)));
  cfg.models.providers.nine_router.apiKey = { source: 'env', id: 'VIDEO_TEST_ONLY' };
  const active = { provider: 'nine_router', model: 'fixture' };
  const cache = { getPath: async () => ({ path }) };
  const run = request => mainVideo(cache, 0, cfg, active, '深度理解一下这个视频', request);
  const catalog = videoInput => Response.json({ data: [{ id: active.model, capabilities: { videoInput } }] });
  const message = () => Response.json({ output: [{type:'message', content:[{type:'output_text',text:'blue'}]}] });
  assert.equal((await run(async () => catalog(false))).ok, false);
  assert.equal((await run(async url => url.endsWith('/models') ? catalog(true) : message())).ok, false);
  assert.equal((await run(async () => { throw Error('offline'); })).ok, false);
  active.model = 'kurisu-private-combo';
  cfg.models.providers.nine_router.apiKey = 'resolved-fixture';
  const requests = [];
  const result = await run(async (url, opts) => {
    if (url.endsWith('/models')) return catalog(true);
    const body = JSON.parse(opts.body);
    requests.push(body);
    if (requests.length > 1) return message();
    const base = { execution: 'client', video_id: 'clip' };
    return Response.json({ output: [
      { ...base, type:'video_metadata_call', call_id:'meta' },
      { ...base, type:'video_read_call', call_id:'end', compression:0.05, modalities:['frames','audio'],
        start_seconds:125, end_seconds:130, frames:{fps:4, crop:{width:100,height:100,x:10,y:10}, size:{width:80,height:80}} },
    ] });
  });
  assert.ok(result.ok);
  assert.equal(requests[0].model, active.model);
  assert.equal(requests[0].input[0].content[1].type, 'input_video_reference');
  const history = requests[1].input;
  assert.equal(history[2].compression, 0.05);
  assert.equal(history[3].output.duration_seconds, 130);
  assert.equal(history[4].output.frames.length, 20);
  assert.equal(history[4].output.frames.at(-1).timestamp_seconds, 129.75);
  assert.match(history[4].output.audio.audio_url, /^data:audio\/wav;base64,/);
});
