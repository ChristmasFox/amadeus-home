import { validateAnimatedSticker } from './animated-sticker.js';
import { execFile } from 'node:child_process';

export const stickerStyles = ['auto', 'cute', 'bold', 'ink'] as const;
export const stickerLayouts = ['auto', 'top', 'bottom'] as const;
export type StickerOptions = {
  animated?: boolean;
  keepBackground?: boolean;
  text?: string;
  color?: string;
  style?: typeof stickerStyles[number];
  layout?: typeof stickerLayouts[number];
};

function runRenderer(source: Buffer, options: StickerOptions, proofs: boolean,
  signal: AbortSignal): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const { text, color, keepBackground, style, layout } = options;
    if (!source.length || source.length > 16 * 1024 * 1024 ||
        (text !== undefined && (typeof text !== 'string' || [...text].length > 32 || /[\p{C}\p{Zl}\p{Zp}]/u.test(text))) ||
        (keepBackground !== undefined && typeof keepBackground !== 'boolean')) {
      throw Error('invalid_sticker_input');
    }
    const child = execFile('/usr/bin/python3', ['-I', '/opt/amadeus/stickers/render.py'], {
      signal, timeout: options.animated ? 45_000 : 15_000, maxBuffer: proofs ? 3_000_000 : options.animated ? 500_000 : 100_000, encoding: 'buffer', env: { PATH: '/usr/bin:/bin' },
    }, (error, data) => {
      if (error || !data.length) reject(Error('sticker_render_failed'));
      else resolve(data);
    });
    child.stdin!.on('error', () => reject(Error('sticker_render_failed')));
    child.stdin!.write(JSON.stringify({ text, color, keepBackground, style, layout, proofs, animated: options.animated }) + '\n');
    child.stdin!.end(source);
  });
}

export async function renderSticker(source: Buffer, options: StickerOptions, signal: AbortSignal) {
  const result = await runRenderer(source, options, false, signal);
  if (options.animated) await validateAnimatedSticker(result);
  return result;
}

export async function renderStickerProofs(source: Buffer, options: StickerOptions, signal: AbortSignal) {
  const data = await runRenderer(source, options, true, signal);
  const { items, sheet, choices } = JSON.parse(data.toString()) as { items: string[]; sheet?: string; choices?: StickerOptions[] };
  if (items.length < 1 || items.length > 6 || (items.length > 1 && !sheet)) throw Error('invalid_sticker_proofs');
  const variants = items.map(item => Buffer.from(item, 'base64'));
  if (variants.some(item => !item.length || item.length > 100_000)) throw Error('invalid_sticker_size');
  return { variants, ...(choices ? { choices } : {}), preview: sheet ? Buffer.from(sheet, 'base64') : variants[0]! };
}
