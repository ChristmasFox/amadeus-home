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
  const { text, style, ...design } = lettering(value as StickerOptions, true);
  return Object.fromEntries(Object.entries(design).flatMap(([key, raw]) => {
    const range = letteringRanges[key as keyof typeof letteringRanges];
    const field = range && typeof raw === 'number' && Number.isFinite(raw)
      ? Math.max(range[0], Math.min(range[1], Math.round(raw))) : raw;
    return validLettering({ [key]: field }) ? [[key, field]] : [];
  }));
}
