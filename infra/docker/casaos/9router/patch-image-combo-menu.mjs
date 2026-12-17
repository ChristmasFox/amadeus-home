// 9Router 0.6.2 ships the media Combo editor but enables no media kinds.
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

function replaceOnce(source, from, to) {
  if (source.split(from).length !== 2) throw Error('image_combo_menu_anchor_drift');
  return source.replace(from, () => to);
}

export function enableImageMenu(source) {
  const anchor = 'new Set([]),';
  const marker = 'new Set(["image"]),';
  if (!source.includes('/dashboard/media-providers/combo/') ||
      !source.includes('={image:"image-combo",tts:"tts-combo"}')) throw Error('image_combo_menu_page_drift');
  if (source.includes(marker) && source.includes('Kurisu · amadeus-image')) return source;
  const enabled = replaceOnce(source, anchor, marker);
  const label = /text-sm font-mono font-medium flex-1 truncate",children:(\w+)\.name}/.exec(enabled);
  if (!label) throw Error('image_combo_menu_label_drift');
  const name = label[1] + '.name';
  return replaceOnce(enabled, label[0], label[0].replace(name, name + '==="amadeus-image"?"Kurisu · amadeus-image":' + name));
}

export function install(root) {
  const read = path => readFileSync(path, 'utf8');
  if (JSON.parse(read(join(root, 'package.json'))).version !== '0.6.2') throw Error('unexpected_version');
  const build = join(root, 'app/.next-cli-build');
  const route = 'app/(dashboard)/dashboard/media-providers/[kind]';
  const server = join(build, 'server', route);
  const assets = join(build, 'static/chunks', route);
  const serverFile = join(server, 'page.js');
  const manifests = [server, join(server, '[id]')].map(dir => join(dir, 'page_client-reference-manifest.js'));
  const file = read(manifests[0]).match(/media-providers\/%5Bkind%5D\/(page-[a-f0-9]+\.js)/)?.[1];
  if (!file) throw Error('image_combo_menu_manifest_drift');
  const client = enableImageMenu(read(join(assets, file)));
  const ssr = enableImageMenu(read(serverFile));
  // Static chunks are immutable in browser caches. Give the modified page a
  // fresh filename in both Next.js manifests, including the nested route.
  const next = 'page-' + createHash('sha256').update(client).digest('hex').slice(0, 16) + '.js';
  const updated = manifests.map(path => replaceOnce(read(path), file, next));
  writeFileSync(join(assets, next), client);
  writeFileSync(serverFile, ssr);
  manifests.forEach((path, i) => writeFileSync(path, updated[i]));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) install(process.argv[2]);
