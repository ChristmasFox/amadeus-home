import type { Completer } from './dm-digest.js';
import type { ImageGenerator } from './lab-personas.js';

export const POST_IMAGE_TIMEOUT_MS = 600_000;

export const POST_VOICE = '想说什么、怎么说都由你。只分享适合公开的内容，不引用私聊或编造群友的发言。';

function compact(text: string): string {
  return text.toLowerCase().replace(/@[\p{L}\p{N}_+]+/gu, '').replace(/[^\p{L}\p{N}]/gu, '');
}

// Compare adjacent character pairs so Chinese captions need no word segmentation.
export function repeatsPost(text: string, recent: readonly string[]): boolean {
  const body = compact(text);
  if (!body) return true;
  const pairs = (s: string) => new Set(Array.from({ length: s.length - 1 }, (_, i) => s.slice(i, i + 2)));
  const a = pairs(body);
  return recent.some(previous => {
    const other = compact(previous);
    if (body === other) return true;
    if (Math.min(body.length, other.length) < 6) return false;
    const b = pairs(other);
    const common = [...a].filter(pair => b.has(pair)).length;
    return 2 * common >= 0.65 * (a.size + b.size);
  });
}

export async function draftPhotoPost(
  prompt: string, recent: readonly string[], complete: Completer,
  parse: (raw: string) => { caption?: string; imagePrompt?: string; imageSummary?: string; event?: unknown } | undefined,
) {
  for (let attempt = 0; attempt < 2; attempt++) {
    const instruction = attempt ? '\n上一稿缺少图文内容或与近期文案雷同。请重新构思并给出完整 JSON。' : '';
    const draft = parse(await complete(prompt + instruction, AbortSignal.timeout(45_000)));
    if (typeof draft?.caption !== 'string' || typeof draft.imagePrompt !== 'string') continue;
    const caption = draft.caption.replace(/\[react:[^\]]*\]/giu, '').trim();
    const imagePrompt = draft.imagePrompt.trim();
    if (caption && imagePrompt && !repeatsPost(caption, recent)) {
      return { caption, imagePrompt, event: draft.event, imageSummary: typeof draft.imageSummary === 'string' ? draft.imageSummary.trim() : undefined };
    }
  }
  return undefined;
}

export async function generatePostImage(generate: ImageGenerator, prompt: string, log?: (line: string) => void) {
  const signal = AbortSignal.timeout(POST_IMAGE_TIMEOUT_MS);
  try {
    const image = await generate(prompt, signal);
    if (!signal.aborted && image.length > 0) return image;
    log?.('image skipped reason=empty_or_expired');
  } catch {
    log?.(signal.aborted ? 'image skipped reason=timeout' : 'image skipped reason=generation_failed');
  }
  return undefined;
}
