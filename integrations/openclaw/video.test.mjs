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
  const result = sample(file, 12);
  assert.deepEqual(result.frames.map(f => f.time), ['0.00', '2.00', '4.00']);
  assert.equal(result.audio, false);
  assert.equal(result.truncated, false);
});
