import type { ArtBrief, Delegation } from './mayuri-art.js';
import type { StickerChoice } from './sticker-choice.js';
import type { StickerRequest } from './sticker.js';
import { animationFailures, type AnimationFailure } from './animation-status.js';
import { createDeliveryEnvelope, createSilentDelivery, type AttachmentPart, type DeliveryContext, type DeliveryEnvelope } from './delivery-envelope.js';
import { runReactions, stripReactFromEnvelope } from './whatsapp-react.js';
import { decodeAgentReply, truncatedReply } from './delivery-decoder.js';
import { isDegenerateRun, isFragmentText, isIncompleteJsonText } from './truncated-output.js';
import { normalizeImageCaption } from './image-caption.js';
import { applyReplyLink } from './reply-links.js';

export type MediaCompletion = Readonly<{
  taskId: string;
  sourceSessionKey: string;
  modelId?: string;
  parts: Promise<readonly AttachmentPart[]>;
  expiresAt: number;
}>;

export type ArtPlan = {
  runId?: string;
  groupMessage?: Pick<ArtBrief, 'group' | 'messageId' | 'sender'>;
};

/** Per-run accumulator is part of settlement, never an automatic media sender. */
export class DeliveryRuns {
  private runs = new Map<string, { context: DeliveryContext; artPlan?: ArtPlan; brief?: ArtBrief; delegation?: Delegation; directArt?: Delegation; envelope?: DeliveryEnvelope; raw?: unknown; decodeStatus?: 'structured' | 'silent' | 'malformed'; agentFailed?: boolean; backgroundAnimation?: boolean; statusPhoto?: AttachmentPart; choice?: StickerChoice; sticker?: StickerRequest; animation?: 'queued' | 'failed'; animationFailure?: string; animationImages?: readonly string[]; prepared?: DeliveryEnvelope; preparedCaptionSource?: 'native_completion' | 'none'; preparing?: Promise<DeliveryEnvelope>; jobs: Promise<readonly AttachmentPart[]>[]; mediaCompletion?: MediaCompletion | undefined; replyLink?: string | undefined; replyLinkBlocked?: boolean }>();
  private sessions = new Map<string, string>();
  private mediaCompletions = new Map<string, MediaCompletion>();
  private mediaCompletionClaimants = new Map<string, string>();
  private settledMediaCompletions = new Set<string>();
  private readonly mediaCompletionTtlMs = 5 * 60_000;

  // Native follow-ups bypass the inbound WhatsApp voice plan. Wait before
  // dispatch, while the original message still owns its transport and quote.
  private captions = new Map<string, { sessionKey: string; done: Promise<void>; finish: () => void }>();
  private waitingTurns = new Map<string, Promise<void>>();

  private trackCaption(runId: string, sessionKey: string, expiresAt: number): void {
    if (this.captions.has(runId)) return;
    let release!: () => void;
    const done = new Promise<void>(resolve => { release = resolve; });
    const finish = () => {
      clearTimeout(timer);
      this.captions.delete(runId);
      release();
    };
    const timer = setTimeout(finish, Math.max(0, expiresAt - Date.now()));
    timer.unref();
    this.captions.set(runId, { sessionKey, done, finish });
  }

  afterWhatsAppCaption<T>(sessionKey: string, dispatch: () => Promise<T>): Promise<T> {
    const active = () => Array.from(this.captions.values()).find(caption => caption.sessionKey === sessionKey);
    const previous = this.waitingTurns.get(sessionKey);
    if (!previous && !active()) return dispatch();
    const result = (async () => {
      await previous;
      for (let caption = active(); caption; caption = active()) await caption.done;
      return dispatch();
    })();
    const clear = () => {
      if (this.waitingTurns.get(sessionKey) === tail) this.waitingTurns.delete(sessionKey);
    };
    const tail = result.then(clear, clear);
    this.waitingTurns.set(sessionKey, tail);
    return result;
  }

  /** A runtime-owned image claim waiting for the native completion turn. */
  registerMediaCompletion(completion: MediaCompletion): void {
    this.pruneMediaCompletions();
    const existing = this.mediaCompletions.get(completion.sourceSessionKey);
    if (existing && existing.taskId !== completion.taskId) throw new Error('image_completion_identity_conflict');
    this.mediaCompletions.delete(completion.sourceSessionKey);
    this.mediaCompletionClaimants.delete(completion.sourceSessionKey);
    this.mediaCompletions.set(completion.sourceSessionKey, { ...completion, expiresAt: Date.now() + this.mediaCompletionTtlMs });
  }

  isMediaCompletionProvenance(input: { sourceTool?: string; sourceSessionKey?: string }): boolean {
    this.pruneMediaCompletions();
    if (input.sourceTool !== 'image_generate' || typeof input.sourceSessionKey !== 'string') return false;
    const claimant = this.mediaCompletionClaimants.get(input.sourceSessionKey);
    return this.mediaCompletions.has(input.sourceSessionKey) && !(claimant && this.runs.get(claimant)?.prepared);
  }

  claimMediaCompletion(runId: string, sourceSessionKey: string): boolean {
    this.pruneMediaCompletions();
    const run = this.runs.get(runId);
    const completion = this.mediaCompletions.get(sourceSessionKey);
    if (!run || !completion || run.context.origin !== 'media_completion') return false;
    const claimant = this.mediaCompletionClaimants.get(sourceSessionKey);
    if (claimant && claimant !== runId) {
      const previous = this.runs.get(claimant);
      if (previous?.prepared) return false;
      this.captions.get(claimant)?.finish();
      if (previous?.mediaCompletion?.sourceSessionKey === sourceSessionKey) previous.mediaCompletion = undefined;
    }
    if (run.context.channel === 'whatsapp') this.trackCaption(runId, run.context.sessionKey, completion.expiresAt);
    run.mediaCompletion = completion;
    this.mediaCompletionClaimants.set(sourceSessionKey, runId);
    return true;
  }

  mediaCompletionFor(runId: string): MediaCompletion | undefined { return this.runs.get(runId)?.mediaCompletion; }

  releaseMediaCompletion(runId: string): void {
    this.captions.get(runId)?.finish();
    const run = this.runs.get(runId);
    if (run?.mediaCompletion) {
      const sourceSessionKey = run.mediaCompletion.sourceSessionKey;
      run.mediaCompletion = undefined;
      if (this.mediaCompletionClaimants.get(sourceSessionKey) === runId) {
        this.mediaCompletionClaimants.delete(sourceSessionKey);
        this.mediaCompletions.delete(sourceSessionKey);
      }
    }
  }

  private pruneMediaCompletions(now = Date.now()): void {
    for (const [key, value] of this.mediaCompletions) {
      if (value.expiresAt <= now) {
        this.mediaCompletions.delete(key);
        this.mediaCompletionClaimants.delete(key);
      }
    }
    while (this.mediaCompletions.size > 1024) this.mediaCompletions.delete(this.mediaCompletions.keys().next().value!);
  }

  start(context: DeliveryContext, options: { brief?: ArtBrief; bindSession?: boolean; backgroundAnimation?: boolean; choice?: StickerChoice; artPlan?: ArtPlan } = {}): void {
    const existing = this.runs.get(context.runId);
    if (existing && existing.context.sessionKey !== context.sessionKey) return;
    if (!existing) this.runs.set(context.runId, { context, jobs: [] });
    else if (context.origin === 'media_completion' && !existing.envelope && !existing.prepared && !existing.preparing) existing.context = { ...existing.context, ...context, origin: 'media_completion' };
    const run = this.runs.get(context.runId)!;
    if (options.artPlan && run.artPlan && run.artPlan !== options.artPlan) return;
    if (options.artPlan) run.artPlan = options.artPlan;
    if (options.brief && !run.delegation && !run.directArt && !run.sticker) run.brief = options.brief;
    if (options.choice) run.choice = options.choice;
    if (options.backgroundAnimation) run.backgroundAnimation = true;
    if (options.bindSession !== false) this.sessions.set(context.sessionKey, context.runId);
    if (this.runs.size > 1024) this.runs.delete(this.runs.keys().next().value!);
  }
  artPlanFor(runId: string, session: string) {
    const run = this.runs.get(runId);
    if (run?.context.sessionKey === session && !run.agentFailed && run.artPlan?.runId === runId
        && run.context.channel === 'whatsapp' && (run.context.origin === 'external_user' || run.context.origin === 'inbound_voice')
        && this.runIdFor(session) === runId) return run.artPlan;
  }
  ownsArtPlan(runId: string, plan: ArtPlan) {
    return this.runs.get(runId)?.artPlan === plan;
  }
  artBrief(runId: string, session: string) {
    const run = this.runs.get(runId);
    if (run?.context.sessionKey === session && !run.agentFailed && run.context.channel === 'whatsapp'
      && (run.context.origin === 'external_user' || run.context.origin === 'inbound_voice')) return run.brief;
  }
  stickerChoice(runId: string, session: string): StickerChoice | undefined {
    const run = this.runs.get(runId);
    if (run?.context.sessionKey === session && run.context.channel === 'whatsapp' && run.context.origin === 'external_user'
      && !run.agentFailed && !run.statusPhoto && !run.animation && !run.sticker && !run.delegation && !run.directArt && !run.jobs.length) return run.choice;
  }
  setOrigin(runId: string, origin: DeliveryContext['origin']): void {
    const run = this.runs.get(runId);
    if (!run || run.envelope || run.prepared || run.preparing) return;
    run.context = { ...run.context, origin };
  }
  setReplyLink(runId: string, link: string | undefined): void {
    const run = this.runs.get(runId);
    if (run && !run.prepared && !run.preparing) run.replyLink = link;
  }
  setReplyLinkBlocked(runId: string, blocked: boolean): void {
    const run = this.runs.get(runId);
    if (run && !run.prepared && !run.preparing) run.replyLinkBlocked = blocked;
  }
  /** Records that a detached image-generation task's completion image has been settled. */
  markMediaCompletionSettled(taskId: string): void {
    this.settledMediaCompletions.delete(taskId);
    this.settledMediaCompletions.add(taskId);
    while (this.settledMediaCompletions.size > 1024) this.settledMediaCompletions.delete(this.settledMediaCompletions.values().next().value!);
  }
  isMediaCompletionSettled(taskId: string): boolean { return this.settledMediaCompletions.has(taskId); }
  has(runId: string): boolean { return this.runs.has(runId); }
  markAgentFailure(runId: string): void {
    this.captions.get(runId)?.finish();
    const run = this.runs.get(runId);
    if (run && !run.sticker && !run.delegation && !run.directArt) run.agentFailed = true;
  }
  agentFailed(runId: string): boolean { return this.runs.get(runId)?.agentFailed === true; }
  runIdFor(sessionKey: string): string | undefined { return this.sessions.get(sessionKey); }
  clearSession(sessionKey: string): void {
    this.sessions.delete(sessionKey);
    for (const run of this.runs.values()) {
      if (run.context.sessionKey === sessionKey && run.backgroundAnimation && (run.animation || run.artPlan)) run.agentFailed = true;
    }
  }
  backgroundAnimation(runId: string): boolean {
    const run = this.runs.get(runId);
    return Boolean(run?.animation && run.backgroundAnimation);
  }
  animationActive(runId: string, session: string): boolean {
    const run = this.runs.get(runId);
    return run?.context.sessionKey === session && !run.agentFailed
      && (((run.delegation || run.directArt) && run.backgroundAnimation) || this.backgroundAnimation(runId) || this.runIdFor(session) === runId);
  }
  channelFor(runId: string): string | undefined { return this.runs.get(runId)?.context.channel; }
  originFor(runId: string): DeliveryContext['origin'] | undefined { return this.runs.get(runId)?.context.origin; }
  /** True when the model itself decoded to a deliberate silent reply on an ordinary user turn (not an empty or failed run). */
  explicitSilenceFor(runId: string): boolean {
    const run = this.runs.get(runId);
    return run?.decodeStatus === 'silent' && run.context.origin === 'external_user';
  }
  captionSourceFor(runId: string): 'native_completion' | 'none' | undefined { return this.runs.get(runId)?.preparedCaptionSource; }
  owns(envelope: DeliveryEnvelope): boolean { return this.runs.get(envelope.runId)?.prepared === envelope; }
  // Bind trusted WhatsApp media at native run admission. Inline images need not
  // have a textual [media attached] marker in the model's prompt.
  bindAnimationImages(runId: string, sessionKey: string, paths: readonly string[]): void {
    const run = this.runs.get(runId);
    if (!run || run.context.channel !== 'whatsapp' || run.context.sessionKey !== sessionKey || run.animationImages) return;
    run.animationImages = paths.slice(0, 5);
  }
  animationImagesFor(runId: string, sessionKey: string): readonly string[] | undefined {
    const run = this.runs.get(runId);
    if (run?.context.sessionKey !== sessionKey || this.runIdFor(sessionKey) !== runId) return;
    return run.animationImages;
  }
  private recentFailures = new Map<string, { reason: AnimationFailure; expiresAt: number }>();
  lastAnimationFailure(sessionKey: string): string | undefined {
    const failure = this.recentFailures.get(sessionKey);
    if (failure && failure.expiresAt > Date.now()) return animationFailures[failure.reason];
  }
  claimStatusPhoto(runId: string, session: string, part: AttachmentPart) {
    const run = this.claimMediaJob(runId, session);
    if (run && !run.jobs.length) run.statusPhoto = part;
  }
  delegate(runId: string, session: string, order: Delegation) {
    const run = this.claimMediaJob(runId, session);
    const brief = this.artBrief(runId, session);
    if (!run?.backgroundAnimation || !this.artPlanFor(runId, session) || !brief || brief.sender === 'mayuri' || run.jobs.length) return false;
    run.delegation = order;
    return true;
  }
  delegationFor(runId: string, session?: string) {
    const run = this.runs.get(runId);
    if (run && !run.agentFailed && (!session || run.context.sessionKey === session)) return run.delegation;
  }
  claimDirectArt(runId: string, session: string, order: Delegation): boolean {
    const run = this.claimMediaJob(runId, session);
    const brief = this.artBrief(runId, session);
    if (!run?.backgroundAnimation || !this.artPlanFor(runId, session) || !brief || brief.sender !== 'mayuri' || run.jobs.length) return false;
    run.directArt = order;
    return true;
  }
  directArtFor(runId: string, session?: string): Delegation | undefined {
    const run = this.runs.get(runId);
    if (run && !run.agentFailed && (!session || run.context.sessionKey === session)) return run.directArt;
  }
  claimSticker(runId: string, session: string, input: StickerRequest): boolean {
    const run = this.claimMediaJob(runId, session);
    if (!run?.backgroundAnimation || !this.artPlanFor(runId, session) || run.jobs.length) return false;
    run.sticker = { ...input };
    return true;
  }
  stickerFor(runId: string, session?: string): StickerRequest | undefined {
    const run = this.runs.get(runId);
    if (!run || run.agentFailed || (session && run.context.sessionKey !== session)) return;
    return run.sticker;
  }
  private claimMediaJob(runId: string, sessionKey?: string) {
    const run = this.runs.get(runId);
    if (!run || run.statusPhoto || run.sticker || run.delegation || run.directArt || run.animation || run.prepared || run.preparing || run.agentFailed) return;
    const context = run.context;
    if (context.channel !== 'whatsapp' || (context.origin !== 'external_user' && context.origin !== 'inbound_voice')
      || (sessionKey && sessionKey !== context.sessionKey) || this.runIdFor(context.sessionKey) !== runId) return;
    return run;
  }
  claimAnimation(runId: string, sessionKey?: string): string | undefined {
    const run = this.claimMediaJob(runId, sessionKey);
    if (!run) return;
    const context = run.context;
    this.recentFailures.delete(context.sessionKey);
    run.animation = 'queued';
    return context.sessionKey;
  }
  animationFailed(runId: string): boolean { return this.runs.get(runId)?.animation === 'failed'; }
  failAnimation(runId: string, message?: string, reason?: AnimationFailure): void {
    const run = this.runs.get(runId);
    if (run?.animation === 'queued') {
      run.animation = 'failed';
      if (reason && this.runIdFor(run.context.sessionKey) === runId && !run.agentFailed) {
        this.recentFailures.set(run.context.sessionKey, { reason, expiresAt: Date.now() + 15 * 60_000 });
        if (this.recentFailures.size > 512) this.recentFailures.delete(this.recentFailures.keys().next().value!);
      }
      if (message) run.animationFailure = message;
    }
  }
  addAssets(runId: string, job: Promise<readonly AttachmentPart[]>): void {
    const run = this.runs.get(runId); if (!run) throw new Error('delivery_run_missing');
    // Install rejection handling immediately; settlement fails explicitly.
    run.jobs.push(job); void job.catch(() => undefined);
  }
  decode(runId: string, raw: unknown): DeliveryEnvelope {
    const run = this.runs.get(runId); if (!run) throw new Error('delivery_run_missing');
    const cachedTruncation = run.context.origin === 'external_user' && isDegenerateRun(runId)
      && (isFragmentText(run.raw) || isIncompleteJsonText(run.raw));
    const revisedMalformed = run.decodeStatus === 'malformed' && typeof raw === 'string' && raw !== run.raw;
    if (run.envelope && !cachedTruncation && !revisedMalformed) return run.envelope;
    // A run flagged as truncated after its one retry never posts the fragment
    // or a partial JSON object, and gets a distinct bounded outcome.
    const candidate = raw ?? run.raw;
    const persistedTruncation = run.context.origin === 'external_user' && isDegenerateRun(runId)
      && (isFragmentText(candidate) || isIncompleteJsonText(candidate));
    let decoded = persistedTruncation ? truncatedReply(run.context) : decodeAgentReply(run.context, candidate);
    // A caption may be echoed immediately before the wire object. Only accept
    // the validated text part when the entire prefix is an exact duplicate.
    if (run.animation && decoded.status === 'malformed' && typeof candidate === 'string' && !persistedTruncation) {
      const split = candidate.indexOf('{');
      if (split > 0 && split <= 1200) {
        const retry = decodeAgentReply(run.context, candidate.slice(split));
        const [part] = retry.envelope.parts;
        if (retry.status === 'structured' && retry.envelope.parts.length === 1 &&
            part?.kind === 'text' && part.text === candidate.slice(0, split).trim()) decoded = retry;
      }
    }
    run.raw = candidate;
    run.decodeStatus = decoded.status;
    const reacted = stripReactFromEnvelope(decoded.envelope);
    run.choice?.select(decoded.status === 'structured' ? reacted.sticker : undefined);
    if (reacted.sticker && reacted.envelope.silent && decoded.status === 'structured') run.decodeStatus = 'silent';
    if (reacted.emoji) runReactions.set(runId, reacted.emoji);
    return run.envelope = reacted.envelope;
  }
  async prepareToolOnly(runId: string): Promise<DeliveryEnvelope> {
    const run = this.runs.get(runId); if (!run || run.context.origin !== 'media_completion') throw new Error('delivery_completion_run_missing');
    if (run.prepared) return run.prepared;
    if (run.preparing) return run.preparing;
    run.preparing = (async () => {
      const parts = (await Promise.all(run.jobs)).flat();
      const completionParts = parts.length || !run.mediaCompletion ? parts : await run.mediaCompletion.parts;
      const unique = [...new Map(parts.map((part) => [part.assetId, part])).values()];
      const fallbackUnique = [...new Map(completionParts.map((part) => [part.assetId, part])).values()];
      if (!fallbackUnique.length) throw new Error('delivery_completion_assets_missing');
      return run.prepared = createDeliveryEnvelope({ ...run.context, deliveryId: run.context.deliveryId ?? `${runId}:delivery`, source: 'tool_result', silent: false, parts: fallbackUnique });
    })();
    try { return await run.preparing; } finally { delete run.preparing; }
  }
  async prepare(runId: string, raw?: unknown): Promise<DeliveryEnvelope> {
    const run = this.runs.get(runId); if (!run) throw new Error('delivery_run_missing');
    if (run.prepared) return run.prepared;
    if (run.preparing) return run.preparing;
    run.preparing = (async () => {
      let envelope = this.decode(runId, raw);
      const assets = (await Promise.all(run.jobs)).flat();
      if (run.animation && !this.animationActive(runId, run.context.sessionKey)) {
        run.prepared = createSilentDelivery(run.context);
        return run.prepared;
      }
      if (run.animation === 'failed' && !envelope.silent) {
        envelope = createDeliveryEnvelope({ ...envelope, source: 'tool_result', parts: [{ kind: 'text', text: run.animationFailure || '这次动画没做成，稍后再试一下吧。' }] });
      }
      const unique = [...new Map(assets.map((part) => [part.assetId, part])).values()];
      const video = unique.find(part => part.mimeType === 'video/mp4');
      if (run.statusPhoto && (run.agentFailed || this.runIdFor(run.context.sessionKey) !== runId)) {
        return run.prepared = createSilentDelivery(run.context);
      }
      if (run.statusPhoto || (video && !envelope.silent)) {
        const caption = run.decodeStatus === 'structured'
          ? normalizeImageCaption(envelope.parts.flatMap(part => part.kind === 'text' ? [part.text] : []).join(' '))
          : undefined;
        const media = run.statusPhoto ?? video;
        const parts = (run.statusPhoto ? [run.statusPhoto] : unique).map(part => part === media && caption ? { ...part, caption } : part);
        return run.prepared = createDeliveryEnvelope({ ...envelope, source: 'tool_result', silent: false, parts });
      }
      if (run.context.origin === 'media_completion' && run.mediaCompletion) {
        const plainCaption = typeof run.raw === 'string' && !/^(?:\s*[\[{`])/u.test(run.raw) && !/\b(?:version|parts|deliveryId|assetId|MEDIA)\s*:/iu.test(run.raw)
          ? normalizeImageCaption(run.raw)
          : undefined;
        const captionPart = run.decodeStatus === 'structured' && envelope.parts.length === 1 && envelope.parts[0]?.kind === 'text'
          ? normalizeImageCaption(envelope.parts[0].text)
          : plainCaption;
        const completionParts = unique.length ? unique : (await run.mediaCompletion.parts);
        if (!completionParts.length) throw new Error('delivery_completion_assets_missing');
        const modelSuffix = run.mediaCompletion.modelId ? `（模型：${run.mediaCompletion.modelId}）` : '';
        const finalCaption = captionPart ? `${captionPart}${modelSuffix}` : undefined;
        const parts = completionParts.map((part) => finalCaption ? { ...part, caption: finalCaption } : part);
        run.preparedCaptionSource = captionPart ? 'native_completion' : 'none';
        run.prepared = createDeliveryEnvelope({ ...run.context, deliveryId: run.context.channel === 'whatsapp' ? `image-completion:${run.mediaCompletion.taskId}` : run.context.deliveryId ?? `${runId}:delivery`, source: 'tool_result', silent: false, parts });
        return run.prepared;
      }
      // Internal silence and malformed output never turn into raw protocol delivery.
      const withAssets = !unique.length || (envelope.silent && !envelope.fallbackReason) ? envelope
        : createDeliveryEnvelope({ ...envelope, silent: false, parts: [...envelope.parts, ...unique], source: 'tool_result' });
      const prepared = applyReplyLink(withAssets, run.replyLinkBlocked ? undefined : run.replyLink);
      run.prepared = prepared;
      return prepared;
    })();
    try { return await run.preparing; } finally { delete run.preparing; }
  }
}
export const deliveryRuns = new DeliveryRuns();
