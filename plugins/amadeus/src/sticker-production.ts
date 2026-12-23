import type { OpenClawPluginApi } from 'openclaw/plugin-sdk/core';
import type { MakeSticker, StickerDeliveryOptions } from './sticker.js';
import { MAX_ART_PROMPT, type ReferenceMode } from './mayuri-art.js';
import type { StickerProgress } from './drawing-theater.js';
import type { ImageGenerationFailureReason } from './image-generation-messages.js';
import { imageType, isGif } from './native-gif.js';
import { lettering, type StickerOptions } from './sticker-design.js';
import { renderStickerProofs } from './sticker-render.js';
import { localStickerStep, type StickerLocalFailure } from './sticker-local.js';
import { checkedChoices, reviewStickerProofs, sheetRequest, splitStickerSheet, StickerSheetError,
  type StickerArtwork, type StickerProofRow, type StickerSheetDetail } from './sticker-sheet.js';

export function animatedWebP(bytes: Buffer) {
  return bytes.length >= 30 && bytes.toString('latin1', 12, 16) === 'VP8X' && (bytes[20]! & 2) !== 0;
}

export function isAnimatedSticker(bytes: Buffer) {
  return isGif(bytes) || animatedWebP(bytes);
}

export async function stickerSource(api: OpenClawPluginApi, input: MakeSticker, runId: string, reference?: Buffer, embedded?: string, sheet?: ReturnType<typeof sheetRequest>) {
  if (input.action === 'convert' || input.action === 'caption' || input.action === 'revise') {
    if (!reference) throw Error('missing_reference');
    return reference;
  }
  if (reference && isAnimatedSticker(reference)) throw Error('still_reference_required');
  const motion = input.action === 'animate';
  const source = reference ? { buffer: reference, mimeType: imageType(reference) } : undefined;
  const model = api.config.agents?.defaults?.mediaModels?.image;
  const configuredLogicalModel = (typeof model === 'string' ? model : model?.primary)?.trim();
  if (!configuredLogicalModel) throw Error('missing_image_model');
  const request = {
    cfg: api.config, imageRouteContext: { configuredLogicalModel, runId, ...(motion ? { nativeGif: true } : { sticker: true }) },
    quality: input.quality ?? 'auto', count: 1, autoProviderFallback: false, timeoutMs: 300_000,
    size: sheet?.size ?? (motion ? 'auto' : '1024x1024'),
    prompt: sheet?.prompt ?? JSON.stringify({
      format: motion ? 'gif' : 'sticker', aspectRatio: '1:1', ...(motion ? { loop: true } : {}),
      background: input.keepBackground ? 'preserve' : '#ffffff',
      referenceMode: source ? input.referenceMode ?? 'edit' : undefined,
      embeddedText: embedded || undefined, sharedPrompt: input.sharedPrompt, prompt: input.prompt,
    }),
    ...(source ? { inputImages: [source] } : {}),
  };
  const { images } = await api.runtime.imageGeneration.generate(request);
  const bytes = images[0]?.buffer;
  if (images.length !== 1 || !Buffer.isBuffer(bytes)) throw Error('invalid_sticker_image');
  if (motion && !isGif(bytes)) throw Error('animation_gif_invalid');
  return bytes;
}

export function stickerPlans(input: MakeSticker, runId: string, mode: ReferenceMode, options: StickerOptions,
  animated: boolean, reference?: Buffer, visibleReference?: Buffer, draftDescription?: string) {
  let firstDesign: StickerOptions;
  return [undefined, ...(input.extras ?? [])].map((extra, index) => {
    const intent = extra?.referenceMode ?? mode;
    const reuse = !!extra && !extra.prompt;
    const revision = input.action === 'revise' ? { ...options, ...lettering(extra ?? input, true) } : undefined;
    const base = revision ?? (reuse ? firstDesign : intent === 'edit' ? options : input);
    const item = { ...input, ...base, ...extra, referenceMode: intent };
    const keep = revision ? revision.keepBackground : extra?.keepBackground ?? base.keepBackground;
    if (keep === undefined) delete item.keepBackground;
    const integrated = (extra ?? input).letteringMode === 'image';
    const text = (revision ?? extra ?? base).text ?? '';
    const design: StickerOptions = { ...lettering(revision ?? item), animated, text: integrated ? '' : text };
    if (keep !== undefined) design.keepBackground = keep;
    firstDesign ??= design;
    const artwork: StickerArtwork = {
      prompt: 'prompt' in item ? item.prompt : '',
      ...(integrated && text ? { embeddedText: text } : {}),
    };
    const idea = artwork.prompt ? [input.sharedPrompt, artwork.prompt].filter(Boolean).join('\n')
      : draftDescription ?? input.description ?? input.action;
    return {
      index, itemId: index ? runId + '-sticker-' + index : runId, item, artwork, design, reuse, integrated, text, idea,
      material: intent === 'none' ? undefined : intent === 'inspire' ? visibleReference : reference,
      description: extra?.description || extra?.text || input.description || design.text || draftDescription || '原创贴纸',
    };
  });
}

type Plan = ReturnType<typeof stickerPlans>[number];

export type StickerTrace = (event: StickerProgress |
  { stage: 'sent' | 'unknown' | 'failed' | 'clarify' | 'cancelled' | 'receipt' | 'receipt_failed' } |
  { stage: 'generate' | 'generated'; position: number; sheet: boolean } |
  { stage: 'generation_failed'; reason: ImageGenerationFailureReason } |
  ({ stage: 'sheet_invalid' } & StickerSheetDetail) |
  { stage: 'review_rejected' | 'review_unavailable' } |
  { stage: 'retry' | 'local_failure'; reason: StickerLocalFailure['reason'] } |
  { stage: 'archived'; completed: number; total: number }) => void;

export async function prepareStickers(api: OpenClawPluginApi, scope: string, plans: Plan[],
  { stickerRenderer: render = renderStickerProofs, stickerSheetSplitter: split = splitStickerSheet,
    stickerProofReview: review = reviewStickerProofs }: StickerDeliveryOptions,
  active: () => boolean, generationFailed: (error: unknown, id: string) => void,
  progress?: (event: StickerProgress) => void, trace?: StickerTrace) {
  const check = () => {
    if (!active()) throw Error('sticker_cancelled');
  };
  const first = plans[0]!;
  const compatible = plans.length > 1 && first.item.action === 'create' &&
    plans.every(({ item, design, reuse }) => !reuse && item.referenceMode === 'none' && !design.keepBackground &&
      (item.quality ?? 'auto') === (first.item.quality ?? 'auto'));
  const grid = compatible ? sheetRequest(plans.map(plan => plan.artwork), first.item.sharedPrompt) : undefined;
  const sheet = grid && grid.prompt.length <= MAX_ART_PROMPT ? grid : undefined;
  async function generate(plan: Plan, grid?: ReturnType<typeof sheetRequest>) {
    check();
    const id = sheet && !grid ? plan.itemId + '-repair' : plan.itemId;
    if (sheet && !grid) progress?.({ stage: 'repair', position: plan.index + 1 });
    const remote = ['create', 'edit', 'animate'].includes(plan.item.action);
    if (remote) trace?.({ stage: 'generate', position: plan.index + 1, sheet: !!grid });
    const bytes = await stickerSource(api, plan.item, id, plan.material, plan.artwork.embeddedText, grid).catch(error => {
      generationFailed(error, id);
      throw error;
    });
    if (remote && active()) trace?.({ stage: 'generated', position: plan.index + 1, sheet: !!grid });
    return bytes;
  }
  async function proof(plan: Plan, source: Buffer) {
    check();
    const result = await localStickerStep(
      () => render(source, plan.design, AbortSignal.timeout(plan.design.animated ? 50_000 : 20_000)),
      active, reason => trace?.({ stage: 'retry', reason }));
    const row: StickerProofRow = { variants: result.variants, intent: plan.idea, text: plan.text };
    if (plan.reuse || (plan.index === 0 && plans.some(p => p.reuse))) row.sharedArtwork = true;
    if (!plan.integrated && plan.text && plan.design.layout) row.layout = plan.design.layout;
    return { ...plan, source, result, row, column: 1 };
  }

  let cells: (Buffer | undefined)[] | undefined;
  let repairs = 0;
  if (sheet) {
    const image = await generate(first, sheet);
    check();
    const count = plans.length;
    const { width, height, cells: tiles } = await split(image, count);
    if (tiles.length !== count) throw new StickerSheetError({ reason: 'cell_count', count, width, height });
    repairs = count - tiles.filter(Boolean).length;
    if (repairs > count / 2)
      throw new StickerSheetError({ reason: 'damaged_cells', count, width, height, rejected: repairs });
    cells = tiles;
  }

  const prepared: Awaited<ReturnType<typeof proof>>[] = [];
  let upcoming: Buffer | undefined;
  for (const [index, plan] of plans.entries()) {
    const source = plan.reuse ? prepared[0]!.source : cells?.[index] ?? upcoming ?? await generate(plan);
    check();
    const next = plans[index + 1];
    const overlap = !sheet && next && !next.reuse && ['create', 'edit', 'animate'].includes(next.item.action);
    const [current, following] = await Promise.all([
      proof(plan, source).then(value => {
        if (plans.length > 1 && active()) progress?.({ stage: 'proof', completed: index + 1, total: plans.length });
        return value;
      }),
      overlap ? generate(next) : undefined,
    ]);
    prepared.push(current);
    upcoming = following;
  }
  if (prepared.length === 1) return prepared;

  let pending = prepared.filter(p => sheet || p.result.variants.length > 1);
  for (let attempt = 0; pending.length; attempt++) {
    check();
    progress?.({ stage: 'review' });
    const rows = pending.map(p => p.row);
    const answers = await review(api, scope, rows, undefined, active).catch(() => {
      trace?.({ stage: 'review_unavailable' });
      if (sheet) throw Error('invalid_sticker_review');
      return rows.map(() => 1);
    });
    const choices = checkedChoices(answers, rows);
    pending.forEach((p, i) => { p.column = choices[i]!; });
    const rejected = pending.filter(p => p.column === 0);
    if (!rejected.length) break;
    if (!cells || attempt || repairs + rejected.length > plans.length / 2 || rejected.some(p => !cells?.[p.index]))
      throw Error('sticker_review_failed');
    for (const { index } of rejected) {
      const plan = plans[index]!;
      prepared[index] = await proof(plan, await generate(plan));
    }
    pending = prepared;
  }
  return prepared;
}
