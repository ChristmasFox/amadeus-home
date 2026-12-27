import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

// Chat to Responses drops later system messages. At the Codex boundary the
// original system context is either instructions or leading developer input.
export function placeSpeechTurn(body) {
  const { input } = body;
  if (!Array.isArray(input)) return body;
  const isMessage = item => item && (!item.type || item.type === 'message');
  const user = input.findLastIndex(item => isMessage(item) && item.role === 'user');
  if (user < 0) return body;

  const header = '---\n\nOpenClaw plugin-injected system context. This block is not workspace file content.\n\n';
  const start = '\n<amadeus-speech-turn-v1>\n';
  const end = '\n</amadeus-speech-turn-v1>';
  let source;
  function inspect(text, index, part) {
    if (typeof text !== 'string' || !text.includes(start)) return true;
    if (source || text.indexOf(start) !== text.lastIndexOf(start)) return false;
    source = { text, index, part };
    return true;
  }

  if (!inspect(body.instructions)) return body;
  for (let i = 0; i < user; i++) {
    const item = input[i];
    if (item?.type === 'additional_tools') continue;
    if (!isMessage(item) || item.role !== 'developer') break;
    if (typeof item.content === 'string') {
      if (!inspect(item.content, i)) return body;
    } else if (Array.isArray(item.content)) {
      for (const [j, part] of item.content.entries()) {
        if (part?.type === 'input_text' && !inspect(part.text, i, j)) return body;
      }
    }
  }
  if (!source) return body;
  const { text, index, part } = source;
  const begin = text.indexOf(start);
  const finish = text.indexOf(end, begin + start.length);
  const fence = text.lastIndexOf(header, begin);
  if (fence < 0 || finish < 0 || text.indexOf(end) !== text.lastIndexOf(end)
    || text.indexOf('\n\n---', fence + header.length) < finish + end.length
    || text[finish + end.length] !== '\n' || finish - begin > 1024) return body;
  const turn = text.slice(begin + start.length, finish);
  const lines = turn.split('\n');
  if (lines.length > 3 || turn.includes('<') || turn.includes('>')) return body;
  let receipt;
  try { receipt = JSON.parse(lines.at(-1)); } catch { return body; }
  const validDelivery = entry => Number.isSafeInteger(entry?.at) && entry.at >= 0
    && ['voice', 'text', 'fallback'].includes(entry.requested)
    && ['voice+text', 'voice', 'text', 'none'].includes(entry.sent)
    && Object.keys(entry).every(key => ['at', 'requested', 'sent', 'failureStage', 'failure', 'fallback', 'durationMs'].includes(key));
  if (typeof receipt?.configured !== 'boolean' || ![true, false, 'unknown'].includes(receipt.available)
    || !Object.keys(receipt).every(key => ['configured', 'available', 'last', 'lastVoice'].includes(key))
    || (receipt.last !== null && !validDelivery(receipt.last))
    || (receipt.lastVoice !== undefined && !validDelivery(receipt.lastVoice))) return body;

  const fixed = text.slice(0, begin) + text.slice(finish + end.length);
  const next = { ...body, input: [...input] };
  if (index === undefined) next.instructions = fixed;
  else {
    const message = input[index];
    const content = part === undefined ? fixed : message.content.with(part, { ...message.content[part], text: fixed });
    next.input[index] = { ...message, content };
  }
  next.input.splice(user, 0, { type: 'message', role: 'developer', content: [{ type: 'input_text', text: turn }] });
  return next;
}

const anchor = 'Object.keys(b)))C.has(a)||delete b[a];return b}}}';
export function patch(source) {
  const replacement = anchor.replace('return b', () => 'return (' + placeSpeechTurn + ')(b)');
  const count = text => source.split(text).length - 1;
  if (count(anchor) + count(replacement) !== 1 || count('transformRequest(a,b,c,d){this._isCompact') !== 1)
    throw Error('speech_turn_anchor_drift');
  return source.replace(anchor, () => replacement);
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const root = resolve(process.argv[2]);
  if (JSON.parse(readFileSync(resolve(root, 'package.json'))).version !== '0.6.2') throw Error('unexpected_version');
  const file = resolve(root, 'app/.next-cli-build/server/chunks/5330.js');
  const source = readFileSync(file, 'utf8');
  const next = patch(source);
  if (source !== next) writeFileSync(file, next);
}
