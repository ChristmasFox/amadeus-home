import type { OpenClawPluginApi } from 'openclaw/plugin-sdk/core';

const CONFIGURED_AMADEUS_IMAGE_MODEL = 'openai/amadeus-image';

// OpenClaw's flexible image bounds are expressed in 16-pixel blocks.
const minBlocks = 655360 / 256;
const maxBlocks = 8294400 / 256;
const maxEdge = 3840 / 16;

function flexibleSize(ratio: number, requestedEdge: number): string {
  const aspect = Math.min(3, Math.max(ratio, 1 / ratio, 1));
  const min = Math.ceil(Math.sqrt(minBlocks * aspect));
  const max = Math.min(maxEdge, Math.floor(Math.sqrt(maxBlocks * aspect)));
  let long = Math.min(max, Math.max(min, Math.round(requestedEdge / 16)));
  let short = Math.round(long / aspect);
  // Use an exact ratio when it costs at most 5% of the requested edge.
  for (let candidate = long; candidate >= Math.max(min, long * .95); candidate--) {
    const other = Math.round(candidate / aspect);
    if (Math.abs(candidate - other * aspect) < 1e-8) {
      long = candidate;
      short = other;
      break;
    }
  }
  short = Math.min(Math.floor(maxBlocks / long), Math.max(short, Math.ceil(minBlocks / long), Math.ceil(long / 3)));
  return ratio >= 1 ? `${long * 16}x${short * 16}` : `${short * 16}x${long * 16}`;
}

export function artworkSize(params: Record<string, unknown>): string {
  const normalized = normalizeAmadeusImageGeometry(params);
  if (normalized) return String(normalized.size);
  if (params.aspectRatio || params.resolution ||
      (params.size && params.size !== 'auto' && !/^[1-9]\d{0,5}x[1-9]\d{0,5}$/u.test(String(params.size)))) {
    throw Error('invalid_artwork_geometry');
  }
  return String(params.size || 'auto');
}

export function normalizeAmadeusImageGeometry(params: Record<string, unknown>): Record<string, unknown> | undefined {
  const aspect = typeof params.aspectRatio === 'string' ? params.aspectRatio.trim() : '';
  const resolution = typeof params.resolution === 'string' ? params.resolution.trim().toUpperCase() : '';
  const size = typeof params.size === 'string' ? params.size.trim() : '';
  if (!aspect && !resolution && (!size || size === 'auto')) return;
  if (resolution && !['1K', '2K', '4K'].includes(resolution)) return;
  const dimensions = /^(\d{1,6})x(\d{1,6})$/iu.exec(size);
  if (size && size !== 'auto' && !dimensions) return;
  const parts = aspect ? /^(\d+(?:\.\d+)?):(\d+(?:\.\d+)?)$/u.exec(aspect) : dimensions;
  if (aspect && !parts) return;
  const ratio = parts ? Number(parts[1]) / Number(parts[2]) : 1;
  if (!Number.isFinite(ratio) || ratio <= 0) return;
  const edge = resolution === '4K' ? 3840 : resolution === '2K' ? 2048
    : !resolution && dimensions ? Math.max(Number(dimensions[1]), Number(dimensions[2]))
    : ratio === 1 ? 1024 : 1536;
  const normalized = flexibleSize(ratio, edge);
  if (!resolution && !aspect && size === normalized) return;
  return { size: normalized, aspectRatio: '', resolution: '' };
}

/**
 * A language model must not pick a concrete image provider/model. Clearing the
 * override makes native image_generate resolve the operator-owned configured
 * capability (currently openai/amadeus-image and its 9Router fallback chain).
 */
export function clearImageGenerationModelOverride(params: Record<string, unknown>): Record<string, unknown> | undefined {
  const action = typeof params.action === 'string' ? params.action.trim().toLowerCase() : '';
  if (action === 'list' || action === 'status' || !Object.hasOwn(params, 'model')) return undefined;
  // OpenClaw 2026.9.4 merges hook params over original params; omission alone
  // therefore does not delete the model key. The native tool treats blank as
  // no override and resolves its configured media-model capability.
  return { ...params, model: '' };
}

function configuredImageModel(api: OpenClawPluginApi): string | undefined {
  const config = api.config as unknown as { agents?: { defaults?: { mediaModels?: { image?: unknown } } } };
  const image = config.agents?.defaults?.mediaModels?.image;
  if (typeof image === 'string') return image.trim() || undefined;
  if (image && typeof image === 'object' && !Array.isArray(image)) {
    const primary = (image as Record<string, unknown>).primary;
    return typeof primary === 'string' ? primary.trim() || undefined : undefined;
  }
  return undefined;
}

function safeImageRouteLabel(value: string | undefined): string | null {
  if (!value || value.length > 160 || !/^[a-z0-9_.-]+\/[a-z0-9_.:-]+$/iu.test(value)) return null;
  return value;
}

export function imageGenerationPolicy(api: OpenClawPluginApi, event: {
  params: Record<string, unknown>; runId?: string | undefined; toolCallId?: string | undefined;
}) {
  const params = event.params;
  const action = typeof params.action === 'string' ? params.action.trim().toLowerCase() : '';
  if (action === 'list' || action === 'status') return;

  const authoredModel = typeof params.model === 'string' ? params.model.trim() : '';
  const overridePresent = authoredModel.length > 0;
  api.logger.info(JSON.stringify({
    event: 'image_route_tool_override_observed',
    runId: event.runId,
    toolCallId: event.toolCallId,
    overridePresent,
    overrideIgnored: overridePresent,
    configuredLogicalModel: safeImageRouteLabel(configuredImageModel(api)),
  }));

  const modelRewrite = clearImageGenerationModelOverride(params);
  const geometryRewrite = configuredImageModel(api)?.toLowerCase() === CONFIGURED_AMADEUS_IMAGE_MODEL
    ? normalizeAmadeusImageGeometry(params)
    : undefined;
  if (!modelRewrite && !geometryRewrite) return;

  if (modelRewrite) api.logger.warn('amadeus ignored model override for image_generate; using configured image capability');
  if (geometryRewrite) api.logger.warn(`amadeus normalized image geometry to ${String(geometryRewrite.size)}`);
  return { ...params, ...modelRewrite, ...geometryRewrite };
}
