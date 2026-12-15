import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const root = process.argv[2];
if (JSON.parse(readFileSync(join(root, 'package.json'))).version !== '0.6.2') {
  throw Error('Review the Codex video tool policy for this 9Router version');
}
const file = join(root, 'app/.next-cli-build/server/chunks/5330.js');
const source = readFileSync(file, 'utf8');
const before = 'new Set(["image_generation","web_search","web_search_preview","file_search","computer","computer_use_preview","code_interpreter","mcp","local_shell","tool_search"])';
const after = before.replace('"tool_search"', '"tool_search","video_read"');
const original = source.split(before).length - 1;
const patched = source.split(after).length - 1;
if (original + patched !== 1) throw Error('Unexpected Codex hosted tool allowlist');
if (original) writeFileSync(file, source.replace(before, after));
