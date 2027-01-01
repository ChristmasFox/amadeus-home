#!/usr/bin/env node
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { patchSource, MARKER } from './patch-selfhosted-tts-style.mjs';

const fixture = 'const U={"selfhosted-tts":{async synthesize(a,b,c,e="mp3"){return JSON.stringify({model:a,input:a,response_format:e})}}};';
const patched = patchSource(fixture);
assert.match(patched, new RegExp(MARKER));
assert.match(patched, /e="mp3",k=\{\}/);
assert.match(patched, /\.\.\.k\?\.style\?\{style:k\.style\}:\{\}/);
assert.equal(patchSource(patched), patched);
assert.throws(() => patchSource(fixture.replace('response_format:e', 'format:e')), /selfhosted_tts_body_anchor_drift/);

const root = await mkdtemp(join(tmpdir(), '9router tts-'));
try {
  const file = join(root, 'chunks', 'tts.js');
  const run = (...args) => execFileSync(process.execPath, [join(import.meta.dirname, 'patch-selfhosted-tts-style.mjs'), ...args],
    { encoding: 'utf8', stdio: 'pipe' });
  const install = () => run('--root', root);
  assert.throws(() => run(), /usage: .* --root PATH/);
  await writeFile(join(root, 'package.json'), '{"version":"0.6.1"}');
  assert.throws(install, /9router_version_mismatch:0.6.1/);
  await writeFile(join(root, 'package.json'), '{"version":"0.6.2"}');
  await mkdir(join(root, 'chunks'));
  await writeFile(file, fixture);
  await chmod(file, 0o750);
  await writeFile(join(root, 'duplicate.js'), fixture);
  assert.throws(install, /selfhosted_tts_bundle_count:2/);
  assert.equal(await readFile(file, 'utf8'), fixture);
  await rm(join(root, 'duplicate.js'));
  assert.match(install(), /=patched:/);
  assert.equal(await readFile(file, 'utf8'), patched);
  assert.equal((await stat(file)).mode & 0o777, 0o750);
  assert.match(install(), /=already-patched:/);
} finally {
  await rm(root, { recursive: true, force: true });
}
console.log('9ROUTER_TTS_STYLE_TEST=passed');
