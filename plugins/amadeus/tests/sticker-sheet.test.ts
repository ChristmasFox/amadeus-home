import assert from 'node:assert/strict';
import childProcess, { execFileSync, spawnSync } from 'node:child_process';
import { readFile, stat } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import test from 'node:test';
import type { OpenClawPluginApi } from 'openclaw/plugin-sdk/core';
import { proofChoices, reviewStickerProofs, splitStickerSheet } from '../src/sticker-sheet.js';

test('each proof number selects a column of that row, zero alone asks for a correction', () => {
  const row = { variants: [Buffer.of(1)], intent: '雨天', text: '' };
  const rows = [row, { ...row, variants: [Buffer.of(2), Buffer.of(3)] }];
  assert.deepEqual(proofChoices('[1,2]', rows), [1, 2]);
  assert.deepEqual(proofChoices('```json\n[0, 1]\n```', rows), [0, 1]);
  for (const reply of ['1', '[1]', '[1,2,1]', '[2,1]', '[1,0.5]', '[1,-1]', '[1,"1"]', '[1,1] done'])
    assert.throws(() => proofChoices(reply, rows));
});

const python = spawnSync('python3', ['-I', '-c', 'from PIL import Image; import sys; print(sys.executable)'], { encoding: 'utf8' });
const fixture = String.raw`
from PIL import Image, ImageDraw
import sys
n, issue = int(sys.argv[1]), sys.argv[2]
width = 1 if n == 1 else 2 if n < 5 else 3
s = 400 if issue == "small" else 512
image = Image.new("RGBA", (s*width, s*((n+width-1)//width)), "white")
draw = ImageDraw.Draw(image)
for i in range(n + int(issue == "extra")):
    if issue == "missing" and i == 1:
        continue
    x, y = i % width * s, i // width * s
    j = 0 if issue == "duplicate" and i == 1 else i
    draw.ellipse((x+40, y+50, x+s-40, y+s-50), fill=(40+j*30, 30, 80))
if issue == "bridge":
    draw.rectangle((s-90, s//3, s+90, s//2), fill="black")
if issue == "edge":
    draw.rectangle((0, s//3, 80, s//2), fill="black")
image.save(sys.stdout.buffer, "WEBP" if issue == "proof" else "PNG")
`;

test('Pillow splits actual sheets, isolates bad cells and presents one private proof image', {
  skip: python.status === 0 ? false : 'requires Pillow in python3',
}, async t => {
  const interpreter = python.stdout.trim();
  const original = childProcess.execFile;
  const mock = t.mock.method(childProcess, 'execFile', (file: string, ...args: unknown[]) => {
    assert.equal(file, '/usr/bin/python3');
    return Reflect.apply(original, childProcess, [interpreter, ...args]);
  });
  syncBuiltinESMExports();
  t.after(() => { mock.mock.restore(); syncBuiltinESMExports(); });
  const image = (n: number, issue = '') => execFileSync(interpreter, ['-I', '-c', fixture, String(n), issue]);
  function split(n: number, issue = '') { return splitStickerSheet(image(n, issue), n); }
  for (const n of [2, 3, 4, 5, 6]) {
    const tiles = await split(n);
    assert.equal(tiles.length, n);
    assert.ok(tiles.every(tile => tile?.length));
    assert.equal(new Set(tiles.map(tile => tile?.toString('base64'))).size, n);
  }
  for (const issue of ['missing', 'duplicate'])
    assert.deepEqual((await split(3, issue)).map(Boolean), [true, false, true]);
  assert.deepEqual((await split(4, 'bridge')).map(Boolean), [false, false, true, true]);
  assert.deepEqual((await split(3, 'edge')).map(Boolean), [false, true, true]);
  await assert.rejects(split(5, 'extra'));
  await assert.rejects(split(4, 'small'));
  await assert.rejects(splitStickerSheet(Buffer.from('invalid'), 2));
  const proof = image(1, 'proof');
  const rows = [{ variants: [proof, proof], intent: '猫跳起来', text: '起飞' }];
  const api = { config: {}, runtime: { agent: { resolveAgentDir: () => '.', resolveAgentWorkspaceDir: () => '.' } } } as unknown as OpenClawPluginApi;
  let preview = '';
  await assert.rejects(reviewStickerProofs(api, 'agent:okabe:whatsapp:okabe:direct:peer', rows, async job => {
    assert.equal(job.agentId, 'okabe');
    preview = job.filePath!;
    assert.equal((await stat(preview)).mode & 0o777, 0o600);
    assert.equal((await readFile(preview)).toString('ascii', 8, 12), 'WEBP');
    throw Error('review unavailable');
  }), /review unavailable/);
  assert.ok(preview);
  await assert.rejects(stat(preview), { code: 'ENOENT' });
});
