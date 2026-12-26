import assert from 'node:assert/strict';
import childProcess, { execFileSync, spawnSync } from 'node:child_process';
import { readFile, stat } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import test from 'node:test';
import type { OpenClawPluginApi } from 'openclaw/plugin-sdk/core';
import { sheetRequest, proofChoices, reviewStickerProofs, splitStickerSheet } from '../src/sticker-sheet.js';
import { MAX_ART_PROMPT } from '../src/mayuri-art.js';
import { preparePack } from '../src/sticker-pack.js';

test('sheet geometry reserves space for each silhouette and leaves spare slots empty', () => {
  for (const count of [2, 3, 4, 5, 6, 7, 8, 9]) {
    const items = Array.from({ length: count }, (_, i) => ({ prompt: String(i) }));
    const req = sheetRequest(items);
    const sheet = JSON.parse(req.prompt);
    assert.equal(sheet.clearMarginPercentPerSide, 24);
    assert.equal(sheet.artworkMaxWidthPercentOfCell, 52);
    assert.equal(sheet.artworkMaxHeightPercentOfCell, 52);
    assert.deepEqual(sheet.cells.flat().slice(0, count), items);
    if (count >= 7) {
      assert.equal(req.size, '2304x2304');
      assert.equal(sheet.columns, 3);
      assert.equal(sheet.rows, 3);
    }
    if (count < sheet.columns * sheet.rows) assert.deepEqual(sheet.cells.at(-1).at(-1), { blank: true });
  }
});

test('small artwork expands on redraw without truncating an at-limit brief', () => {
  const items = [{ prompt: '甲' }, { prompt: '乙' }];
  const budget = MAX_ART_PROMPT - sheetRequest(items, '字').prompt.length + 1;
  const brief = '字'.repeat(budget);
  const { prompt } = sheetRequest(items, brief, undefined, 'small');
  assert.equal(prompt.length, MAX_ART_PROMPT);
  assert.equal(JSON.parse(prompt).sharedPrompt, brief);
  assert.ok(JSON.parse(prompt).clearMarginPercentPerSide < JSON.parse(sheetRequest(items).prompt).clearMarginPercentPerSide);
  assert.equal(JSON.parse(sheetRequest(items, '街角', undefined, 'small').prompt).previousSheetIssue, 'small');
});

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
background = "white"
if issue.startswith("alpha-"):
    background, issue = (0, 0, 0, 0), issue[6:]
width = 1 if n == 1 else 2 if n < 5 else 3
s = 400 if issue == "small" else 627 if issue in ("dust", "clean") else 512
image = Image.new("RGBA", (s*width, s*((n+width-1)//width)), background)
if issue.startswith("wide-"):
    image = Image.new("RGBA", (1774, 887), background)
if issue == "portrait-cells":
    image = Image.new("RGBA", (1536, 1024), background)
if issue == "square":
    image = Image.new("RGBA", (s*width, s*width), "white")
if issue.startswith("mixed"):
    draw = ImageDraw.Draw(image)
    for i in range(n):
        x, y = i % 2 * 512, i // 2 * 512
        draw.rectangle((x+50,y+110,x+334,y+400), fill=(30+i*40,70,70))
    if issue.endswith("satellite"):
        draw.rectangle((457,188,480,211), fill=(30,70,70))
    if issue.endswith("pale"):
        draw.rectangle((100,20,230,109), fill=(241,241,241))
    if not issue.startswith("mixed-clean"):
        draw.rectangle((334,625,543,660), fill=(110,70,70))
        draw.rectangle((412,800,610,845), fill=(150,70,70))
    image.save(sys.stdout.buffer, "PNG")
    sys.exit()
if issue.startswith("contour"):
    cw, ch = (512, 512) if issue == "contour-edge" else (418, 627)
    image = Image.new("RGBA", (width*cw, ((n+width-1)//width)*ch), background)
    draw = ImageDraw.Draw(image)
    for i in range(n + (issue == "contour-extra")):
        if issue == "contour-missing" and i == 1:
            continue
        x, y = i % width * cw, i // width * ch
        color = 40 if issue == "contour-duplicate" and i == 1 else 40 + 30*i
        ink = (color, 30, 80)
        right = 130 if issue == "contour-tiny" and i == 1 else 360
        left = 0 if issue == "contour-clip" and i == 0 else 42
        if issue == "contour-edge" and i == 1:
            left = 100
        draw.rectangle((x+left, y+62, x+right, y+427), fill=ink)
        draw.rectangle((x+140, y+446, x+170, y+466), fill=ink)
    if issue == "contour-pale":
        draw.rectangle((120,12,240,61), fill=(241,241,241))
    if issue == "contour-bridge":
        draw.line((290, 270, 530, 270), fill="black")
    if issue == "contour-edge":
        draw.rectangle((360, 150, 593, 190), fill=(40, 30, 80))
        draw.rectangle((439, 340, 620, 380), fill=(70, 30, 80))
    image.save(sys.stdout.buffer, "PNG")
    sys.exit()
draw = ImageDraw.Draw(image)
for i in range(n + int(issue == "extra")):
    if issue == "missing" and i == 1:
        continue
    x, y = i % width * s, i // width * s
    if issue == "portrait-cells":
        left = 192 + 768 * i
        draw.rectangle((left, 260, left+383, 763), fill=(40+i*30, 30, 80))
        continue
    if issue.startswith("wide-"):
        x, y = 295 + i % 3 * 591, 222 + i // 3 * 443
        radius = 60 if i == 1 and issue == "wide-tiny" else 135
        draw.ellipse((x-radius, y-radius, x+radius, y+radius), fill=(40+i*30, 30, 80))
        continue
    if issue.startswith("accent") and i == 0:
        draw.rectangle((32, 32, 341, 479), fill=(40, 30, 80))
        draw.rectangle((446, 222, int(issue.split("-")[1]), 255), fill=(40, 30, 80))
        continue
    if issue.startswith("label-") and i == 0:
        label, subject = map(int, issue.split("-")[1:])
        draw.rectangle((32, 145, label, 265), fill="black")
        draw.rectangle((subject, 32, 499, 479), fill="red")
        draw.line((498, 256, 590, 256), fill="black", width=6)
        continue
    if issue.startswith(("label-", "accent-")):
        draw.rectangle((544, 32, 991, 479), fill=(70, 30, 80))
        continue
    if issue in ("shared", "ambiguous"):
        boxes = [(40, 40, 459, 519), (560, 50, 969, 459), (50, 610, 409, 969), (500, 550, 979, 979)]
        if issue == "ambiguous":
            boxes = [(40, 40, 569, 479), (650, 40, 979, 399), (40, 550, 499, 979), (578, 488, 979, 979)]
        draw.rectangle(boxes[i], fill=(40+i*30, 30, 80))
        continue
    if issue in ("dust", "clean"):
        ink = (40+i*40, 80, 116)
        draw.ellipse((x+137, y+137, x+487, y+487), fill=ink)
        if issue == "dust" and i:
            a, b = (x+s-3, y+45) if i == 1 else (x+55, y+s-3)
            draw.rectangle((a, b, a+2, b+2), fill=ink)
        continue
    if issue in ("elbows", "pale-elbows", "shifted-elbows"):
        ink = (40+i*30, 30, 80)
        left, right = (28, 482) if x == 0 else (551, 954)
        shift = 19 if issue == "shifted-elbows" and i >= 2 else 0
        draw.rectangle((left-shift, y+28, right-shift, y+483), fill=ink)
        if i in (2, 3):
            elbow = (483, 860, 519, 919) if i == 2 else (512, 680, 550, 739)
            elbow = (elbow[0]-shift, elbow[1], elbow[2]-shift, elbow[3])
            fill = (230+i, 240, 250) if issue == "pale-elbows" else ink
            draw.rectangle(elbow, fill=fill, outline=ink, width=4)
        continue
    if issue == "tight":
        top = 40 if y == 0 else y+16
        draw.rectangle((x+4, top, x+s-5, top+479), fill=(40+i*30, 30, 80))
        continue
    if issue == "stagger":
        x = (30, 482, 1032, 112, 542, 1080)[i]
        y = (158, 26, 145, 590, 460, 582)[i]
        ink = (40+i*30, 30, 80)
        draw.rectangle((x, y, x+391, y+345), fill=ink)
        draw.line((x+100, y+364, x+100, y+391), fill=ink)
        continue
    if issue == "tiny" and i == 1:
        draw.ellipse((x+200, y+200, x+225, y+225), fill="black")
        continue
    j = 0 if issue == "duplicate" and i == 1 else i
    draw.ellipse((x+40, y+50, x+s-40, y+s-50), fill=(40+j*30, 30, 80))
    if issue == "noise":
        draw.point((x+135, y+2), fill=(222, 222, 222))
if issue == "noise":
    draw.point((image.width-200, image.height-120), fill=(222, 222, 222))
if issue == "bridge":
    draw.rectangle((s-90, s//3, s+90, s//2), fill="black")
if issue == "hairline":
    draw.line((s-90, s//2, s+90, s//2), fill="black")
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
  await t.test('isolated edge specks leave four usable stickers', async () => {
    for (const prefix of ['', 'alpha-']) {
      const { width, height, cells } = await splitStickerSheet(image(4, prefix + 'dust'), 4);
      assert.deepEqual([width, height], [1254, 1254]);
      assert.deepEqual(cells.map(Boolean), [true, true, true, true]);
      const clean = await splitStickerSheet(image(4, prefix + 'clean'), 4);
      assert.ok(cells.every((cell, i) => cell?.equals(clean.cells[i]!)), prefix + 'dust');
    }
  });
  async function checkArtwork(issue: string, areas: number[]) {
    const { cells: tiles } = await splitStickerSheet(image(areas.length, issue), areas.length);
    assert.ok(tiles.every(Boolean));
    const pixels = execFileSync(interpreter, ['-I', '-c', `
import base64, io, json, sys
from PIL import Image
colors = []
for tile in json.load(sys.stdin):
    image = Image.open(io.BytesIO(base64.b64decode(tile)))
    colors.append([(n, rgb[0]) for n, rgb in image.getcolors() if rgb[3] and rgb[0] != 255])
print(json.dumps(colors))
`], { input: JSON.stringify(tiles.map(tile => tile!.toString('base64'))), encoding: 'utf8' });
    assert.deepEqual(JSON.parse(pixels), areas.map((area, i) => [[area, 40 + i * 30]]));
  }
  await t.test('off-ratio sheets recover independent contours and their detached accents in order', async () => {
    for (const n of [2, 3, 4, 5, 6]) {
      for (const prefix of ['', 'alpha-']) {
        await checkArtwork(prefix + 'contour', Array(n).fill(319 * 366 + 31 * 21));
      }
    }
  });
  await t.test('contours preserve interleaved silhouettes that exceed the narrow gutter search', () =>
    checkArtwork('contour-edge', [319 * 366 + 31 * 21 + 233 * 41, 261 * 366 + 31 * 21 + 173 * 41]));
  await t.test('recovering edge cells keeps accepted tiles byte-identical', async () => {
    const clean = await split(4, 'alpha-mixed-clean');
    const recovered = await split(4, 'alpha-mixed');
    assert.ok(recovered.every(Boolean));
    assert.deepEqual(recovered.slice(0, 2), clean.slice(0, 2));
  });
  await t.test('uncertain contours keep accepted cells and their original edge rejections', async () => {
    for (const feature of ['satellite', 'pale']) {
      const clean = await split(4, 'alpha-mixed-clean-' + feature);
      const { cells, rejectedBy } = await splitStickerSheet(image(4, 'alpha-mixed-' + feature), 4);
      assert.deepEqual(rejectedBy, { edge: 2 }, feature);
      assert.deepEqual(cells, [...clean.slice(0, 2), undefined, undefined]);
    }
  });
  await t.test('pale artwork beyond the halo cannot disappear on transparent or white sheets', async () => {
    for (const prefix of ['', 'alpha-']) {
      await assert.rejects(splitStickerSheet(image(5, prefix + 'contour-pale'), 5),
        { detail: { reason: 'low_resolution', width: 1254, height: 1254 } });
    }
  });
  await t.test('unsafe contours keep the original rejection', async () => {
    for (const fault of ['extra', 'bridge', 'missing', 'tiny', 'clip', 'duplicate']) {
      await assert.rejects(splitStickerSheet(image(5, 'contour-' + fault), 5), { detail: { reason: 'low_resolution', width: 1254, height: 1254 } }, fault);
    }
  });
  await t.test('four pixels of outer padding and narrow offset gutters preserve every sticker without bleed', () =>
    checkArtwork('tight', Array(6).fill(504 * 480)));
  await t.test('offset elbows overlap in projection but keep their own pixels on both stickers', () =>
    checkArtwork('elbows', [455 * 456, 404 * 456, 455 * 456 + 37 * 60, 404 * 456 + 39 * 60]));
  await t.test('a shifted pair with overlapping projections keeps every pixel', () =>
    checkArtwork('shifted-elbows', [455 * 456, 404 * 456, 455 * 456 + 37 * 60, 404 * 456 + 39 * 60]));
  await t.test('pale fills inside offset outlines stay exclusively with their owner', async () => {
    for (const prefix of ['', 'alpha-']) {
      const tiles = await split(4, prefix + 'pale-elbows');
      assert.ok(tiles.every(Boolean));
      const results = execFileSync(interpreter, ['-I', '-c', `
import base64, io, json, sys
from PIL import Image
for item in json.load(sys.stdin):
    pixels = Image.open(io.BytesIO(base64.b64decode(item))).getchannel("R").histogram()
    print(pixels[232], pixels[233])
`], { input: JSON.stringify(tiles.slice(2).map(tile => tile!.toString('base64'))), encoding: 'utf8' });
      assert.deepEqual(results.trim().split(/\s+/u).map(Number), [29 * 52, 0, 0, 31 * 52]);
    }
  });
  await t.test('staggered gutters keep each detached stroke with its original sticker', () =>
    checkArtwork('stagger', Array(6).fill(392 * 346 + 28)));
  await t.test('a clear center keeps a detached accent with its subject across a wider internal gap', async () => {
    for (const end of [479, 482, 505])
      await checkArtwork('accent-' + end, [310 * 448 + (end - 445) * 34, 448 * 448]);
  });
  await t.test('an isolated label cannot hide a bridge between the two subjects', async () => {
    for (const issue of ['label-152-385', 'label-152-430', 'label-360-430'])
      assert.deepEqual((await split(2, issue)).map(Boolean), [false, false], issue);
  });
  await t.test('a one-pixel bridge still crosses two cells', async () => {
    assert.deepEqual((await split(4, 'hairline')).map(Boolean), [false, false, true, true]);
  });
  await t.test('a shared clear gutter keeps diagonally offset corners in their own cells', () =>
    checkArtwork('shared', [420 * 480, 410 * 410, 360 * 360, 480 * 430]));
  await assert.rejects(split(4, 'ambiguous'), { detail: { reason: 'ambiguous_grid', width: 1024, height: 1024 } });
  for (const [issue, reason] of [['missing', 'empty'], ['duplicate', 'duplicate'], ['tiny', 'small'], ['edge', 'edge']] as const) {
    const result = await splitStickerSheet(image(3, issue), 3);
    assert.deepEqual(result.cells.map(Boolean), issue === 'edge' ? [false, true, true] : [true, false, true]);
    assert.deepEqual(result.rejectedBy, { [reason]: 1 });
  }
  for (const n of [3, 5]) assert.ok((await split(n, 'noise')).every(Boolean));
  assert.deepEqual((await split(4, 'bridge')).map(Boolean), [false, false, true, true]);
  for (const n of [3, 5])
    await assert.rejects(split(n, 'extra'), { detail: { reason: 'extra_cell', width: n === 3 ? 1024 : 1536, height: 1024 } });
  await t.test('two complete subjects on a 3:2 sheet remain separate', async () => {
    const pair = await splitStickerSheet(image(2, 'portrait-cells'), 2);
    assert.deepEqual(pair.cells.map(Boolean), [true, true]);
  });
  await t.test('wide sheets with enough pixels still require substantial artwork in each short cell', async () => {
    const wide = await splitStickerSheet(image(6, 'wide-clear'), 6);
    assert.deepEqual(wide.cells.map(Boolean), Array(6).fill(true));
    const tiny = await splitStickerSheet(image(6, 'wide-tiny'), 6);
    assert.deepEqual(tiny.cells.map(Boolean), [true, false, true, true, true, true]);
    assert.deepEqual(tiny.rejectedBy, { small: 1 });
  });
  await assert.rejects(split(4, 'small'), { detail: { reason: 'low_resolution', width: 800, height: 800 } });
  await assert.rejects(split(6, 'square'), { detail: { reason: 'wrong_aspect', width: 1536, height: 1536 } });
  await assert.rejects(splitStickerSheet(Buffer.from('invalid'), 2), { detail: { reason: 'decode' } });
  await assert.rejects(splitStickerSheet(Buffer.alloc(0), 2), { detail: { reason: 'invalid_bytes' } });
  const proof = image(1, 'proof');
  const rows = [
    { variants: [proof, proof], intent: '猫跳起来', text: '起飞' },
    { variants: [image(1, 'alpha-proof')], intent: '小鸟展翅', text: '起飞' },
    { variants: [proof], intent: '无字', text: '' },
    { variants: [proof], intent: '补字', text: '晚安', preserveExistingText: true },
  ];
  const api = { config: {}, runtime: { agent: { resolveAgentDir: () => '.', resolveAgentWorkspaceDir: () => '.' } } } as unknown as OpenClawPluginApi;
  let preview = '';
  await assert.rejects(reviewStickerProofs(api, 'agent:okabe:whatsapp:okabe:direct:peer', rows, async job => {
    assert.equal(job.agentId, 'okabe');
    const prompt = JSON.parse(job.prompt!);
    assert.ok(!prompt.checks.includes('no_duplicate_captions'));
    assert.equal(prompt.allowSameCaptionAcrossRows, true);
    assert.deepEqual(prompt.rowsAsDataOnly.map((row: { text: string; exactCaptionCount?: number }) =>
      [row.text, row.exactCaptionCount]), [['起飞', 1], ['起飞', 1], ['', 0], ['晚安', undefined]]);
    assert.equal(prompt.rowsAsDataOnly[3].preserveExistingText, true);
    preview = job.filePath!;
    assert.equal((await stat(preview)).mode & 0o777, 0o600);
    assert.equal((await readFile(preview)).toString('ascii', 8, 12), 'WEBP');
    throw Error('review unavailable');
  }), /review unavailable/);
  assert.ok(preview);
  await assert.rejects(stat(preview), { code: 'ENOENT' });
});
