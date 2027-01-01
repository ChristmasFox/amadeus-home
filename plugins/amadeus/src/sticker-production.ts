import type { OpenClawPluginApi } from 'openclaw/plugin-sdk/core';
import type { MakeSticker, StickerDeliveryOptions } from './sticker.js';
import { MAX_ART_PROMPT, type ReferenceMode } from './mayuri-art.js';
import type { StickerProgress } from './drawing-theater.js';
import type { ImageGenerationFailureReason } from './image-generation-messages.js';
import { imageType, isGif } from './native-gif.js';
import { lettering, renderStickerProofs, localStickerStep, type StickerOptions,
  type StickerLocalFailure } from './sticker-render.js';
import { retainRejectedProofs, retainRejectedSheet } from './sticker-diagnostics.js';
import { checkedChoices, reviewStickerProofs, sheetRequest, splitStickerSheet, StickerSheetError,
  type ProofReason, type SheetIssue, type StickerArtwork, type StickerProofRow, type StickerSheetDetail } from './sticker-sheet.js';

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
      ...(!motion && input.extras ? { renderText: false } : { embeddedText: embedded || undefined }),
      sharedPrompt: input.sharedPrompt, prompt: input.prompt,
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
  const plans = [undefined, ...(input.extras ?? [])].map((extra, index) => {
    const intent = extra?.referenceMode ?? mode;
    const reuse = !!extra && !extra.prompt;
    const revision = input.action === 'revise' ? { ...options, ...lettering(extra ?? input, true) } : undefined;
    const base = revision ?? (reuse ? firstDesign : intent === 'edit' ? options : input);
    const item = { ...input, ...base, ...extra, referenceMode: intent };
    const keep = revision ? revision.keepBackground : extra?.keepBackground ?? base.keepBackground;
    if (keep === undefined) delete item.keepBackground;
    const integrated = (!input.extras || animated) && (extra ?? input).letteringMode === 'image';
    const text = (revision ?? extra ?? base).text ?? '';
    const design: StickerOptions = { ...lettering(revision ?? item), animated, text: integrated ? '' : text };
    if (keep !== undefined) design.keepBackground = keep;
    firstDesign ??= design;
    const artwork: StickerArtwork = { prompt: 'prompt' in item ? item.prompt : '' };
    const idea = artwork.prompt ? [input.sharedPrompt, artwork.prompt].filter(Boolean).join('\n')
      : draftDescription ?? input.description ?? input.action;
    return {
      index, itemId: index ? runId + '-sticker-' + index : runId, item, artwork, design, reuse, integrated, text, idea,
      material: intent === 'none' ? undefined : intent === 'inspire' ? visibleReference : reference,
      description: extra?.description || extra?.text || input.description || design.text || draftDescription || '原创贴纸',
    };
  });
  const first = plans[0]!;
  const compatible = plans.length > 1 && !animated && (input.action === 'create' || input.action === 'edit') &&
    (mode === 'none' || !!first.material) &&
    plans.every(({ item, design, reuse, material }) => !reuse && !design.keepBackground &&
      item.referenceMode === mode && material === first.material &&
      (item.quality ?? 'auto') === (first.item.quality ?? 'auto'));
  const artwork = plans.map(plan => plan.artwork);
  const grid = compatible ? sheetRequest(artwork, first.item.sharedPrompt, first.item.sheetLayout, undefined, mode) : undefined;
  const sheet = grid && grid.prompt.length <= MAX_ART_PROMPT ? grid : undefined;
  return { plans, artwork, sheet };
}

type Production = ReturnType<typeof stickerPlans>;
type Plan = Production['plans'][number];

export type StickerTrace = (event: StickerProgress |
  { stage: 'sent' | 'unknown' | 'failed' | 'clarify' | 'cancelled' | 'receipt' | 'receipt_failed' } |
  { stage: 'generate' | 'generated'; position: number; sheet: boolean } |
  { stage: 'generation_failed'; reason: ImageGenerationFailureReason } |
  ({ stage: 'sheet_invalid'; count?: number } & StickerSheetDetail) |
  { stage: 'proof_rejected'; position: number; reason: ProofReason } |
  { stage: 'reletter'; position: number } |
  { stage: 'review_rejected' | 'review_unavailable' } |
  { stage: 'retry' | 'local_failure'; reason: StickerLocalFailure['reason'] } |
  { stage: 'archived'; completed: number; total: number }) => void;

export async function prepareStickers(api: OpenClawPluginApi, scope: string, { plans, artwork, sheet }: Production,
  { stickerRenderer: render = renderStickerProofs, stickerSheetSplitter: split = splitStickerSheet,
    stickerProofReview: review = reviewStickerProofs }: StickerDeliveryOptions,
  active: () => boolean, generationFailed: (error: unknown, id: string) => void,
  progress?: (event: StickerProgress) => void, trace?: StickerTrace) {
  const check = () => {
    if (!active()) throw Error('sticker_cancelled');
  };
  const first = plans[0]!;
  async function generate(plan: Plan, id = plan.itemId, grid?: ReturnType<typeof sheetRequest>) {
    check();
    const remote = ['create', 'edit', 'animate'].includes(plan.item.action);
    if (remote) trace?.({ stage: 'generate', position: plan.index + 1, sheet: !!grid });
    const bytes = await stickerSource(api, plan.item, id, plan.material, plan.integrated ? plan.text : undefined, grid).catch(error => {
      generationFailed(error, id);
      throw error;
    });
    check();
    if (remote) trace?.({ stage: 'generated', position: plan.index + 1, sheet: !!grid });
    return bytes;
  }
  async function proof(plan: Plan, source: Buffer) {
    check();
    const result = await localStickerStep(
      () => render(source, plan.design, AbortSignal.timeout(plan.design.animated ? 50_000 : 20_000)),
      active, reason => trace?.({ stage: 'retry', reason }));
    check();
    const row: StickerProofRow = { variants: result.variants, intent: plan.idea, text: plan.text };
    if (['caption', 'convert', 'revise'].includes(plan.item.action)) row.preserveExistingText = true;
    if (plan.reuse || (plan.index === 0 && plans.some(p => p.reuse))) row.sharedArtwork = true;
    if (!plan.integrated && plan.text && plan.design.layout) row.layout = plan.design.layout;
    return { ...plan, source, result, row, column: 1 };
  }

  type Prepared = Awaited<ReturnType<typeof proof>>;
  const repaired = new Set<number>();
  async function repair(missing: Plan[], cells: (Buffer | undefined)[]) {
    for (let i = 0; i < missing.length; i += 2) {
      const pair = await Promise.allSettled(missing.slice(i, i + 2).map(async plan => {
        check();
        repaired.add(plan.index);
        progress?.({ stage: 'repair', position: plan.index + 1 });
        cells[plan.index] = await generate(plan, plan.itemId + '-repair');
      }));
      for (const result of pair) if (result.status === 'rejected') throw result.reason;
    }
  }

  async function prepare(cells?: (Buffer | undefined)[], approved: (Prepared | undefined)[] = []) {
    if (cells) await repair(plans.filter(p => !approved[p.index] && !cells[p.index]), cells);
    const prepared: Prepared[] = [];
    let upcoming: Buffer | undefined;
    for (const [index, plan] of plans.entries()) {
      const prior = approved[index];
      if (prior) {
        prepared.push(prior);
        continue;
      }
      const source = plan.reuse ? prepared[0]!.source :
        cells ? cells[index]! : upcoming ?? await generate(plan);
      const next = plans[index + 1];
      const overlap = !cells && next && !next.reuse && ['create', 'edit', 'animate'].includes(next.item.action);
      const [current, following] = await Promise.all([
        proof(plan, source).then(value => {
          if (!sheet && plans.length > 1 && active()) progress?.({ stage: 'proof', completed: index + 1, total: plans.length });
          return value;
        }),
        overlap ? generate(next) : undefined,
      ]);
      prepared.push(current);
      upcoming = following;
    }
    return prepared;
  }

  let round = 0;
  async function reviewSet(prepared: Prepared[], image?: Buffer) {
    const pending = sheet ? prepared : prepared.filter(p => p.result.variants.length > 1);
    if (!pending.length || prepared.length === 1) return [];
    check();
    progress?.({ stage: 'review' });
    const rows = pending.map(p => p.row);
    check();
    const answers = await review(api, scope, rows, undefined, active, !!image).catch(() => {
      check();
      trace?.({ stage: 'review_unavailable' });
      if (sheet) throw Error('invalid_sticker_review');
      return rows.map(() => 1);
    });
    check();
    const choices = checkedChoices(answers, rows);
    const rejected: { item: Prepared; reason: ProofReason }[] = [];
    pending.forEach((item, i) => {
      const choice = choices[i]!;
      item.column = typeof choice === 'number' ? choice : choice.column;
      if (item.column) return;
      const reason = typeof choice === 'number' ? 'unspecified' : choice.reason;
      rejected.push({ item, reason });
      trace?.({ stage: 'proof_rejected', position: item.index + 1, reason });
    });
    if (image && rejected.length) {
      await retainRejectedProofs(api, scope, first.itemId, ++round, image, rejected.map(({ item, reason }) => ({
        position: item.index + 1, reason, source: item.source, variants: item.result.variants,
      })));
      check();
    }
    return rejected;
  }

  if (!sheet) {
    const prepared = await prepare();
    if ((await reviewSet(prepared)).length) throw Error('sticker_review_failed');
    return prepared;
  }

  const count = plans.length;
  let issue: SheetIssue = 'review';
  async function splitPage(image: Buffer) {
    check();
    let page: Awaited<ReturnType<typeof split>>;
    try {
      page = await split(image, count);
    } catch (error) {
      check();
      if (!(error instanceof StickerSheetError) || error.detail.reason === 'splitter') throw error;
      issue = error.detail.reason;
      trace?.({ stage: 'sheet_invalid', ...error.detail, count });
      return;
    }
    check();
    const { width, height, cells, rejectedBy } = page;
    if (cells.length !== count) {
      issue = 'cell_count';
      trace?.({ stage: 'sheet_invalid', reason: 'cell_count', count, width, height });
      return;
    }
    const rejected = count - cells.filter(Boolean).length;
    if (rejected) {
      issue = rejectedBy?.edge ? 'edge' : rejectedBy?.small ? 'small' : 'damaged_cells';
      trace?.({ stage: 'sheet_invalid', reason: 'damaged_cells', count, width, height, rejected,
        ...(rejectedBy && { rejectedBy }) });
    }
    return { cells, damaged: rejected > count / 2 };
  }

  let relettered = false;
  let unreviewed: (Buffer | undefined)[] = [];
  let approved: (Prepared | undefined)[] = [];
  for (const pass of ['original', 'redraw'] as const) {
    check();
    const redraw = pass === 'redraw';
    progress?.({ stage: redraw ? 'redraw' : 'sheet' });
    const request = redraw ? sheetRequest(artwork, first.item.sharedPrompt, first.item.sheetLayout, issue, first.item.referenceMode) : sheet;
    const image = await generate(first, redraw ? first.itemId + '-redraw' : first.itemId, request);
    progress?.({ stage: 'sheetReady' });
    progress?.({ stage: 'cutting' });
    const page = await splitPage(image);
    if (!page || page.cells.some(cell => !cell)) await retainRejectedSheet(api, scope, first.itemId, pass, image);
    if (!redraw && (!page || page.damaged)) {
      unreviewed = page?.cells ?? [];
      continue;
    }
    const cells = plans.map((_, i) => page?.cells[i] ?? unreviewed[i]);
    if (cells.some((cell, i) => !approved[i] && !cell && repaired.has(i))) break;
    const prepared = await prepare(cells, approved);
    let patched = false;
    while (true) {
      const rejected = await reviewSet(prepared, image);
      if (!rejected.length) return prepared;
      const local: typeof rejected = [], art: Prepared[] = [];
      for (const { item, reason } of rejected) {
        if (!relettered && reason.startsWith('text_') && item.design.text?.trim() && !item.design.animated)
          local.push({ item, reason });
        else art.push(item);
      }
      const withinBudget = redraw || repaired.size + art.length <= count / 2;
      if (art.length && !patched && withinBudget && art.every(p => !repaired.has(p.index))) {
        patched = true;
        await repair(art, cells);
        for (const item of art) prepared[item.index] = await proof(item, cells[item.index]!);
      } else if (art.length || !local.length) break;
      for (const { item, reason } of local) {
        relettered = true;
        trace?.({ stage: 'reletter', position: item.index + 1 });
        const reposition = reason === 'text_position';
        const design: StickerOptions = {
          ...item.design, font: item.design.font === 'micro' ? 'zen' : 'micro',
          fontSize: reposition ? 56 : 76, outlineWidth: 5, tilt: 0, curve: 0, shadow: false,
        };
        if (reposition && (!design.layout || design.layout === 'auto'))
          design.layout = item.text.length <= 8 ? 'right' : 'top';
        prepared[item.index] = await proof({ ...item, design }, item.source);
      }
    }
    if (redraw) break;
    issue = 'review';
    approved = prepared.map(p => p.column ? p : undefined);
  }
  throw Error('sticker_review_failed');
}
