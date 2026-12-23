import { validateAnimatedSticker } from './animated-sticker.js';
import { readFile } from 'node:fs/promises';
import { request } from 'node:http';
import { lettering, type StickerOptions } from './sticker-design.js';
import { StickerLocalFailure } from './sticker-local.js';
export { stickerStyles, stickerLayouts, type StickerOptions } from './sticker-design.js';

async function runRenderer(source: Buffer, options: StickerOptions, proofs: boolean,
  signal: AbortSignal): Promise<Buffer> {
  signal.throwIfAborted();
  const { text, keepBackground } = options;
  if (!source.length || source.length > 16 * 1024 * 1024 ||
      (text !== undefined && (typeof text !== 'string' || [...text].length > 32 || /[\p{C}\p{Zl}\p{Zp}]/u.test(text))) ||
      (keepBackground !== undefined && typeof keepBackground !== 'boolean')) {
    throw Error('invalid_sticker_input');
  }
  const token = (await readFile('/run/secrets/amadeus_sticker_token', 'utf8').catch(() => '')).trim();
  if (!/^[a-f0-9]{64}$/.test(token)) throw new StickerLocalFailure('render_credential');
  const header = Buffer.from(JSON.stringify({
    ...lettering(options), font: options.font ?? 'auto', keepBackground, proofs, animated: options.animated,
  }) + '\n');
  const limit = proofs ? 3_000_000 : options.animated ? 500_000 : 100_000;
  const timeout = AbortSignal.timeout(options.animated ? 50_000 : 20_000);
  return new Promise((resolve, reject) => {
    const req = request({
      agent: false, hostname: 'host.docker.internal', port: 18796, path: '/v1/render', method: 'POST',
      signal: AbortSignal.any([signal, timeout]),
      headers: { Authorization: 'Bearer ' + token, 'Content-Length': header.length + source.length },
    }, res => {
      const size = Number(res.headers['content-length']);
      if (res.statusCode !== 200 || !Number.isInteger(size) || size < 1 || size > limit) {
        res.destroy();
        const status = res.statusCode;
        const reason = status === 504 ? 'render_timeout'
          : status === 503 || status === 429 ? 'render_busy'
          : status === 401 || status === 403 ? 'render_credential' : 'render_rejected';
        reject(new StickerLocalFailure(reason));
        return;
      }
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('error', () => reject(new StickerLocalFailure('render_transport')));
      res.on('end', () => {
        const data = Buffer.concat(chunks);
        if (data.length !== size) reject(new StickerLocalFailure('render_transport'));
        else resolve(data);
      });
    });
    req.on('error', () => {
      if (signal.aborted && signal.reason?.name !== 'TimeoutError') return reject(signal.reason);
      reject(new StickerLocalFailure(timeout.aborted || signal.aborted ? 'render_timeout' : 'render_transport'));
    });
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
