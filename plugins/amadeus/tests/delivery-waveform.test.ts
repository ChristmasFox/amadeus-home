import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { opusWaveform } from '../src/delivery-waveform.js';

test('decodes Opus into bounded waveform bins and tolerates invalid input', async () => {
  const audio = execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1', '-c:a', 'libopus', '-f', 'ogg', 'pipe:1']);
  const waveform = await opusWaveform(audio);
  assert.equal(waveform?.length, 64);
  assert.equal(Math.max(...waveform!), 100);
  assert.ok(waveform!.every(n => n <= 100));
  assert.equal(await opusWaveform(Buffer.from('not audio')), undefined);
});
