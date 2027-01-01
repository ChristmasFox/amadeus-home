import { singleImageReceipt } from './task-intro.js';
import { structured, type Infer } from './intent/structured.js';
import { WORKSHOP_MODEL } from './thinking-level.js';
import { turnMeaning } from './intent/coordinator.js';
import { imageGenerationPolicy } from './image-generation-policy.js';
import { lstat, readFile, realpath } from 'node:fs/promises';
import { basename } from 'node:path';
import { Type, type Static } from 'typebox';
import type { OpenClawPluginApi, OpenClawPluginToolContext } from 'openclaw/plugin-sdk/core';
import { configFor, readRequiredFile, type AmadeusConfig } from './config.js';
import { identityContextFromOpenClaw } from './identity.js';
import { registerTool } from './shared/register-tool.js';
import { deliveryRuns } from './delivery-runs.js';
import { assetPath, readRegisteredAsset, type AssetMetadata } from './delivery-assets.js';
import { createAttachmentPart, type AttachmentPart } from './delivery-envelope.js';
import { normalizeImageCaption, type ImageCaptionEnricher } from './image-caption.js';
import type { ImageRequestLanguage } from './image-generation-context.js';
import { findWebImages, webImageCaption, type WebImageDeps } from './web-image.js';

const ImageUpscaleParameters = Type.Object({
  target: Type.Optional(Type.Object({
    imageId: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
  }, { additionalProperties: false })),
  scale: Type.Optional(Type.Union([Type.Literal(2), Type.Literal(4)])),
  mode: Type.Optional(Type.Union([Type.Literal('auto'), Type.Literal('realistic'), Type.Literal('anime')])),
  resolution: Type.Optional(Type.Union([Type.Literal('2k'), Type.Literal('4k')])),
}, { additionalProperties: false });

type ImageUpscaleParameters = Static<typeof ImageUpscaleParameters>;

const WebImageParameters = Type.Object({
  query: Type.String({ minLength: 1, maxLength: 200, description: 'What to find, as a short image-search query (the subject, in the language most likely to match the images).' }),
  count: Type.Optional(Type.Integer({ minimum: 1, maximum: 4, description: 'How many different images to send (default 1).' })),
}, { additionalProperties: false });
type WebImageParameters = Static<typeof WebImageParameters>;
type ImageAssetOrigin = {
  channel?: string;
  conversationId?: string;
  messageId?: string;
  replyToMessageId?: string;
  sessionId?: string;
  runId?: string;
};
type ImageAssetResult = {
  imageId: string;
  origin?: ImageAssetOrigin;
  parentImageId?: string;
  kind?: string;
  mimeType: string;
  width: number;
  height: number;
  byteSize: number;
  storageKey: string;
  status: string;
  transform?: Record<string, unknown>;
  fileName?: string;
  sha256: string;
};
type CurrentImageContext = ImageAssetOrigin & {
  sessionKey: string;
  referenceImagePaths?: readonly string[];
  groupImageId?: Promise<string | undefined>;
  explicitScale?: 2 | 4;
  explicitResolution?: '2k' | '4k';
  expiresAt: number;
};

type PendingInboundImages = {
  original?: AttachmentPart;
  paths: readonly string[];
  groupImageId?: Promise<string | undefined>;
  expiresAt: number;
};

const IMAGE_CONTEXT_TTL_MS = 10 * 60 * 1000;
export const IMAGE_EDIT_PRESERVATION_CONSTRAINT = '【编辑范围约束】只改用户明确要求改变的内容。其余均保持参考图原样，尤其是服装及配饰、人物身份与脸部、发型、体型比例、背景、光线、取景和画风。不得自行替换或重设计。若用户明确要求修改上述某项，只修改所指定的部分。';

export function imageReferencePrompt(prompt: string, mode: unknown): string {
  if (mode === 'none') return prompt;
  const instruction = mode !== 'edit'
    ? '参考图只作灵感，按创作要求选取需要借鉴的元素，其他部分自由设计。'
    : IMAGE_EDIT_PRESERVATION_CONSTRAINT;
  return prompt.includes(instruction) ? prompt : prompt + '\n\n' + instruction;
}
const currentImageContexts = new Map<string, CurrentImageContext>();
const pendingInboundImages = new Map<string, PendingInboundImages>();

export function upscaleProfile(intent?: {value: string; probability: number; confidence: number}) {
  if (!intent || intent.probability < 0.85 || intent.confidence < 0.8) return {};
  switch (intent.value) {
    case 'double': return {explicitScale: 2 as const};
    case 'quadruple': return {explicitScale: 4 as const};
    case '2k': case '4k': return {explicitResolution: intent.value as '2k' | '4k'};
    default: return {};
  }
}

function text(value: unknown): string | undefined {
  if (typeof value === 'string' && value.trim()) return value.trim();
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return undefined;
}

function canonicalImageId(value: unknown): string | undefined {
  const candidate = text(value);
  return candidate && /^img_[a-f0-9]{32}$/u.test(candidate) ? candidate : undefined;
}

function whatsAppImageGroup(value: unknown): string | undefined {
  if (typeof value !== 'string') return;
  return /^(?:whatsapp:)?([^:\s]+@g\.us)$/u.exec(value)?.[1]
    ?? /^agent:[^:]+:whatsapp:group:([^:\s]+@g\.us)(?::|$)/u.exec(value)?.[1];
}

function object(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function currentContextFor(sessionKey: string | undefined): CurrentImageContext | undefined {
  if (!sessionKey) return undefined;
  const current = currentImageContexts.get(sessionKey);
  if (!current) return undefined;
  if (current.expiresAt <= Date.now()) {
    currentImageContexts.delete(sessionKey);
    return undefined;
  }
  return current;
}

export function animationReferencePaths(session: string, runId: string): readonly string[] {
  const current = currentContextFor(session);
  return deliveryRuns.animationImagesFor(runId, session) ?? (current?.runId === runId ? current.referenceImagePaths ?? [] : []);
}

function pendingInboundImageKey(sessionKey: string, messageId: string): string {
  return `${sessionKey}\u0000${messageId}`;
}

export function inboundArtwork(session: string, id: string, paths?: readonly string[]) {
  const entry = pendingInboundImages.get(pendingInboundImageKey(session, id));
  if (entry && entry.expiresAt > Date.now() && paths?.length === 1 && entry.paths.length === 1 &&
      paths[0] === entry.paths[0]) return entry.original;
}

function prunePendingInboundImages(now = Date.now()): void {
  for (const [key, pending] of pendingInboundImages) {
    if (pending.expiresAt <= now) pendingInboundImages.delete(key);
  }
  while (pendingInboundImages.size > 128) {
    const oldestKey = pendingInboundImages.keys().next().value;
    if (!oldestKey) break;
    pendingInboundImages.delete(oldestKey);
  }
}

function isInboundReferencePath(value: unknown): value is string {
  return typeof value === 'string' && /\/media\/inbound\//u.test(value);
}

/**
 * The model can reproduce a staged inbound path with a dropped separator or
 * another small typo. The channel event already supplied the authoritative
 * path for this turn, so repair only inbound-staging references and leave
 * durable/generated paths untouched.
 */
export function repairInboundReferenceParams(params: Record<string, unknown>, referencePaths: string | readonly string[]): Record<string, unknown> | undefined {
  const canonicalPaths = (typeof referencePaths === 'string' ? [referencePaths] : referencePaths).filter(isInboundReferencePath);
  if (!canonicalPaths.length) return undefined;
  const primaryPath = canonicalPaths[0];
  if (!primaryPath) return undefined;
  let changed = false;
  const output = { ...params };
  if (isInboundReferencePath(params.image) && !canonicalPaths.includes(params.image)) {
    output.image = primaryPath;
    changed = true;
  }
  if (Array.isArray(params.images)) {
    const originalImages = params.images as unknown[];
    const inboundImages = originalImages.filter(isInboundReferencePath);
    const exactPaths = new Set(inboundImages.filter((value) => canonicalPaths.includes(value)));
    const positionalRepair = inboundImages.length === canonicalPaths.length && exactPaths.size === 0;
    const unusedPaths = canonicalPaths.filter((value) => !exactPaths.has(value));
    const seenInbound = new Set<string>();
    let inboundIndex = 0;
    let arrayChanged = false;
    const images = originalImages.flatMap((value) => {
      if (!isInboundReferencePath(value)) return [value];
      const currentIndex = inboundIndex++;
      const replacement = canonicalPaths.includes(value)
        ? value
        : positionalRepair
          ? canonicalPaths[currentIndex] ?? primaryPath
          : unusedPaths.shift() ?? primaryPath;
      if (replacement !== value) arrayChanged = true;
      if (seenInbound.has(replacement)) {
        arrayChanged = true;
        return [];
      }
      seenInbound.add(replacement);
      return [replacement];
    });
    if (arrayChanged) {
      output.images = images;
      changed = true;
    }
  }
  return changed ? output : undefined;
}

async function serviceHeaders(config: AmadeusConfig): Promise<Headers> {
  const token = await readRequiredFile(config.imageAssetServiceTokenFile, 'image asset service token');
  return new Headers({
    Accept: 'application/json',
    Authorization: `Bearer ${token}`,
  });
}

async function serviceJson(config: AmadeusConfig, path: string, init: RequestInit = {}, signal?: AbortSignal): Promise<unknown> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 120_000);
  const abort = (): void => controller.abort();
  signal?.addEventListener('abort', abort, { once: true });
  try {
    const headers = await serviceHeaders(config);
    new Headers(init.headers).forEach((value, key) => headers.set(key, value));
    const response = await fetch(`${config.imageAssetServiceBaseUrl}${path}`, { ...init, headers, signal: controller.signal });
    const body = await response.text();
    let payload: unknown;
    try { payload = body ? JSON.parse(body) as unknown : undefined; } catch { payload = body; }
    if (!response.ok) {
      const error = object(payload);
      throw new Error(text(error?.error) ?? `image_asset_service_http_${response.status}`);
    }
    return payload;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', abort);
  }
}

function originForContext(context: OpenClawPluginToolContext, current?: CurrentImageContext): ImageAssetOrigin {
  const identity = identityContextFromOpenClaw(context);
  return {
    ...(identity.channel ? { channel: identity.channel } : {}),
    ...(identity.conversationId ? { conversationId: identity.conversationId } : current?.conversationId ? { conversationId: current.conversationId } : context.sessionKey ? { conversationId: context.sessionKey } : {}),
    ...(context.sessionId ? { sessionId: context.sessionId } : current?.sessionId ? { sessionId: current.sessionId } : {}),
    ...(current?.messageId ? { messageId: current.messageId } : {}),
    ...(current?.replyToMessageId ? { replyToMessageId: current.replyToMessageId } : {}),
  };
}

function resultObject(value: unknown): Record<string, unknown> | undefined {
  const outer = object(value);
  return object(outer?.details) ?? outer;
}

function generatedPaths(value: unknown): string[] {
  const result = resultObject(value);
  const media = object(result?.media);
  const candidates = [result?.paths, result?.mediaUrls, media?.mediaUrls];
  for (const candidate of candidates) {
    if (!Array.isArray(candidate)) continue;
    const paths = candidate.flatMap((item) => typeof item === 'string' && item.startsWith('/') ? [item] : []);
    if (paths.length) return paths;
  }
  const attachments = Array.isArray(result?.attachments) ? result.attachments : Array.isArray(media?.attachments) ? media.attachments : [];
  return attachments.flatMap((item) => {
    const row = object(item);
    return typeof row?.path === 'string' && row.path.startsWith('/') ? [row.path] : [];
  });
}

function generatedMime(value: unknown, path: string): string {
  const result = resultObject(value);
  const media = object(result?.media);
  const attachments = Array.isArray(result?.attachments) ? result.attachments : Array.isArray(media?.attachments) ? media.attachments : [];
  const row = attachments.find((item) => object(item)?.path === path);
  const mime = text(object(row)?.mimeType);
  if (mime) return mime;
  const ext = basename(path).toLowerCase().split('.').pop();
  return ext === 'jpg' || ext === 'jpeg' ? 'image/jpeg' : ext === 'webp' ? 'image/webp' : 'image/png';
}

function parseServiceResult(value: unknown): ImageAssetResult {
  const payload = object(value);
  const asset = object(payload?.asset) ?? payload;
  if (!asset || text(asset.imageId) === undefined || text(asset.storageKey) === undefined || typeof asset.mimeType !== 'string' || typeof asset.width !== 'number' || typeof asset.height !== 'number'
    || asset.status !== 'ready' || typeof asset.byteSize !== 'number' || !Number.isSafeInteger(asset.byteSize) || asset.byteSize <= 0
    || typeof asset.sha256 !== 'string' || !/^[a-f0-9]{64}$/u.test(asset.sha256)) {
    throw new Error('image_asset_service_response_invalid');
  }
  return asset as unknown as ImageAssetResult;
}

async function importImageAsset(config: AmadeusConfig, path: string, mimeType: string, sourceKind: string, origin: ImageAssetOrigin, signal?: AbortSignal): Promise<ImageAssetResult> {
  const info = await lstat(path);
  if (!info.isFile() || info.isSymbolicLink() || info.size <= 0 || info.size > 25 * 1024 * 1024) throw new Error('image_import_path_invalid');
  return importImageBytes(config, await readFile(path), mimeType, sourceKind, origin, signal);
}

export async function importImageBytes(config: AmadeusConfig, body: Buffer, mimeType: string, sourceKind: string, origin: ImageAssetOrigin, signal?: AbortSignal): Promise<ImageAssetResult> {
  const headers = await serviceHeaders(config);
  headers.set('Content-Type', mimeType);
  headers.set('X-Amadeus-Source-Kind', sourceKind);
  headers.set('X-Amadeus-Origin', JSON.stringify(origin));
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 45_000);
  const abort = (): void => controller.abort();
  signal?.addEventListener('abort', abort, { once: true });
  try {
    const response = await fetch(`${config.imageAssetServiceBaseUrl}/v1/assets/import`, { method: 'POST', headers, body: new Uint8Array(body) as unknown as BodyInit, signal: controller.signal });
    const payload = await response.json() as unknown;
    if (!response.ok) throw new Error(text(object(payload)?.error) ?? `image_asset_import_http_${response.status}`);
    return parseServiceResult(payload);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', abort);
  }
}

function inboundMediaPaths(event: { media?: Array<{ path?: string; contentType?: string; kind?: unknown }>; originalMedia?: Array<{ path?: string; contentType?: string; kind?: unknown }> }): Array<{ path: string; mimeType: string }> {
  const facts = Array.isArray(event.media) && event.media.length ? event.media : event.originalMedia ?? [];
  return facts.flatMap((fact) => {
    const path = text(fact.path);
    if (!path || !path.startsWith('/')) return [];
    const mimeType = text(fact.contentType) ?? (fact.kind === 'image' ? 'image/png' : generatedMime(undefined, path));
    return [{ path, mimeType }];
  });
}

export function imageAssetAttachment(asset: ImageAssetResult, disposition: AttachmentPart['disposition'], caption?: string): AttachmentPart {
  if (asset.status !== 'ready') throw new Error('image_asset_not_ready');
  return createAttachmentPart({
    assetId: asset.imageId, mimeType: asset.mimeType,
    fileName: asset.fileName ?? basename(asset.storageKey), disposition,
    byteSize: asset.byteSize, sha256: asset.sha256,
    ...(caption ? { caption } : {}),
  });
}
async function registeredImage(config: AmadeusConfig, imageId: string, group?: string, signal?: AbortSignal) {
  if (!/^img_[a-f0-9]{32}$/u.test(imageId)) throw new Error('asset_id_invalid');
  const asset = parseServiceResult(await serviceJson(config, `/v1/assets/${imageId}/metadata`, {}, signal));
  if (asset.imageId !== imageId) throw new Error('asset_metadata_mismatch');
  if (group && (asset.origin?.channel !== 'whatsapp' || whatsAppImageGroup(asset.origin.conversationId) !== group)) {
    throw new Error('image_asset_group_mismatch');
  }
  return asset;
}

export async function resolveRegisteredImageAsset(config: AmadeusConfig, part: AttachmentPart, group?: string) {
  const asset = await registeredImage(config, part.assetId, group);
  return await readRegisteredAsset(config.imageAssetContainerRoot, part, asset as AssetMetadata);
}
export async function bindImageDelivery(config: AmadeusConfig, assetId: string, messageId: string, origin: ImageAssetOrigin): Promise<void> {
  await serviceJson(config, '/v1/assets/bind-delivery', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ assetIds: [assetId], messageId, origin }) });
}

export async function upscaleImage(config: AmadeusConfig, input: ImageUpscaleParameters, context: OpenClawPluginToolContext, signal?: AbortSignal): Promise<unknown> {
  const current = currentContextFor(context.sessionKey);
  const identity = identityContextFromOpenClaw(context);
  const origin = originForContext(context, current);
  const group = whatsAppImageGroup(context.sessionKey) ?? whatsAppImageGroup(origin.conversationId);
  // The service prioritizes an image ID over a quote. Never let a model override the user's selection.
  let imageId = canonicalImageId(input.target?.imageId);
  if (group && current?.replyToMessageId) imageId = undefined;
  else if (current?.groupImageId) {
    imageId = await current.groupImageId;
    if (!imageId) throw new Error('image_reference_registration_failed');
  } else if (group && imageId) {
    await registeredImage(config, imageId, group, signal);
  }
  // A user turn defaults to 2x even when the model invents 4x; explicit user 4x wins.
  // Resolution is equally constrained by the user turn. This prevents the
  // model's optional schema field from turning a plain 2x request into a 2K
  // long-edge cap (the source of the misleading 1185x2560 result).
  const scale = current?.explicitScale ?? 2;
  const resolution = current?.explicitResolution;
  const response = await serviceJson(config, '/v1/upscale', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      ...(imageId ? { imageId } : {}),
      ...(scale !== undefined ? { scale } : {}),
      ...(input.mode !== undefined ? { mode: input.mode } : {}),
      ...(resolution !== undefined ? { resolution } : {}),
      ...(group || origin.conversationId ? { conversationId: group ?? origin.conversationId } : {}),
      ...(current?.replyToMessageId ? { replyMessageId: current.replyToMessageId } : {}),
    }),
  }, signal);
  const asset = parseServiceResult(response);
  const attachment = imageAssetAttachment(asset, 'document');
  return {
    status: 'ok',
    imageId: asset.imageId,
    parentImageId: asset.parentImageId,
    scale: asset.transform?.scale ?? scale,
    mode: asset.transform?.mode ?? input.mode ?? 'auto',
    ...(asset.transform?.resolution ? { resolution: asset.transform.resolution } : {}),
    mimeType: asset.mimeType,
    width: asset.width,
    height: asset.height,
    contentText: `Upscaled image ${asset.imageId}.`,
    deliveryAttachment: attachment,
    ...(identity.channel ? { channel: identity.channel } : {}),
  };
}

/** Test seam: replaces DNS/fetch/SearXNG without touching the network. */
export const webImageDeps: { current: WebImageDeps } = { current: {} };

export async function findAndImportWebImages(config: AmadeusConfig, input: WebImageParameters, context: OpenClawPluginToolContext, rank: Infer, signal?: AbortSignal): Promise<unknown> {
  const query = input.query.trim();
  if (!query) throw new Error('web_image_query_required');
  const found = await findWebImages(config.searxngBaseUrl, query, input.count ?? 1, { rank, ...webImageDeps.current }, signal);
  if (!found.length) return { status: 'error', message: 'No verified match. Try a shorter subject query once. If still unavailable, say so and do not claim an image was sent.' };
  const origin = originForContext(context, currentContextFor(context.sessionKey));
  const images: Array<Record<string, unknown>> = [];
  const attachments: AttachmentPart[] = [];
  for (const item of found) {
    const asset = await importImageBytes(config, item.bytes, item.mimeType, 'web_search', origin, signal);
    const caption = webImageCaption(item.candidate);
    let part: AttachmentPart;
    try { part = imageAssetAttachment(asset, 'inline', caption); } catch { part = imageAssetAttachment(asset, 'inline', `来源：${item.candidate.pageUrl}`); }
    attachments.push(part);
    images.push({ imageId: asset.imageId, title: item.candidate.title, sourceUrl: item.candidate.pageUrl, width: asset.width, height: asset.height, mimeType: asset.mimeType });
  }
  return {
    status: 'ok',
    query,
    images,
    contentText: `Downloaded ${images.length} image(s); they are attached to the reply automatically with their source link as the caption. Reply briefly and do not repeat the links.`,
    deliveryAttachments: attachments,
  };
}

export type GeneratedCompletionAttachment = Readonly<{ type?: string; path?: string; mimeType?: string }>;
export type CompletionImageInput = Readonly<{ type: 'image'; data: string; mimeType: string }>;
export type GeneratedCompletionAssetOptions = Readonly<{
  taskId: string;
  agentId: string;
  sessionKey: string;
  channel: 'whatsapp' | 'telegram';
  requestContext?: string;
  requestLanguage?: ImageRequestLanguage;
  captionEnricher?: ImageCaptionEnricher;
}>;

export async function resolveRegisteredImageCaptionInput(config: AmadeusConfig, part: AttachmentPart): Promise<{ filePath: string; mimeType: string }> {
  if (!/^img_[a-f0-9]{32}$/u.test(part.assetId) || part.disposition !== 'inline' || !part.mimeType.startsWith('image/')) throw new Error('caption_asset_invalid');
  const response = await serviceJson(config, `/v1/assets/${part.assetId}/metadata`);
  const asset = parseServiceResult(response);
  if (asset.imageId !== part.assetId || asset.status !== 'ready' || asset.mimeType !== part.mimeType) throw new Error('caption_asset_metadata_invalid');
  // Reuse strict registry/root/hash validation as native delivery. Captioning
  // receives only this verified persisted asset path, never a model-authored path.
  await readRegisteredAsset(config.imageAssetContainerRoot, part, asset as AssetMetadata);
  const root = await realpath(config.imageAssetContainerRoot);
  return { filePath: assetPath(root, asset.storageKey), mimeType: asset.mimeType };
}

/** Convert only a verified registry asset into OpenClaw's read-only model image input. */
export async function resolveRegisteredImageModelInput(config: AmadeusConfig, part: AttachmentPart): Promise<CompletionImageInput> {
  const asset = await resolveRegisteredImageAsset(config, part);
  if (asset.bytes.length > 10 * 1024 * 1024) throw new Error('completion_image_context_too_large');
  return { type: 'image', data: asset.bytes.toString('base64'), mimeType: asset.mimeType };
}

/** Import only OpenClaw's persisted structured image attachments, then enrich from the registered bytes. */
export async function importGeneratedCompletionAssets(
  api: OpenClawPluginApi,
  attachments: readonly GeneratedCompletionAttachment[],
  options: GeneratedCompletionAssetOptions,
): Promise<readonly AttachmentPart[]> {
  if (!attachments.length || attachments.length > 4
    || attachments.some((item) => item.type !== 'image' || typeof item.path !== 'string' || !item.path.startsWith('/')
      || !['image/png', 'image/jpeg', 'image/webp'].includes(item.mimeType ?? ''))) throw new Error('image_completion_attachments_invalid');
  const config = configFor(api);
  return await Promise.all(attachments.map(async (item) => {
    const asset = await importImageAsset(config, item.path!, item.mimeType!, 'generated', { runId: `image_generate:${options.taskId}` });
    const base = imageAssetAttachment(asset, 'inline');
    let caption: string | undefined;
    let fallbackReason: 'timeout' | 'model_error' | 'invalid_result' | 'unsupported' | 'language_mismatch' | undefined;
    const captionStartedAt = Date.now();
    if (options.captionEnricher) {
      try {
        const image = await resolveRegisteredImageCaptionInput(config, base);
        const outcome = await options.captionEnricher({
          ...image, taskId:options.taskId, agentId: options.agentId, sessionKey: options.sessionKey, channel: options.channel,
          ...(options.requestContext ? { requestContext: options.requestContext.slice(0, 2_000) } : {}),
          ...(options.requestLanguage ? { requestLanguage: options.requestLanguage } : {}),
        });
        const safeCaption = normalizeImageCaption(outcome?.caption);
        if (safeCaption) caption = safeCaption;
        else fallbackReason = outcome?.omissionReason ?? 'invalid_result';
      } catch {
        // Enrichment/registry path lookup can never make an imported image
        // ineligible for the existing DeliveryEnvelope settlement.
        fallbackReason = 'model_error';
      }
    }
    if (options.captionEnricher && fallbackReason) api.logger.info(`amadeus image caption delivery ${JSON.stringify({ task_id: options.taskId, lifecycle_stage:'captioning', semantic_status:'omitted', semantic_fallback_reason:fallbackReason, elapsed_ms:Math.max(0, Date.now() - captionStartedAt), channel:options.channel, request_context_present:Boolean(options.requestContext) })}`);
    return imageAssetAttachment(asset, 'inline', caption);
  }));
}

/** Registers a payment QR image from the official platform so the confirming tool can attach it to the sender's reply. */
export async function importPaymentQrImage(config: AmadeusConfig, bytes: Buffer, mimeType: string, context: OpenClawPluginToolContext, signal?: AbortSignal): Promise<AttachmentPart> {
  const origin = originForContext(context, currentContextFor(context.sessionKey));
  return imageAssetAttachment(await importImageBytes(config, bytes, mimeType, 'luckin_payment_qr', origin, signal), 'inline');
}

export function registerImageAssets(api: OpenClawPluginApi, profile = (session: string, id?: string) => upscaleProfile(turnMeaning(session,id)?.upscale)): void {
  const importedInboundMedia = new Map<string, { expiresAt: number; imageId: Promise<string | undefined>; original?: AttachmentPart }>();
  api.on('message_received', async (event, hookContext) => {
    const media = inboundMediaPaths(event);
    if (!media.length) return;
    const sessionKey = text(hookContext.sessionKey ?? event.sessionKey);
    const messageId = text(hookContext.messageId ?? event.messageId);
    const images = media.filter(item => item.mimeType.toLowerCase().startsWith('image/')).slice(0, 5);
    if (!images.length) return;
    const now = Date.now();
    const pending: PendingInboundImages = { paths: images.map(item => item.path), expiresAt: now + IMAGE_CONTEXT_TTL_MS };
    if (sessionKey && messageId) {
      pendingInboundImages.set(pendingInboundImageKey(sessionKey, messageId), pending);
      prunePendingInboundImages(now);
    }
    const config = configFor(api);
    const channel = text(hookContext.channelId);
    const conversationId = whatsAppImageGroup(sessionKey) ?? text(hookContext.conversationId) ?? hookContext.sessionKey;
    const replyToMessageId = text(event.replyToId);
    const runId = text(event.runId);
    const origin: ImageAssetOrigin = {
      ...(channel ? { channel } : {}),
      ...(conversationId ? { conversationId } : {}),
      ...(messageId ? { messageId } : {}),
      ...(replyToMessageId ? { replyToMessageId } : {}),
      ...(runId ? { runId } : {}),
    };
    for (const [key, entry] of importedInboundMedia) {
      if (entry.expiresAt <= now) importedInboundMedia.delete(key);
    }
    for (const item of images) {
      const key = JSON.stringify([sessionKey, conversationId, messageId, item.path]);
      let entry = importedInboundMedia.get(key);
      if (!entry) {
        const imageId = importImageAsset(config, item.path, item.mimeType, 'inbound', origin)
          .then(asset => {
            if (entry && asset.status === 'ready' && asset.sha256) entry.original = imageAssetAttachment(asset, 'inline');
            return canonicalImageId(asset.imageId);
          })
          .catch(error => {
            api.logger.warn(`amadeus inbound image asset registration failed: ${error instanceof Error ? error.message : String(error)}`);
            return undefined;
          });
        entry = { expiresAt: pending.expiresAt, imageId };
        importedInboundMedia.set(key, entry);
      }
      if (images.length === 1 && channel === 'whatsapp' && conversationId?.endsWith('@g.us') && !replyToMessageId) {
        pending.groupImageId = entry.imageId;
      }
      await entry.imageId;
      if (images.length === 1 && entry.original) pending.original = entry.original;
    }
  });
  api.on('before_dispatch', (event, hookContext) => {
    const sessionKey = text(hookContext.sessionKey ?? event.sessionKey);
    if (!sessionKey) return;
    const channel = text(hookContext.channelId ?? event.channel);
    const conversationId = text(hookContext.conversationId);
    const messageId = text(hookContext.messageId ?? event.messageId);
    const replyToMessageId = text(hookContext.replyToId ?? event.replyToId);
    const { explicitScale, explicitResolution } = profile(sessionKey, messageId);
    const pendingKey = messageId ? pendingInboundImageKey(sessionKey, messageId) : undefined;
    const pending = pendingKey ? pendingInboundImages.get(pendingKey) : undefined;
    const referenceImagePaths = pending && pending.expiresAt > Date.now() ? pending.paths : undefined;
    // A duplicate dispatch, even after a different message, must recover the same selection until expiry.
    currentImageContexts.set(sessionKey, {
      sessionKey,
      ...(channel ? { channel } : {}),
      ...(conversationId ? { conversationId } : {}),
      ...(messageId ? { messageId } : {}),
      ...(replyToMessageId ? { replyToMessageId } : {}),
      ...(referenceImagePaths?.length ? { referenceImagePaths } : {}),
      ...(referenceImagePaths && pending?.groupImageId && !replyToMessageId ? { groupImageId: pending.groupImageId } : {}),
      ...(explicitScale !== undefined ? { explicitScale } : {}),
      ...(explicitResolution !== undefined ? { explicitResolution } : {}),
      expiresAt: Date.now() + IMAGE_CONTEXT_TTL_MS,
    });
  });
  api.on('before_prompt_build', (event, context) => {
    const current = currentContextFor(context.sessionKey);
    if (!context.runId || !current?.referenceImagePaths?.length || current.runId || !event.prompt) return;
    // OpenClaw shortens managed inbound paths in media notes. Only bind
    // trusted files already associated with this session and message.
    const notes = [...event.prompt.matchAll(/\[media attached(?: \d+\/\d+)?: ([^\]\n]+)/gu)].map(match => match[1]!);
    const matches = (path: string) => notes.some(note => [path, 'media://inbound/' + basename(path)]
      .some(ref => note === ref || note.startsWith(ref + ' ')));
    if (current.referenceImagePaths.every(matches)) current.runId = context.runId;
  });
  api.on('before_tool_call', (event, hookContext) => {
    if (event.toolName !== 'image_generate') return;
    const current = currentContextFor(hookContext.sessionKey);
    let params = imageGenerationPolicy(api, event) ?? event.params;
    let changed = params !== event.params;
    let rebound = false;
    const generationAction = params.action === undefined || params.action === 'generate';
    if (generationAction && [params.count, params.requestedCount].some(n => typeof n === 'number' && Number.isSafeInteger(n) && n > 1)) {
      params = { ...params, count: 1, requestedCount: 1, extraPrompts: [], receiptText: singleImageReceipt(params) };
      changed = true;
    }
    if (generationAction && params.quality === undefined && !text(params.model)) {
      params = { ...params, quality: 'auto' };
      changed = true;
    }
    const run = event.runId ?? hookContext.runId;
    const session = hookContext.sessionKey;
    const selected = run && session ? deliveryRuns.artBrief(run, session)?.selection : undefined;
    if (generationAction && selected?.path && (selected.mode === 'edit' || selected.mode === 'inspire')) {
      params = { ...params, referenceMode: selected.mode, image: selected.path, images: [] };
      changed = true;
    }
    if (generationAction && params.referenceMode === 'none') {
      return { params: { ...params, image: '', images: [] } };
    }
    if (!selected?.path && current?.referenceImagePaths?.length) {
      const repaired = repairInboundReferenceParams(params, current.referenceImagePaths);
      if (repaired) {
        params = repaired;
        changed = true;
        rebound = true;
      }
    }
    const hasReference = Boolean(text(params.image)) || (Array.isArray(params.images) && params.images.length > 0);
    if (rebound && current?.referenceImagePaths) {
      api.logger.info(JSON.stringify({
        event: 'image_reference_path_rebound',
        runId: event.runId,
        toolCallId: event.toolCallId,
        source: 'current_inbound_media',
        referenceCount: current.referenceImagePaths.length,
      }));
    }
    const prompt = typeof params.prompt === 'string' ? params.prompt.trim() : '';
    if (hasReference && prompt) {
      const extraPrompts = params.extraPrompts;
      return { params: { ...params, prompt: imageReferencePrompt(prompt, params.referenceMode),
        ...(Array.isArray(extraPrompts) ? { extraPrompts: extraPrompts.map(value =>
          typeof value === 'string' && value.trim() ? imageReferencePrompt(value, params.referenceMode) : value) } : {}),
      } };
    }
    if (changed) return { params };
  }, { matcher: ['image_generate'] });
  api.on('after_tool_call', (event, hookContext) => {
    if (event.error || (event.toolName !== 'image_generate' && event.toolName !== 'amadeus_image_upscale' && event.toolName !== 'amadeus_web_image' && event.toolName !== 'luckin_confirm_order')) return;
    const runId = event.runId ?? hookContext.runId ?? (hookContext.sessionKey ? deliveryRuns.runIdFor(hookContext.sessionKey) : undefined);
    if (!runId) throw new Error('image_delivery_run_missing');
    if (event.toolName === 'image_generate') {
      const result = resultObject(event.result);
      if (result?.async === true && result?.status === 'started') return;
    }
    const config = configFor(api);
    const current = currentContextFor(hookContext.sessionKey);
    const origin: ImageAssetOrigin = { ...current, runId };
    // Enqueue the promise synchronously: the pinned after-tool hook is observed,
    // not awaited by core. Final settlement must await registration itself.
    const job = (async (): Promise<readonly AttachmentPart[]> => {
      if (event.toolName === 'amadeus_web_image' || event.toolName === 'luckin_confirm_order') {
        const parts = resultObject(event.result)?.deliveryAttachments;
        return Array.isArray(parts) ? parts.slice(0, 4).filter((part) => part && typeof part === 'object').map((part) => createAttachmentPart(part as Omit<AttachmentPart, 'kind'>)) : [];
      }
      if (event.toolName === 'amadeus_image_upscale') {
        const result = resultObject(event.result);
        const part = result?.deliveryAttachment;
        if (!part || typeof part !== 'object') return [];
        return [createAttachmentPart(part as Omit<AttachmentPart, 'kind'>)];
      }
      const paths = generatedPaths(event.result);
      const assets = await Promise.all(paths.slice(0, 4).map((path) => importImageAsset(config, path, generatedMime(event.result, path), 'generated', origin, hookContext.abortSignal)));
      return assets.map((asset) => imageAssetAttachment(asset, 'inline'));
    })();
    deliveryRuns.addAssets(runId, job);
    return job.then(() => undefined);
  }, { matcher: ['image_generate', 'amadeus_image_upscale', 'amadeus_web_image', 'luckin_confirm_order'], timeoutMs: 60_000 });

  registerTool(api, 'amadeus_web_image', 'Find real photos on the internet (SearXNG image search), download them safely, and attach them to the reply with their source page link as the caption. Use this, not image_generate, whenever the person asks to find, search for, look up or be sent an existing picture or photo of something ("找一张…的图发我", "搜张…的照片", "find me a picture of…"). image_generate is only for newly drawn or made-up images.', WebImageParameters, async (params, context, _notifier, signal) => findAndImportWebImages(configFor(api), params, context, structured(api.config, WORKSHOP_MODEL), signal));
  registerTool(api, 'amadeus_image_upscale', 'Upscale one existing image on the configured host service. Default to scale:2; an explicit user 4x/4倍 request uses scale:4. 4K/2K are resolution profiles, not multipliers. The current inbound turn also constrains an unambiguous explicit multiplier. Reply context wins over the current conversation’s recent image.', ImageUpscaleParameters, async (params, context, _notifier, signal) => upscaleImage(configFor(api), params, context, signal));
}

export { ImageUpscaleParameters };
