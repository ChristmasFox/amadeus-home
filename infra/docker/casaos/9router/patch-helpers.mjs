import { randomUUID } from 'node:crypto';
import { chmod, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { pathToFileURL } from 'node:url';

export const VERSION = '0.6.2';

export function isMain(url) {
  return process.argv[1] && url === pathToFileURL(process.argv[1]).href;
}

export function rootArgument(options = '') {
  const index = process.argv.indexOf('--root');
  const root = index > 0 && process.argv[index + 1];
  if (!root || root.startsWith('--')) throw Error(`usage: ${basename(process.argv[1])} --root PATH${options}`);
  return root;
}

export async function checkPackage(root, errorCode) {
  const { version } = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
  if (version !== VERSION) throw Error(errorCode ?? `9router_version_mismatch:${version}`);
}

export async function* bundles(root, { skipUnreadable = false } = {}) {
  let entries;
  try {
    entries = await readdir(root, { withFileTypes: true });
  } catch (error) {
    if (skipUnreadable) return;
    throw error;
  }
  for (const entry of entries) {
    const path = join(root, entry.name);
    if (entry.isDirectory()) yield* bundles(path, { skipUnreadable });
    else if (entry.isFile() && path.endsWith('.js')) yield { path, source: await readFile(path, 'utf8') };
  }
}

export function replaceOnce(source, before, after, errorCode) {
  if (source.split(before).length !== 2) throw Error(errorCode);
  return source.replace(before, () => after);
}

export async function writePatch(path, output) {
  const mode = (await stat(path)).mode & 0o777;
  const temp = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(temp, output, { flag: 'wx', mode });
    await chmod(temp, mode);
    await rename(temp, path);
  } finally {
    await rm(temp, { force: true });
  }
}

export async function patchServerFile(root, relativePath, patch) {
  await checkPackage(root, 'unexpected_version');
  const path = join(root, 'app/.next-cli-build/server', relativePath);
  const source = await readFile(path, 'utf8');
  const output = patch(source);
  if (output !== source) await writePatch(path, output);
}

export async function installTtsPatch({ marker, matches, patch, label, countError }) {
  const root = rootArgument();
  await checkPackage(root);
  const candidates = [];
  for await (const { path, source } of bundles(root)) {
    if (source.includes(marker)) {
      console.log(`${label}=already-patched:${path}`);
      return;
    }
    if (matches(source)) candidates.push({ path, source });
  }
  if (candidates.length !== 1) throw Error(`${countError}:${candidates.length}`);
  const { path, source } = candidates[0];
  await writePatch(path, patch(source));
  console.log(`${label}=patched:${path}`);
}
