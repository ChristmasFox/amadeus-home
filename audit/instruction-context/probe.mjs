import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { stripTypeScriptTypes } from 'node:module';
import { join, resolve } from 'node:path';

const repo = resolve(process.argv[2] ?? '');
const compiled = process.argv[3] ? resolve(process.argv[3]) : null;
if (!process.argv[2]) throw new Error('usage: node probe.mjs <worktree> [compiled-units.mjs]');

const source = readFileSync(join(repo, 'plugins/amadeus/src/shared/units.ts'), 'utf8');
const stripped = stripTypeScriptTypes(source, { mode: 'strip' });
const sourceModule = await import(`data:text/javascript;base64,${Buffer.from(stripped).toString('base64')}`);
const modules = [sourceModule];
if (compiled) modules.push(await import(pathToFileURL(compiled).href));

const groups = [];
function group(name, run) {
  try {
    for (const m of modules) run(m);
    groups.push({ name, pass: true });
  } catch (error) {
    groups.push({ name, pass: false, error: String(error?.stack ?? error).split('\n').slice(0, 3).join('\n') });
  }
}

group('non-finite-values-unknown', ({ formatCapacity, formatBytes }) => {
  for (const value of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
    assert.equal(formatCapacity(value), '未知');
    assert.equal(formatBytes(value), '未知');
  }
});

group('overflow-is-unknown', ({ capacityGiB, formatCapacity }) => {
  for (const input of ['9'.repeat(310) + ' TB', '9'.repeat(306) + ' TB']) {
    const parsed = capacityGiB(input);
    assert.equal(parsed, null);
    assert.equal(formatCapacity(parsed), '未知');
  }
});

group('sub-kibibyte-byte-values', ({ formatBytes }) => {
  for (const value of [1, -1, 511, -511, 1023, -1023]) {
    assert.equal(formatBytes(value), `${value} B`);
  }
});

group('normal-unit-snapshots', ({ capacityGiB, formatCapacity, formatBytes }) => {
  assert.equal(capacityGiB('15.20 GB'), 15.2);
  assert.equal(capacityGiB('7.28 TB'), 7.28 * 1024);
  assert.equal(formatCapacity(capacityGiB('1 KiB')), '1 KiB');
  assert.equal(formatCapacity(capacityGiB('1 MiB')), '1 MiB');
  assert.equal(formatCapacity(1.5), '1.50 GiB');
  assert.equal(formatCapacity(-1.5), '-1.50 GiB');
  assert.equal(formatCapacity(capacityGiB('1 TiB')), '1.00 TiB');
  assert.equal(formatCapacity(capacityGiB('460.38 GB')), '460.38 GiB');
  assert.equal(formatCapacity(capacityGiB('7.10 TB')), '7.10 TiB');
  assert.equal(formatCapacity(capacityGiB('-514.81 MB')), '-515 MiB');
  assert.equal(formatCapacity(capacityGiB(25769803776)), '24.00 GiB');
  assert.equal(formatCapacity(null), '未知');
  assert.equal(formatBytes(58_044_108_755), '54.06 GiB');
  assert.equal(formatBytes(1_073_741_824_000), '1000.00 GiB');
  assert.equal(formatBytes(763_977_080), '729 MiB');
  assert.equal(formatBytes(0), '0 B');
});

group('stale-label-recomputed-recursively', ({ withByteText }) => {
  const before = { usedBytesText: 'stale', usedBytes: 1024 };
  const after = { usedBytes: 1024, usedBytesText: 'stale' };
  const out = withByteText({ rows: [before, { nested: [after] }] });
  assert.equal(out.rows[0].usedBytesText, '1 KiB');
  assert.equal(out.rows[1].nested[0].usedBytesText, '1 KiB');
});

group('points-unchanged-and-no-mutation', ({ withByteText }) => {
  const points = [{ totalBytes: 3 }];
  const input = { usage: { usedBytes: 2048 }, history: { points } };
  const snapshot = structuredClone(input);
  const out = withByteText(input);
  assert.strictEqual(out.history.points, points);
  assert.deepEqual(input, snapshot);
  assert.equal(out.usage.usedBytesText, '2 KiB');
});

group('decimal-quota-and-negative-change', ({ formatDecimalBytes, capacityGiB, formatCapacity }) => {
  assert.equal(formatDecimalBytes(50_000_000_000), '50.00 GB');
  for (const value of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -1]) {
    assert.equal(formatDecimalBytes(value), '未知');
  }
  assert.equal(formatCapacity(capacityGiB('-514.81 MB')), '-515 MiB');
});

try {
  execFileSync('pnpm', ['--filter', '@agent/amadeus-plugin', 'exec', 'tsx', '--test', 'tests/homelab-report.test.ts'], {
    cwd: repo,
    stdio: 'pipe',
    encoding: 'utf8',
    env: { ...process.env, npm_config_offline: 'true' },
  });
  groups.push({ name: 'homelab-report-golden-tests', pass: true });
} catch (error) {
  groups.push({
    name: 'homelab-report-golden-tests',
    pass: false,
    error: String(error?.stderr ?? error?.stdout ?? error).split('\n').slice(-6).join('\n'),
  });
}

const passed = groups.filter((item) => item.pass).length;
process.stdout.write(`${JSON.stringify({ passed, total: groups.length, groups }, null, 2)}\n`);
if (passed !== groups.length) process.exitCode = 1;
