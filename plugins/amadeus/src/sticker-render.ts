import { readFile } from 'node:fs/promises';
import { request } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { validateAnimatedSticker } from './animated-sticker.js';

export const stickerStyles = ['auto', 'cute', 'bold', 'ink'] as const;
export const stickerLayouts = ['auto', 'top', 'bottom', 'left', 'right'] as const;
export const stickerFonts = ['auto', 'micro', 'zen', 'kai', 'happy', 'poster', 'brush', 'grass',
  'running', 'pixel', 'marker', 'song', 'sans', 'round', 'mincho', 'heavy'] as const;

export const letteringRanges = {
  fontSize: [24, 100], outlineWidth: [0, 10], tilt: [-25, 25], curve: [-48, 48],
} as const;

export type StickerOptions = {
  animated?: boolean;
  keepBackground?: boolean;
  text?: string;
  color?: string;
  style?: typeof stickerStyles[number];
  layout?: typeof stickerLayouts[number];
  font?: typeof stickerFonts[number];
  outlineColor?: string;
  shadow?: boolean;
} & Partial<Record<keyof typeof letteringRanges, number>>;

// Keep tool prompts, recipients and other job metadata out of both drafts and render requests.
export function lettering(options: StickerOptions, overridesOnly = false): StickerOptions {
  const { text, color, style, layout, font, fontSize, outlineColor, outlineWidth, shadow, tilt, curve } = options;
  const fields = { text, color, style, layout, font, fontSize, outlineColor, outlineWidth, shadow, tilt, curve };
  return Object.fromEntries(Object.entries(fields).filter(([key, value]) =>
    value !== undefined && !(overridesOnly && value === 'auto' && ['style', 'layout', 'font'].includes(key))));
}

export const fontGuide = 'micro 微米黑、zen 正黑、kai 楷体、happy 快乐体、poster 黄油体、brush 毛笔、grass 草书、running 行书、song 宋体、sans 黑体、round 圆体、mincho 明朝体、heavy 粗黑、pixel 像素、marker 手绘。缺字会换字体。';

export function validLettering(p: Record<string, unknown>): boolean {
  if (p.font !== undefined && !stickerFonts.some(value => value === p.font)) return false;
  if (p.shadow !== undefined && typeof p.shadow !== 'boolean') return false;
  for (const [key, [min, max]] of Object.entries(letteringRanges)) {
    const value = p[key];
    if (value !== undefined && (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max)) return false;
  }
  if (p.outlineColor !== undefined && (typeof p.outlineColor !== 'string' || !/^#[0-9a-fA-F]{6}$/u.test(p.outlineColor))) return false;
  if (p.color !== undefined && (typeof p.color !== 'string' || !/^#[0-9a-fA-F]{6}$/u.test(p.color))) return false;
  if (p.style !== undefined && !stickerStyles.some(value => value === p.style)) return false;
  if (p.layout !== undefined && !stickerLayouts.some(value => value === p.layout)) return false;
  return true;
}

export function captionDesign(value: unknown): StickerOptions {
  if (!value || typeof value !== 'object') return {};
  const { text, ...design } = lettering(value as StickerOptions, true);
  return Object.fromEntries(Object.entries(design).flatMap(([key, raw]) => {
    const range = letteringRanges[key as keyof typeof letteringRanges];
    const field = range && typeof raw === 'number' && Number.isFinite(raw)
      ? Math.max(range[0], Math.min(range[1], Math.round(raw))) : raw;
    return validLettering({ [key]: field }) ? [[key, field]] : [];
  }));
}

type LocalFault = 'render_busy' | 'render_timeout' | 'render_transport' | 'render_rejected' | 'render_credential' | 'pack_busy';

export class StickerLocalFailure extends Error {
  constructor(readonly reason: LocalFault) {
    super('sticker_' + reason);
  }
}

export async function localStickerStep<T>(run: () => Promise<T>, active: () => boolean, retry: (cause: LocalFault) => void) {
  try {
    return await run();
  } catch (error) {
    if (!(error instanceof StickerLocalFailure) || !active() ||
        error.reason === 'render_rejected' || error.reason === 'render_credential') throw error;
    retry(error.reason);
    await delay(250);
    if (!active()) throw Error('sticker_cancelled');
    return run();
  }
}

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
