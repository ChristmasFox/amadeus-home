import { execFile } from 'node:child_process';

export const stickerStyles = ['auto', 'cute', 'bold', 'ink'] as const;
export const stickerLayouts = ['auto', 'top', 'bottom'] as const;
export type StickerOptions = {
  keepBackground?: boolean;
  text?: string;
  style?: typeof stickerStyles[number];
  layout?: typeof stickerLayouts[number];
};

export function renderSticker(source: Buffer, options: StickerOptions,
  signal: AbortSignal): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const { text, keepBackground, style, layout } = options;
    if (!source.length || source.length > 16 * 1024 * 1024 ||
        (text !== undefined && (typeof text !== 'string' || [...text].length > 32 || /[\p{C}\p{Zl}\p{Zp}]/u.test(text))) ||
        (keepBackground !== undefined && typeof keepBackground !== 'boolean')) {
      throw Error('invalid_sticker_input');
    }
    const child = execFile('/usr/bin/python3', ['-I', '/opt/amadeus/stickers/render.py'], {
      signal, timeout: 15_000, maxBuffer: 100_000, encoding: 'buffer', env: { PATH: '/usr/bin:/bin' },
    }, (error, data) => {
      if (error || !data.length) reject(Error('sticker_render_failed'));
      else resolve(data);
    });
    child.stdin!.on('error', () => reject(Error('sticker_render_failed')));
    child.stdin!.write(JSON.stringify({ text, keepBackground, style, layout }) + '\n');
    child.stdin!.end(source);
  });
}
