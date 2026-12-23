import assert from 'node:assert/strict';
import childProcess, { execFileSync, spawnSync } from 'node:child_process';
import { readFile, stat } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import test from 'node:test';
import type { OpenClawPluginApi } from 'openclaw/plugin-sdk/core';
import { proofChoices, reviewStickerProofs, splitStickerSheet } from '../src/sticker-sheet.js';
import { preparePack } from '../src/sticker-pack.js';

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
if issue == "square":
    image = Image.new("RGBA", (s*width, s*width), "white")
draw = ImageDraw.Draw(image)
for i in range(n + int(issue == "extra")):
    if issue == "missing" and i == 1:
        continue
    x, y = i % width * s, i // width * s
    j = 0 if issue == "duplicate" and i == 1 else i
    draw.ellipse((x+40, y+50, x+s-40, y+s-50), fill=(40+j*30, 30, 80))
    if issue == "noise":
        draw.point((x+135, y+2), fill=(222, 222, 222))
if issue == "noise":
    draw.point((image.width-200, image.height-120), fill=(222, 222, 222))
if issue == "bridge":
    draw.rectangle((s-90, s//3, s+90, s//2), fill="black")
if issue == "edge":
    draw.rectangle((0, s//3, 80, s//2), fill="black")
image.save(sys.stdout.buffer, "WEBP" if issue == "proof" else "PNG")
`;

test('Pillow splits real sheets, previews every packed sticker and isolates bad proofs', {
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
  async function split(n: number, issue = '') {
    const { width, height, cells } = await splitStickerSheet(image(n, issue), n);
    assert.equal(width, n < 5 ? 1024 : 1536);
    assert.equal(height, n === 2 ? 512 : 1024);
    return cells;
  }
  for (const n of [2, 3, 4, 5, 6]) {
    const tiles = await split(n);
    assert.equal(tiles.length, n);
    assert.ok(tiles.every(tile => tile?.length));
    assert.equal(new Set(tiles.map(tile => tile?.toString('base64'))).size, n);
    const cards = JSON.parse(execFileSync(interpreter, ['-I', '-c', `
import base64, io, json, sys
from PIL import Image
items = []
for tile in json.load(sys.stdin):
    output = io.BytesIO()
    Image.open(io.BytesIO(base64.b64decode(tile))).save(output, "WEBP", lossless=True)
    items.append(base64.b64encode(output.getvalue()).decode())
print(json.dumps(items))
`], { input: JSON.stringify(tiles.map(tile => tile!.toString('base64'))), encoding: 'utf8' }));
    const pack = await preparePack('合成样图', 'A'.repeat(32), cards);
    assert.equal(pack.stickers.length, n);
    const colors = execFileSync(interpreter, ['-I', '-c', `
from PIL import Image
import io, sys
im = Image.open(io.BytesIO(sys.stdin.buffer.read()))
assert im.size == (600, 600)
rows = {2: [(300, [150,450])], 3: [(150, [150,450]), (450, [300])],
        4: [(150, [150,450]), (450, [150,450])], 5: [(200, [100,300,500]), (400, [200,400])],
        6: [(200, [100,300,500]), (400, [100,300,500])]}
print(*[im.getpixel((x,y))[0] for y,xs in rows[int(sys.argv[1])] for x in xs])
`, String(n)], { input: pack.preview, encoding: 'utf8' });
    assert.deepEqual(colors.trim().split(/\s+/u).map(Number), tiles.map((_, i) => 40 + i * 30));
  }
  for (const issue of ['missing', 'duplicate'])
    assert.deepEqual((await split(3, issue)).map(Boolean), [true, false, true]);
  for (const n of [3, 5]) assert.ok((await split(n, 'noise')).every(Boolean));
  assert.deepEqual((await split(4, 'bridge')).map(Boolean), [false, false, true, true]);
  assert.deepEqual((await split(3, 'edge')).map(Boolean), [false, true, true]);
  await assert.rejects(split(5, 'extra'), { detail: { reason: 'extra_cell', width: 1536, height: 1024 } });
  await assert.rejects(split(4, 'small'), { detail: { reason: 'low_resolution', width: 800, height: 800 } });
  await assert.rejects(split(6, 'square'), { detail: { reason: 'wrong_aspect', width: 1536, height: 1536 } });
  await assert.rejects(splitStickerSheet(Buffer.from('invalid'), 2), { detail: { reason: 'decode' } });
  await assert.rejects(splitStickerSheet(Buffer.alloc(0), 2), { detail: { reason: 'invalid_bytes' } });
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
