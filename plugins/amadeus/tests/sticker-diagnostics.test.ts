import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import type { OpenClawPluginApi } from 'openclaw/plugin-sdk/core';
import { checkedChoices, proofChoices } from '../src/sticker-sheet.js';
import { prepareStickers, stickerPlans } from '../src/sticker-production.js';
import { pruneRejectedSheets, retainRejectedProofs, retainRejectedSheet } from '../src/sticker-diagnostics.js';

const sheet = Buffer.from('524946462e000000574542505650384c220000002fffc17f100750d55695a880018140b2bff70c45f43fe33ffff9cf7ffef39ffffc1f', 'hex');

function fixture(t: TestContext) {
  const old = process.env.TMPDIR;
  const root = mkdtempSync(join(tmpdir(), 'sheet-test-'));
  process.env.TMPDIR = root;
  t.after(() => {
    if (old === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = old;
    rmSync(root, { recursive: true, force: true });
  });
  const file = join(root, 'life.json');
  const warnings: string[] = [];
  const api = { pluginConfig: { labLifeStateFile: file }, logger: { warn: (s: string) => warnings.push(s) } } as unknown as OpenClawPluginApi;
  const save = (run: string, pass: 'original' | 'redraw' = 'original', image = sheet) =>
    retainRejectedSheet(api, 'private-chat', run, pass, image);
  return { root, file, warnings, save, api };
}

test('rejected sheets remain private and both attempts expire without another order', async t => {
  const { root, file, warnings, save } = fixture(t);
  const start = Date.now();
  await save('../sensitive');
  await save('../sensitive', 'redraw');
  assert.deepEqual(warnings, []);
  assert.equal(readdirSync(root).length, 1);
  const folder = join(root, readdirSync(root)[0]!);
  assert.equal(statSync(folder).mode & 0o777, 0o700);
  const names = readdirSync(folder);
  assert.equal(names.length, 2);
  for (const name of names) {
    assert.doesNotMatch(name, /private-chat|sensitive/);
    assert.equal(statSync(join(folder, name)).mode & 0o777, 0o600);
    assert.deepEqual(readFileSync(join(folder, name)), sheet);
  }
  writeFileSync(join(folder, 'other'), 'other');
  pruneRejectedSheets(file, start + 29 * 60_000);
  assert.equal(readdirSync(folder).length, 3);
  pruneRejectedSheets(file, Date.now() + 30 * 60_000);
  assert.deepEqual(readdirSync(folder), ['other']);
});

test('diagnostics skip invalid payloads and cap concurrent writes across orders', async t => {
  const { root, warnings, save } = fixture(t);
  await save('bad', 'original', Buffer.from('not a sheet'));
  await save('big', 'original', Buffer.concat([sheet, Buffer.alloc(16 * 1024 * 1024)]));
  assert.deepEqual(readdirSync(root), []);
  await Promise.all(Array.from({ length: 7 }, (_, i) => save(String(i))));
  const folder = join(root, readdirSync(root)[0]!);
  assert.equal(readdirSync(folder).length, 4);
  assert.deepEqual(warnings, []);
});

test('unsafe diagnostics storage cannot redirect writes or interrupt repair', async t => {
  const { root, save, warnings } = fixture(t);
  await save('valid');
  const folder = join(root, readdirSync(root)[0]!);
  rmSync(folder, { recursive: true });
  symlinkSync(root, folder);
  await save('sensitive');
  assert.equal(readdirSync(root).length, 1);
  assert.equal(warnings.length, 1);
  assert.doesNotMatch(warnings[0]!, /sensitive|private-chat|sheet-test-/);
});

test('a successful redraw delivers only accepted cells and retains only the failed sheet', async t => {
  const { root, api } = fixture(t);
  const accepted = [Buffer.of(1), Buffer.of(2)];
  const redraw = Buffer.concat([sheet, Buffer.of(1)]);
  const pages = [sheet, redraw];
  Object.assign(api, {
    config: { agents: { defaults: { mediaModels: { image: 'test/image' } } } },
    runtime: { imageGeneration: { generate: async () => ({ images: [{ buffer: pages.shift() }] }) } },
  });
  const plans = stickerPlans({ action: 'create', prompt: 'a', extras: [{ prompt: 'b' }] }, 'test', 'none', {}, false);
  const prepared = await prepareStickers(api, 'test', plans, {
    stickerSheetSplitter: async bytes => ({ width: 1024, height: 512,
      cells: bytes.equals(sheet) ? [undefined, undefined] : accepted }),
    stickerRenderer: async source => ({ variants: [Buffer.from(source)], preview: Buffer.from(source) }),
    stickerProofReview: async () => [1, 1],
  }, () => true, () => {});
  assert.deepEqual(prepared.map(p => p.source), accepted);
  const folder = join(root, readdirSync(root)[0]!);
  const names = readdirSync(folder);
  assert.equal(names.length, 1);
  assert.deepEqual(readFileSync(join(folder, names[0]!)), sheet);
});

function reviewFixture(t: TestContext, answers: unknown[][]) {
  const { root, file, api, warnings } = fixture(t);
  const image = (n: number) => Buffer.concat([sheet, Buffer.of(n)]);
  const calls: string[] = [], events: { stage: string }[] = [], seen: Buffer[][] = [];
  const cells = [image(1), image(2), image(3)];
  Object.assign(api, {
    config: { agents: { defaults: { mediaModels: { image: 'test/image' } } } },
    runtime: { imageGeneration: { generate: async ({ prompt }: { prompt: string }) => {
      const request = JSON.parse(prompt);
      calls.push(request.format === 'sticker_sheet' ? 'sheet' : request.prompt);
      return { images: [{ buffer: image(10 + calls.length) }] };
    } } },
  });
  const plans = stickerPlans({ action: 'create', prompt: 'private-a', text: 'caption-a', color: '#154590',
    style: 'cute', layout: 'bottom', extras: [
      { prompt: 'private-b', text: 'caption-b', layout: 'auto' }, { prompt: 'private-c' },
    ] }, 'secret-id', 'none', {}, false);
  const run = () => prepareStickers(api, 'private-chat', plans, {
    stickerSheetSplitter: async () => ({ width: 1024, height: 1024, cells }),
    stickerRenderer: async (source, design) => {
      const preview = Buffer.concat([source, Buffer.of(design.fontSize ?? 0)]);
      return { variants: [preview], preview };
    },
    stickerProofReview: async (_, __, rows, ___, ____, explain) => {
      assert.equal(explain, true);
      seen.push(rows.map(row => row.variants[0]!));
      return checkedChoices(answers.shift(), rows);
    },
  }, () => true, () => {}, undefined, event => events.push(event));
  return { run, calls, events, seen, cells, root, file, warnings, image };
}

test('lettering rejection keeps the art and accepted rows, and saves only the rejected draft and proofs', async t => {
  const reason = 'text_unreadable';
  const f = reviewFixture(t, [[{ column: 0, reason }, 1, 1], [1, 1, 1]]);
  const result = await f.run();
  assert.deepEqual(f.calls, ['sheet']);
  assert.deepEqual(result.map(row => row.source), f.cells);
  assert.equal(result[0]!.design.text, 'caption-a');
  assert.equal(result[0]!.design.layout, 'bottom');
  assert.equal(result[0]!.design.color, '#154590');
  assert.equal(result[0]!.design.style, 'cute');
  assert.equal(f.seen.length, 2);
  assert.notDeepEqual(f.seen[1]![0], f.seen[0]![0]);
  assert.deepEqual(f.seen[1]!.slice(1), f.seen[0]!.slice(1));
  assert.deepEqual(result[0]!.result.preview, f.seen[1]![0]);
  assert.ok(f.events.some(e => e.stage === 'reletter'));
  const dir = join(f.root, readdirSync(f.root)[0]!);
  const files = readdirSync(dir);
  assert.equal(files.length, 1);
  assert.match(files[0]!, /^\d{13}-[a-f0-9]{16}-review-1\.json$/);
  const path = join(dir, files[0]!);
  assert.equal(statSync(path).mode & 0o777, 0o600);
  const payload = readFileSync(path, 'utf8');
  assert.doesNotMatch(payload + JSON.stringify(f.events), /private|secret|caption/);
  assert.deepEqual(JSON.parse(payload), { round: 1, sheet: f.image(11).toString('base64'), rows: [
    { reason, position: 1, source: f.cells[0]!.toString('base64'), variants: [f.seen[0]![0]!.toString('base64')] },
  ] });
  writeFileSync(path + '.tmp', 'interrupted');
  pruneRejectedSheets(f.file);
  assert.ok(statSync(path + '.tmp'));
  pruneRejectedSheets(f.file, Date.now() + 30 * 60_000);
  assert.deepEqual(readdirSync(dir), []);
  assert.deepEqual(f.warnings, []);
});

test('mixed rejections change only affected rows and use a single full-set verification', async t => {
  const f = reviewFixture(t, [[{ column: 0, reason: 'cropped' }, { column: 0, reason: 'text_position' }, 1], [1, 1, 1]]);
  const items = await f.run();
  assert.deepEqual(f.calls, ['sheet', 'private-a']);
  assert.deepEqual(items.map(item => item.source), [f.image(12), ...f.cells.slice(1)]);
  assert.equal(items[1]!.design.layout, 'top');
  assert.equal(items[1]!.design.text, 'caption-b');
  assert.deepEqual(f.seen.map(rows => rows.length), [3, 3]);
  assert.deepEqual(f.seen[1]![2], f.seen[0]![2]);
});

test('persistent rejection cannot loop or ship a rejected item and retains each attempted draft', async t => {
  const f = reviewFixture(t, Array(8).fill([1, { column: 0, reason: 'text_mismatch' }, 1]));
  await assert.rejects(f.run(), /sticker_review_failed/);
  assert.deepEqual(f.calls, ['sheet', 'private-b', 'sheet']);
  assert.equal(f.seen.length, 4);
  const dir = join(f.root, readdirSync(f.root)[0]!);
  const records = readdirSync(dir).sort().map(file => JSON.parse(readFileSync(join(dir, file), 'utf8')));
  assert.deepEqual(records.map(r => r.round), [1, 2, 3, 4]);
  assert.equal(records[2].rows[0].source, f.image(12).toString('base64'));
  assert.equal(records[2].rows[0].reason, 'text_mismatch');
});

test('proof choices validate structured reasons and columns without accepting free text or extra fields', () => {
  const rows = [{ variants: [sheet], text: 'sample', intent: 'sample' }];
  assert.deepEqual(proofChoices('[{"column":1}]', rows), [1]);
  const failure = [{ column: 0, reason: 'wrong_expression' }];
  assert.deepEqual(proofChoices(JSON.stringify(failure), rows), failure);
  for (const value of [{ column: 0 }, { column: 2 }, { column: 1, reason: 'cropped' }, { column: -1 },
    { column: 0, reason: 'private' }, { column: 0, reason: 'cropped', extra: 'text' }, null, []])
    assert.throws(() => proofChoices(JSON.stringify([value]), rows), /invalid_sticker_review/);
});

test('explicit proof row numbers must match the one-based order for both acceptance and rejection', () => {
  const rows = [1, 2].map(() => ({ variants: [sheet], text: 'sample', intent: 'sample' }));
  assert.deepEqual(proofChoices('[{"row":1,"column":1},{"row":2,"column":1}]', rows), [1, 1]);
  assert.deepEqual(proofChoices('[{"row":1,"column":1},{"row":2,"column":0,"reason":"text_mismatch"}]', rows),
    [1, { column: 0, reason: 'text_mismatch' }]);
  for (const row of [1, 0, 3, '2', null]) {
    for (const choice of [{ column: 1 }, { column: 0, reason: 'cropped' }])
      assert.throws(() => checkedChoices([{ row: 1, column: 1 }, { row, ...choice }], rows), /invalid_sticker_review/);
  }
  for (const choice of [{}, { column: 0 }, { column: 2 }, { column: 1, extra: true }, { column: 0, reason: 'other' }])
    assert.throws(() => checkedChoices([1, { row: 2, ...choice }], rows), /invalid_sticker_review/);
});

test('review diagnostics bound concurrent orders and preserve sheet diagnostics separately', async t => {
  const { api, root, save, warnings } = fixture(t);
  await save('original');
  await Promise.all(Array.from({ length: 8 }, (_, i) =>
    retainRejectedProofs(api, 'private', 'run-' + i, 1, sheet, [
      { position: 1, reason: 'cropped', source: sheet, variants: [sheet] },
    ])));
  const dir = join(root, readdirSync(root)[0]!);
  const names = readdirSync(dir);
  assert.deepEqual(warnings, []);
  assert.equal(names.length, 5);
  assert.equal(names.filter(name => name.endsWith('.json')).length, 4);
  assert.equal(names.filter(name => name.endsWith('original')).length, 1);
});
