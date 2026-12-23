import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import type { OpenClawPluginApi } from 'openclaw/plugin-sdk/core';
import { prepareStickers, stickerPlans } from '../src/sticker-production.js';
import { pruneRejectedSheets, retainRejectedSheet } from '../src/sticker-diagnostics.js';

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
