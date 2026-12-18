import type { Completer } from './dm-digest.js';
import type { ImageGenerator } from './lab-personas.js';

export const POST_IMAGE_TIMEOUT_MS = 600_000;

export const POST_VOICE = [
  '像给熟人发照片。想想你在意什么，写照片看不出来的那半句。可以只说几个字，也可以补一句临时改的主意。',
  '角色感放在你的偏好、分寸和你注意到的细节里。偶尔也会懒得解释。不要每条都塞口头禅、实验、机关、世界线、拟人或省略号。',
  '别复述题面或描述整张图。避免每次都铺垫一件小事，再用“偏偏”“竟然”“原来”强行反转。不要编造群友说过的话或私人经历。',
].join('');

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
  parse: (raw: string) => { caption?: string; imagePrompt?: string; imageSummary?: string } | undefined,
) {
  for (let attempt = 0; attempt < 2; attempt++) {
    const instruction = attempt ? '\n上一稿缺少图文内容或与近期文案雷同。换一个关注点和开头，重新给出完整 JSON。' : '';
    const draft = parse(await complete(prompt + instruction, AbortSignal.timeout(45_000)));
    if (typeof draft?.caption !== 'string' || typeof draft.imagePrompt !== 'string') continue;
    const caption = draft.caption.replace(/\[react:[^\]]*\]/giu, '').trim();
    const imagePrompt = draft.imagePrompt.trim();
    if (caption && imagePrompt && !repeatsPost(caption, recent)) {
      return { caption, imagePrompt, imageSummary: typeof draft.imageSummary === 'string' ? draft.imageSummary.trim() : undefined };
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
