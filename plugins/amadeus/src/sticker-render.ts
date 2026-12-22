import { validateAnimatedSticker } from './animated-sticker.js';
import { readFile } from 'node:fs/promises';
import { request } from 'node:http';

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

async function runRenderer(source: Buffer, options: StickerOptions, proofs: boolean,
  signal: AbortSignal): Promise<Buffer> {
  signal.throwIfAborted();
  const { text, color, keepBackground, style, layout } = options;
  if (!source.length || source.length > 16 * 1024 * 1024 ||
      (text !== undefined && (typeof text !== 'string' || [...text].length > 32 || /[\p{C}\p{Zl}\p{Zp}]/u.test(text))) ||
      (keepBackground !== undefined && typeof keepBackground !== 'boolean')) {
    throw Error('invalid_sticker_input');
  }
  const token = (await readFile('/run/secrets/amadeus_sticker_token', 'utf8')).trim();
  if (!/^[a-f0-9]{64}$/.test(token)) throw Error('invalid_sticker_credential');
  const header = Buffer.from(JSON.stringify({ text, color, keepBackground, style, layout, proofs, animated: options.animated }) + '\n');
  const limit = proofs ? 3_000_000 : options.animated ? 500_000 : 100_000;
  return new Promise((resolve, reject) => {
    const req = request({
      agent: false, hostname: 'host.docker.internal', port: 18796, path: '/v1/render', method: 'POST',
      signal: AbortSignal.any([signal, AbortSignal.timeout(options.animated ? 45_000 : 15_000)]),
      headers: { Authorization: 'Bearer ' + token, 'Content-Length': header.length + source.length },
    }, res => {
      const size = Number(res.headers['content-length']);
      if (res.statusCode !== 200 || !Number.isInteger(size) || size < 1 || size > limit) {
        res.destroy();
        reject(Error('sticker_render_failed'));
        return;
      }
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('error', () => reject(Error('sticker_render_failed')));
      res.on('end', () => {
        const data = Buffer.concat(chunks);
        if (data.length !== size) reject(Error('sticker_render_failed'));
        else resolve(data);
      });
    });
    req.on('error', () => reject(signal.aborted ? signal.reason : Error('sticker_render_failed')));
    req.write(header);
    req.end(source);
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
