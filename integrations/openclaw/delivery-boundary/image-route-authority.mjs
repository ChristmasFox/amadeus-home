import { createHash } from 'node:crypto';
import { readFile, writeFile, rename, chmod, stat } from 'node:fs/promises';
import { join } from 'node:path';

export const IMAGE_ROUTE_AUTHORITY_PIN = Object.freeze({
  version: '2026.9.4',
  toolModule: 'openclaw-tools-Bo9W_tg_.mjs',
  toolSha256: 'f8d27b259dbb9bc4ffd491c3e756004d35433974653e488682fc8369080e4124',
  hookModule: 'agent-tools.before-tool-call-WtmCO7BO.mjs',
  hookSha256: '809c4545e65460961c9cb3e43fcfa506a4829c1a0f6c83889b689ff266903274',
  runtimeModule: 'runtime-DlMtF4kc.mjs',
  runtimeSha256: '026404feba781c4a3d0a2fec90ba7627999c5b5aceca844c0bea298836011ffc',
  openaiProviderModule: 'image-generation-provider-Dq32DoC6.mjs',
  openaiProviderSha256: 'cd6adbb0c868fbf896d09779b6101157b64418b4613e649bb4ef8510afa9fb15',
});

export const IMAGE_ROUTE_AUTHORITY_MARKER = 'AMADEUS_IMAGE_ROUTE_AUTHORITY_20261001';

export function failureText(value) {
  if (value instanceof Error) return `${value.name} ${value.message}`;
  if (typeof value === 'string' || typeof value === 'number') return String(value);
  if (value && typeof value === 'object') {
    const entries = [value.name, value.message, value.code, value.status,
      value.error?.name, value.error?.message, value.error?.code, value.error?.status,
      value.body, value.response?.status, value.response?.data?.error?.message];
    return entries.filter((entry) => typeof entry === 'string' || typeof entry === 'number').join(' ');
  }
  return String(value ?? '');
}

/** Classifies provider failures without exposing raw upstream payloads to users. */
export function classifyImageGenerationFailure(value) {
  const text = failureText(value).toLowerCase();
  if (/(?:safety|moderation|content\s+policy|policy\s+(?:violation|refusal)|prompt\s+(?:blocked|rejected)|unsafe|disallowed|prohibited|responsible\s+ai|violat\w*\s+(?:guideline|policy)|copyright\s+restriction)/u.test(text)) return 'safety_refusal';
  // The legacy Codex adapter emits "Plus/Pro required" whenever its SSE parser
  // sees no final image; that string alone is NOT an upstream entitlement verdict.
  const status = value && typeof value === 'object'
    ? Number(value.status ?? value.error?.status ?? value.response?.status)
    : NaN;
  if ([401, 402, 403].includes(status) ||
      /(?:account\w*\s+(?:locked|unavailable)|all\s+\d+\s+accounts\s+locked|no\s+credentials|model\s+lock|invalid\s+(?:api\s+)?key|unauthorized)/u.test(text)) return 'account_unavailable';
  if (/(?:invalid\s+(?:prompt|request|model|parameter)|unsupported|missing\s+(?:required\s+)?field|malformed|bad\s+request|validation)/u.test(text)) return 'invalid_request';
  if (/(?:\b(?:408|409|425|429|500|502|503|504)\b|image_result_missing|sse_incomplete|transport_interrupted|upstream_failed|server_overloaded|timeout|timed\s+out|temporar(?:y|ily)|upstream|connection\s+(?:reset|closed)|network\s+error)/u.test(text)) return 'provider_unavailable';
  return 'unknown';
}

export function shouldRetryImageGeneration(value) {
  return classifyImageGenerationFailure(value) === 'provider_unavailable';
}

/** Shared with the exact native-tool overlay and unit tests. */
export function resolveAmadeusImageRouteAuthority(input) {
  const configured = input?.configuredImageModel;
  const candidate = typeof configured === 'string'
    ? configured.trim()
    : configured && typeof configured === 'object' && !Array.isArray(configured) && typeof configured.primary === 'string'
      ? configured.primary.trim()
      : '';
  const configuredLogicalModel = /^[a-z0-9_.-]+\/[a-z0-9_.:-]+$/iu.test(candidate) && candidate.length <= 160
    ? candidate
    : '';
  const authored = input?.modelAuthoredOverride;
  const overridePresent = typeof authored === 'string' && authored.trim().length > 0;
  return {
    configuredLogicalModel,
    // Model-authored image models are never carried into task preparation.
    modelOverride: undefined,
    overridePresent,
    overrideIgnored: overridePresent,
  };
}

/** Validates the final logical provider/model pair before an OpenAI-compatible request. */
export function assertAmadeusImageTransportRouteModel(input) {
  const configured = typeof input?.configuredLogicalModel === 'string' ? input.configuredLogicalModel.trim() : '';
  const provider = typeof input?.provider === 'string' ? input.provider.trim() : '';
  const model = typeof input?.model === 'string' ? input.model.trim() : '';
  const actual = provider && model ? `${provider}/${model}` : '';
  if (!configured || actual !== configured) throw new Error('image_route_invariant_violation');
  return actual;
}

/** 9Router accepts one image or an ordered array of references. */
export function buildAmadeusReferenceImagePayload(req) {
  if (req.imageRouteContext?.configuredLogicalModel !== 'openai/amadeus-image' ||
      req.provider !== 'openai' || req.model !== 'amadeus-image') return undefined;
  const images = req.inputImages ?? [];
  if (images.length === 0) return undefined;
  if (images.length > 5) throw new Error('amadeus_image_reference_count_unsupported');
  const references = images.map((image) => {
    if (!(image.buffer instanceof Uint8Array)) throw new Error('amadeus_image_reference_invalid');
    const bytes = Buffer.from(image.buffer);
    if (!bytes.length || bytes.length > 10 * 1024 * 1024) throw new Error('amadeus_image_reference_size_unsupported');
    const mime = image.mimeType?.trim().toLowerCase();
    const detected = bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10])) ? 'image/png'
      : bytes.length >= 3 && bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255 ? 'image/jpeg'
      : bytes.length >= 12 && bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP' ? 'image/webp' : undefined;
    if (!detected || mime !== detected) throw new Error('amadeus_image_reference_mime_unsupported');
    return 'data:' + mime + ';base64,' + bytes.toString('base64');
  });
  return references.length === 1 ? { image: references[0] } : { images: references };
}

function replaceOnce(source, find, replacement, label) {
  const count = source.split(find).length - 1;
  if (count !== 1) throw new Error(`pinned image route ${label} anchor count=${count}; refusing to patch`);
  return source.replace(find, replacement);
}

function assertDigest(source, expected, label) {
  const actual = createHash('sha256').update(source).digest('hex');
  if (actual !== expected) throw new Error(`pinned image route ${label} digest mismatch`);
}

function routeAuthoritySource() {
  return `\n// ${IMAGE_ROUTE_AUTHORITY_MARKER}\n${resolveAmadeusImageRouteAuthority.toString()}\n${failureText.toString()}\n${classifyImageGenerationFailure.toString()}\n${shouldRetryImageGeneration.toString()}\nasync function executeImageGenerationJobWithRetry(params, run) {\n\tlet attempt = 0;\n\twhile (true) {\n\t\tattempt += 1;\n\t\ttry { return await run(); }\n\t\tcatch (error) {\n\t\t\tif (params.imageRouteDiagnostic?.configuredLogicalModel === "openai/amadeus-image" || attempt >= 2 || !shouldRetryImageGeneration(error)) throw error;\n\t\t\ttry { params.taskHandle && imageGenerationTaskLifecycle.recordTaskProgress({ handle: params.taskHandle, progressSummary: "Retrying image generation" }); } catch {}\n\t\t\tawait new Promise((resolve) => setTimeout(resolve, 1200));\n\t\t}\n\t}\n}\n`;
}

export function patchImageGenerationToolSource(original) {
  if (original.includes(IMAGE_ROUTE_AUTHORITY_MARKER)) {
    if (!original.includes('image_route_native_input_resolved') || !original.includes('executeImageGenerationJobWithRetry') || !original.includes('safety_refusal') ||
        !original.includes('modelOverride: undefined') ||
        !original.includes('image_route_operator_model_selected') ||
        !original.includes('image_route_task_enqueued') ||
        !original.includes('image_route_worker_model_resolved') || !original.includes('amadeus_image_reference_count_unsupported') || !original.includes('amadeus-image accepts up to five') || !original.includes('up to 10 MiB') || !original.includes('Ignored for image generation') || !original.includes('Action=list shows provider/model availability')) {
      throw new Error('incomplete image route authority patch');
    }
    return original;
  }

  let output = replaceOnce(original, 'function createImageGenerateTool(options) {',
    `${routeAuthoritySource()}\nfunction createImageGenerateTool(options) {`, 'native image tool function');

  output = replaceOnce(output,
    'const SUPPORTED_OUTPUT_FORMATS$1 = [\n\t"png",',
    'const SUPPORTED_OUTPUT_FORMATS$1 = [\n\t"gif",\n\t"png",',
    'animated GIF tool format');
  output = replaceOnce(output,
    'Output format: png, jpeg, webp.',
    'Output format: png, jpeg, webp, gif. For an animated GIF or looping animation set outputFormat to gif with count 1 and no reference images. Describe the motion and loop in the prompt.',
    'animated GIF tool guidance');
  const formatAnchor = 'const outputFormat = parseImageOption(readToolStringParam(params, "outputFormat"), SUPPORTED_OUTPUT_FORMATS$1, "outputFormat");';
  output = replaceOnce(output,
    formatAnchor,
    formatAnchor + '\n\t\t\t\tif (outputFormat === "gif" && routeAuthority.configuredLogicalModel !== "openai/amadeus-image") throw new ToolInputError("animated_gif_route_unsupported");',
    'animated GIF route admission');
  const countAnchor = 'const count = resolveRequestedCount(params);\n\t\t\t\tconst requestKey = buildMediaGenerationRequestKey({\n\t\t\t\t\ttool: "image_generate",';
  output = replaceOnce(output,
    countAnchor,
    countAnchor.replace('\n', '\n\t\t\t\tif (outputFormat === "gif" && (count !== 1 || imageInputs.length > 0 || background === "transparent")) throw new ToolInputError("animated_gif_requires_one_text_only_image");\n'),
    'animated GIF count and input admission');

  output = replaceOnce(output, 'async function executeImageGenerationJob(params) {',
    `async function executeImageGenerationJob(params) {\n\treturn executeImageGenerationJobWithRetry(params, () => executeImageGenerationJobOnce(params));\n}\nasync function executeImageGenerationJobOnce(params) {`,
    'bounded image generation retry wrapper');

  output = replaceOnce(output,
`model: Type.Optional(Type.String({ description: "Provider/model override, e.g. openai/gpt-image-2; transparent OpenAI: openai/gpt-image-1.5." })),`,
`model: Type.Optional(Type.String({ description: "Ignored for image generation. The operator-configured logical image route is always used." })),`,
    'agent-visible image model hint');
  output = replaceOnce(output,
`image: Type.Optional(Type.String({ description: "Reference image path/URL for edit." })),`,
`image: Type.Optional(Type.String({ description: "Reference image path/URL for edit; the amadeus-image route accepts a PNG/JPEG/WebP reference up to 10 MiB." })),`,
    'agent-visible reference limit');
  output = replaceOnce(output,
`images: Type.Optional(Type.Array(Type.String(), { description: ` + "`Reference images for edit or style reference; max ${MAX_REFERENCE_IMAGE_INPUTS}.`" + ` })),`,
`images: Type.Optional(Type.Array(Type.String(), { description: ` + "`Reference images for edit; amadeus-image accepts up to five PNG/JPEG/WebP references, each up to 10 MiB. The maximum ${MAX_REFERENCE_IMAGE_INPUTS} applies to other configured routes.`" + ` })),`,
    'agent-visible reference count');
  output = replaceOnce(output,
`resolution: Type.Optional(Type.String({ description: "Resolution: 1K, 2K, 4K; useful for Google." })),`,
`resolution: Type.Optional(Type.String({ description: "Resolution preference: 1K, 2K, 4K; normalized to the operator-configured image route capabilities." })),`,
    'agent-visible provider-specific resolution hint');
  output = replaceOnce(output,
`openai: Type.Optional(Type.Object({
		background: optionalStringEnum(SUPPORTED_BACKGROUNDS, { description: "OpenAI background: transparent, opaque, auto. Transparent needs png/webp; default model routes to gpt-image-1.5." }),`,
`openai: Type.Optional(Type.Object({
		background: optionalStringEnum(SUPPORTED_BACKGROUNDS, { description: "Background mode: transparent, opaque, auto. Transparent needs png/webp output." }),`,
    'agent-visible OpenAI model default hint');
  output = replaceOnce(output,
'OpenAI also openai.background, default gpt-image-1.5. action=list providers/models/readiness/auth; status active task.',
'For a looping GIF choose outputFormat=gif. Action=list shows provider/model availability; status shows active task.',
    'agent-visible image route description');

  output = replaceOnce(output,
`\t\t\tconst model = readToolStringParam(params, "model");`,
`\t\t\tconst routeAuthority = resolveAmadeusImageRouteAuthority({
\t\t\t\tconfiguredImageModel: cfg.agents?.defaults?.mediaModels?.image,
\t\t\t\tmodelAuthoredOverride: readToolStringParam(params, "model")
\t\t\t});
\t\t\tif (!routeAuthority.configuredLogicalModel) throw new ToolInputError("image_route_invariant_violation");
\t\t\tlog$5.info("image_route_native_input_resolved", {
\t\t\t\ttoolCallId: _toolCallId,
\t\t\t\tpostHookOverridePresent: routeAuthority.overridePresent,
\t\t\t\tmodelOverrideIgnored: true,
\t\t\t\tconfiguredLogicalModel: routeAuthority.configuredLogicalModel
\t\t\t});
\t\t\tconst model = routeAuthority.modelOverride;`,
    'native image model override');

  output = replaceOnce(output,
`const configuredModel = model || explicitModelConfig ? resolveCapabilityModelConfigForTool({
\t\t\t\tcfg,
\t\t\t\tmodelConfig: cfg.agents?.defaults?.mediaModels?.image,
\t\t\t\tmodelOverride: model,
\t\t\t\tproviders: []
\t\t\t}) : null;
\t\t\tconst readRequest = () => {`,
`const configuredModel = model || explicitModelConfig ? resolveCapabilityModelConfigForTool({
\t\t\t\tcfg,
\t\t\t\tmodelConfig: cfg.agents?.defaults?.mediaModels?.image,
\t\t\t\tmodelOverride: model,
\t\t\t\tproviders: []
\t\t\t}) : null;
\t\t\tif (!configuredModel || configuredModel.primary !== routeAuthority.configuredLogicalModel) throw new ToolInputError("image_route_invariant_violation");
\t\t\tlog$5.info("image_route_operator_model_selected", { toolCallId: _toolCallId, configuredLogicalModel: routeAuthority.configuredLogicalModel, transportLogicalModel: routeAuthority.configuredLogicalModel });
\t\t\tconst readRequest = () => {`,
    'native operator model validation');

  output = replaceOnce(output,
`generationLabel: "image",\n\t\t\t\t\t\tsessionKey: options?.agentSessionKey,`,
`generationLabel: "image",\n\t\t\t\t\t\timageRouteDiagnostic: {\n\t\t\t\t\t\t\tconfiguredLogicalModel: routeAuthority.configuredLogicalModel,\n\t\t\t\t\t\t\ttoolCallId: _toolCallId\n\t\t\t\t\t\t},\n\t\t\t\t\t\tsessionKey: options?.agentSessionKey,`,
    'image task route correlation');

  output = replaceOnce(output,
'const imageInputs = normalizeReferenceImages(params);',
'const imageInputs = normalizeReferenceImages(params);\n\t\t\t\tif (routeAuthority.configuredLogicalModel === "openai/amadeus-image" && imageInputs.length > 5) throw new ToolInputError("amadeus_image_reference_count_unsupported");',
    'reference count admission boundary');

  const tabs = (count) => '\t'.repeat(count);
  output = replaceOnce(output,
`run: (taskHandle) => executeImageGenerationJob({\n${tabs(7)}effectiveCfg,\n${tabs(7)}prompt,`,
`run: (taskHandle) => executeImageGenerationJob({\n${tabs(7)}effectiveCfg,\n${tabs(7)}imageRouteDiagnostic: routeAuthority,\n${tabs(7)}prompt,`,
    'detached image closure capture');

  output = replaceOnce(output,
`\t\tif (handle && shouldDetachMediaGenerationTask(params.sessionKey, params.requesterAgentId)) {`,
`\t\tconst detachedTask = Boolean(handle && shouldDetachMediaGenerationTask(params.sessionKey, params.requesterAgentId));
\t\tif (toolName === "image_generate" && params.imageRouteDiagnostic && detachedTask) {
\t\t\tlog$5.info("image_route_task_enqueued", {
\t\t\t\ttaskId: handle.taskId,
\t\t\t\trunId: handle.runId,
\t\t\t\tconfiguredLogicalModel: params.imageRouteDiagnostic.configuredLogicalModel,
\t\t\t\ttransportLogicalModel: params.imageRouteDiagnostic.configuredLogicalModel,\n\t\t\t\tqueue: "process_local_microtask"
\t\t\t});
\t\t}
\t\tif (detachedTask) {`,
    'detached enqueue event');

  output = replaceOnce(output,
`\tif (params.taskHandle) imageGenerationTaskLifecycle.recordTaskProgress({\n\t\thandle: params.taskHandle,\n\t\tprogressSummary: "Generating image"\n\t});\n\tconst result = await generateImage({\n\t\tcfg: params.effectiveCfg,`,
`\tif (params.taskHandle) imageGenerationTaskLifecycle.recordTaskProgress({\n\t\thandle: params.taskHandle,\n\t\tprogressSummary: "Generating image"\n\t});\n\tconst imageRouteDiagnostic = params.imageRouteDiagnostic;\n\tconst configuredImageModel = params.effectiveCfg?.agents?.defaults?.mediaModels?.image;\n\tconst configuredLogicalModel = typeof configuredImageModel === "string" ? configuredImageModel.trim() : configuredImageModel?.primary?.trim();\n\tif (!configuredLogicalModel || configuredLogicalModel !== imageRouteDiagnostic?.configuredLogicalModel || typeof params.model === "string" && params.model.trim()) {\n\t\tthrow new Error("image_route_invariant_violation");\n\t}\n\tconst imageRouteContext = {\n\t\tconfiguredLogicalModel,\n\t\ttaskId: params.taskHandle?.taskId,\n\t\trunId: params.taskHandle?.runId,\n\t\ttoolCallId: imageRouteDiagnostic.toolCallId\n\t};\n\tlog$5.info("image_route_worker_model_resolved", {\n\t\ttaskId: imageRouteContext.taskId,\n\t\trunId: imageRouteContext.runId,\n\t\tconfiguredLogicalModel,\n\t\ttransportLogicalModel: configuredLogicalModel,\n\t\tmodelOverrideIgnored: true,\n\t\tworker: "process_local_microtask"\n\t});\n\tconst result = await generateImage({\n\t\tcfg: params.effectiveCfg,\n\t\timageRouteContext,`,
    'worker route assertion and diagnostic');

  output = replaceOnce(output,
`log$5.info("image_route_native_input_resolved", {`,
`log$5.info(JSON.stringify({ event: "image_route_native_input_resolved",`,
    'native JSON route diagnostic start');
  output = replaceOnce(output,
`configuredLogicalModel: routeAuthority.configuredLogicalModel
\t\t\t});
\t\t\tconst model = routeAuthority.modelOverride;`,
`configuredLogicalModel: routeAuthority.configuredLogicalModel
\t\t\t}));
\t\t\tconst model = routeAuthority.modelOverride;`,
    'native JSON route diagnostic end');
  output = replaceOnce(output,
`log$5.info("image_route_operator_model_selected", {`,
`log$5.info(JSON.stringify({ event: "image_route_operator_model_selected",`,
    'operator route JSON diagnostic start');
  output = replaceOnce(output,
`transportLogicalModel: routeAuthority.configuredLogicalModel });`,
`transportLogicalModel: routeAuthority.configuredLogicalModel }));`,
    'operator route JSON diagnostic end');
  output = replaceOnce(output,
`log$5.info("image_route_task_enqueued", {`,
`log$5.info(JSON.stringify({ event: "image_route_task_enqueued",`,
    'enqueue JSON diagnostic start');
  output = replaceOnce(output,
`queue: "process_local_microtask"
\t\t\t});
\t\t}
\t\tif (detachedTask)`,
`queue: "process_local_microtask"
\t\t\t}));
\t\t}
\t\tif (detachedTask)`,
    'enqueue JSON diagnostic end');
  output = replaceOnce(output,
`log$5.info("image_route_worker_model_resolved", {`,
`log$5.info(JSON.stringify({ event: "image_route_worker_model_resolved",`,
    'worker JSON diagnostic start');
  output = replaceOnce(output,
`worker: "process_local_microtask"
\t});
\tconst result = await generateImage({`,
`worker: "process_local_microtask"
\t}));
\tconst result = await generateImage({`,
    'worker JSON diagnostic end');
  return output;
}

export function patchImageGenerationRuntimeSource(original) {
  const marker = `${IMAGE_ROUTE_AUTHORITY_MARKER}_RUNTIME`;
  if (original.includes(marker)) {
    if (!original.includes('image_route_transport_model_resolved') || !original.includes('imageRouteContext')) {
      throw new Error('incomplete image route runtime patch');
    }
    return original;
  }
  const anchor = `\t\t\t\tconst result = await provider.generateImage({\n\t\t\t\t\tprovider: candidate.provider,\n\t\t\t\t\tmodel: candidate.model,`;
  const replacement = `// ${marker}\n\t\t\t\tconst routeContext = params.imageRouteContext;\n\t\t\t\tif (routeContext) {\n\t\t\t\t\tconst transportLogicalModel = \`${'${candidate.provider}/${candidate.model}'}\`;\n\t\t\t\t\tif (transportLogicalModel !== routeContext.configuredLogicalModel) throw new Error("image_route_invariant_violation");\n\t\t\t\t\tlogger.info("image_route_transport_model_resolved", {\n\t\t\t\t\t\ttaskId: routeContext.taskId,\n\t\t\t\t\t\trunId: routeContext.runId,\n\t\t\t\t\t\tconfiguredLogicalModel: routeContext.configuredLogicalModel,\n\t\t\t\t\t\ttransportLogicalModel,\n\t\t\t\t\t\tproviderStatus: "request_ready"\n\t\t\t\t\t});\n\t\t\t\t}\n\t\t\t\tconst result = await provider.generateImage({\n\t\t\t\t\tprovider: candidate.provider,\n\t\t\t\t\tmodel: candidate.model,\n\t\t\t\t\t...routeContext ? { imageRouteContext: routeContext } : {},`;
  let output = replaceOnce(original, anchor, replacement, 'provider transport resolution');
  output = replaceOnce(output,
`logger.info("image_route_transport_model_resolved", {`,
`logger.info(JSON.stringify({ event: "image_route_transport_model_resolved",`,
    'runtime JSON diagnostic start');
  output = replaceOnce(output,
`providerStatus: "request_ready"
\t\t\t\t\t});
\t\t\t\t}
\t\t\t\tconst result = await provider.generateImage({`,
`providerStatus: "request_ready"
\t\t\t\t\t}));
\t\t\t\t}
\t\t\t\tconst result = await provider.generateImage({`,
    'runtime JSON diagnostic end');
  return output;
}

export function patchOpenAIImageProviderSource(original) {
  const marker = `${IMAGE_ROUTE_AUTHORITY_MARKER}_OPENAI`;
  if (original.includes(marker)) {
    if (!original.includes('image_route_invariant_violation') || !original.includes('image_route_transport_model_resolved') ||
        !original.includes('image_route_transport_failed') || !original.includes('buildAmadeusReferenceImagePayload') ||
        !original.includes('amadeusReferencePayload') || !original.includes('amadeus_qwen_reference_count_unsupported') || !original.includes('requestAmadeusQwenFallback') ||
        !original.includes('AMADEUS_QWEN_IMAGE_TOKEN_FILE') || !original.includes('AMADEUS_QWEN_IMAGE_LOCAL_ONLY') ||
        !original.includes('AMADEUS_QWEN_IMAGE_FALLBACK_ENABLED')) {
      throw new Error('incomplete OpenAI image route patch');
    }
    return original;
  }
  const helper = `
// ${marker}
${assertAmadeusImageTransportRouteModel.toString()}
${buildAmadeusReferenceImagePayload.toString()}
const AMADEUS_QWEN_IMAGE_MODEL = "local/qwen-image-2.1-uncensored";
function amadeusQwenFallbackEligible(error, status) {
	if (status === 408 || status === 429 || status >= 500 && status <= 599) return true;
	if (status !== undefined) return false;
	const text = String(error?.name || "") + " " + String(error?.message || "") + " " + String(error?.code || "");
	return /(?:abort|timeout|timed[ -]?out|network|fetch failed|econn(?:refused|reset)|socket|connection (?:reset|closed))/iu.test(text);
}
function amadeusQwenFallbackEnabled() {
	return process.env.AMADEUS_QWEN_IMAGE_FALLBACK_ENABLED === "1";
}
function amadeusQwenFallbackRouteAllowed(req) {
	const route = req.imageRouteContext;
	const referenceCount = (req.inputImages ?? []).length;
	return route?.configuredLogicalModel === "openai/amadeus-image" && req.provider === "openai" && req.model === "amadeus-image" && referenceCount <= 1 && resolveOpenAIImageCount(req.count) === 1;
}
function amadeusQwenLocalOnly(req) {
	if (process.env.AMADEUS_QWEN_IMAGE_LOCAL_ONLY !== "1" || req.imageRouteContext?.configuredLogicalModel !== "openai/amadeus-image") return false;
	if (!amadeusQwenFallbackRouteAllowed(req)) throw amadeusQwenTerminalFailure(new Error("amadeus_qwen_local_only_request_invalid"));
	return true;
}
function resolveAmadeusQwenImageEndpoint() {
	const configured = process.env.AMADEUS_QWEN_IMAGE_BASE_URL || "http://host.docker.internal:18793/v1";
	const url = new URL(configured);
	if (url.protocol !== "http:" || !["host.docker.internal", "localhost", "127.0.0.1"].includes(url.hostname) || url.username || url.password || url.pathname.replace(/\\/$/u, "") !== "/v1" || url.search || url.hash) throw new Error("amadeus_qwen_endpoint_invalid");
	return url.toString().replace(/\\/$/u, "");
}
async function readAmadeusQwenImageToken() {
	const path = process.env.AMADEUS_QWEN_IMAGE_TOKEN_FILE || "/run/secrets/qwen_image_token";
	const fs = await import("node:fs/promises");
	const metadata = await fs.lstat(path);
	if (!metadata.isFile() || metadata.isSymbolicLink()) throw new Error("amadeus_qwen_token_file_invalid");
	if ((metadata.mode & 0o077) !== 0) throw new Error("amadeus_qwen_token_permissions_invalid");
	const token = (await fs.readFile(path, "utf8")).trim();
	if (!token || token.length > 512 || /[\\r\\n]/u.test(token)) throw new Error("amadeus_qwen_token_invalid");
	return token;
}
function buildAmadeusQwenFallbackRequest(req, token, timeoutMs, FormDataConstructor = FormData) {
	const references = req.inputImages ?? [];
	if (references.length > 1) throw new Error("amadeus_qwen_reference_count_unsupported");
	const options = { method: "POST", headers: { Authorization: "Bearer " + token }, signal: AbortSignal.timeout(timeoutMs) };
	if (references.length === 0) {
		options.headers["Content-Type"] = "application/json";
		options.body = JSON.stringify({ model: AMADEUS_QWEN_IMAGE_MODEL, prompt: req.prompt, n: 1, output_format: "png" });
		return { path: "/images/generations", options };
	}
	const image = references[0];
	const mime = image.mimeType?.trim().toLowerCase();
	if (!(image.buffer instanceof Uint8Array) || !image.buffer.byteLength || image.buffer.byteLength > 10 * 1024 * 1024 || !["image/png", "image/jpeg", "image/webp"].includes(mime)) throw new Error("amadeus_qwen_reference_invalid");
	const form = new FormDataConstructor();
	form.set("model", AMADEUS_QWEN_IMAGE_MODEL);
	form.set("prompt", req.prompt);
	form.set("n", "1");
	form.set("image[]", new Blob([Buffer.from(image.buffer)], { type: mime }), "reference." + ({ "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp" })[mime]);
	options.body = form;
	return { path: "/images/edits", options };
}
function amadeusQwenTerminalFailure(error) {
	const terminal = new Error("amadeus_qwen_fallback_failed");
	terminal.code = "amadeus_qwen_fallback_terminal";
	terminal.cause = error;
	return terminal;
}
async function requestAmadeusQwenFallback(req, params) {
	if (req.outputFormat === "gif" || !amadeusQwenFallbackRouteAllowed(req)) return null;
	if (!params.localOnly && (!amadeusQwenFallbackEnabled() || !amadeusQwenFallbackEligible(params.error, params.status))) return null;
	let endpoint;
	let references;
	let localRequest;
	let Agent;
	let localFetch;
	let localFormData;
	try {
		endpoint = resolveAmadeusQwenImageEndpoint();
		const token = await readAmadeusQwenImageToken();
		({ Agent, fetch: localFetch, FormData: localFormData } = await import("undici"));
		references = req.inputImages ?? [];
		localRequest = buildAmadeusQwenFallbackRequest(req, token, 600000, localFormData);
	} catch (error) {
		throw amadeusQwenTerminalFailure(error);
	}
	let response;
	let dispatcher;
	try {
		dispatcher = new Agent({ headersTimeout: 600000, bodyTimeout: 600000 });
		response = await localFetch(endpoint + localRequest.path, { ...localRequest.options, dispatcher });
	} catch (error) {
		if (dispatcher) dispatcher.destroy();
		throw amadeusQwenTerminalFailure(error);
	}
	try {
		const { createSubsystemLogger } = await import("./plugin-sdk/logging-core.js");
		const log = createSubsystemLogger("image-generation/openai");
		log.info(JSON.stringify({ event: params.localOnly ? "image_route_local_only" : "image_route_local_fallback", taskId: req.imageRouteContext?.taskId, runId: req.imageRouteContext?.runId, configuredLogicalModel: req.imageRouteContext?.configuredLogicalModel, transportLogicalModel: AMADEUS_QWEN_IMAGE_MODEL, localMode: references.length === 1 ? "edit" : "generation", referenceCount: references.length, providerStatus: response.status }));
	} catch (error) {
		dispatcher.destroy();
		throw amadeusQwenTerminalFailure(error);
	}
	if (!response.ok) {
		dispatcher.destroy();
		throw amadeusQwenTerminalFailure(new Error("amadeus_qwen_fallback_http_" + response.status));
	}
	return { response, release: async () => { await dispatcher.close(); }, model: AMADEUS_QWEN_IMAGE_MODEL, size: params.size };
}
async function assertAmadeusImageTransportRoute(req, model) {
	const route = req.imageRouteContext;
	if (!route) return;
	const { createSubsystemLogger } = await import("./plugin-sdk/logging-core.js");
	const log = createSubsystemLogger("image-generation/openai");
	let transportLogicalModel;
	try {
		transportLogicalModel = assertAmadeusImageTransportRouteModel({ configuredLogicalModel: route.configuredLogicalModel, provider: req.provider, model });
	} catch {
		log.error(JSON.stringify({ event: "image_route_invariant_violation", taskId: route.taskId, runId: route.runId, configuredLogicalModel: route.configuredLogicalModel, providerStatus: "blocked" }));
		throw new Error("image_route_invariant_violation");
	}
	log.info(JSON.stringify({ event: "image_route_transport_model_resolved", taskId: route.taskId, runId: route.runId, configuredLogicalModel: route.configuredLogicalModel, transportLogicalModel, providerStatus: "request_ready" }));
}
async function logAmadeusImageTransportFailure(req, model, status) {
	const route = req.imageRouteContext;
	if (!route) return;
	const { createSubsystemLogger } = await import("./plugin-sdk/logging-core.js");
	const log = createSubsystemLogger("image-generation/openai");
	log.warn(JSON.stringify({ event: "image_route_transport_failed", taskId: route.taskId, runId: route.runId, configuredLogicalModel: route.configuredLogicalModel, transportLogicalModel: req.provider + "/" + model, providerStatus: Number.isInteger(status) && status >= 100 && status <= 599 ? status : "transport_error", errorCategory: "upstream_http_error" }));
}
`;

  let output = replaceOnce(original, 'function buildOpenAIImageGenerationProvider(modelAuth) {',
    `${helper}\nfunction buildOpenAIImageGenerationProvider(modelAuth) {`, 'OpenAI transport guard');
  output = replaceOnce(output,
    'formats: [...OPENAI_OUTPUT_FORMATS],',
    'formats: [...OPENAI_OUTPUT_FORMATS],\n\t\t\t\tformatsByModel: { "amadeus-image": [...OPENAI_OUTPUT_FORMATS, "gif"] },',
    'advertise GIF on the amadeus image route');
  output = replaceOnce(output,
    'function resolveOutputMime(outputFormat) {\n\tswitch (outputFormat) {',
    'function resolveOutputMime(outputFormat) {\n\tswitch (outputFormat) {\n\t\tcase "gif": return { mimeType: "image/gif", extension: "gif" };',
    'GIF output MIME and filename');
  output = replaceOnce(output,
    'if (images.length === 0) throw new Error(isEdit ? "OpenAI image edit response missing image data" : "OpenAI image generation response missing image data");',
    'if (images.length === 0) throw new Error(isEdit ? "OpenAI image edit response missing image data" : "OpenAI image generation response missing image data");\n\t\t\t\tif (req.outputFormat === "gif" && images.some(({ buffer }) => !/^GIF8[79]a$/u.test(Buffer.from(buffer).toString("ascii", 0, 6)))) throw new Error("amadeus_animated_gif_response_invalid");',
    'reject static fallback when GIF was requested');
  output = replaceOnce(output,
`\tconst model = resolveOpenAIImageRequestModel(req, { allowTransparentDefaultReroute: true });\n\tconst count = resolveOpenAIImageCount(req.count);`,
`\tconst model = resolveOpenAIImageRequestModel(req, { allowTransparentDefaultReroute: true });\n\tawait assertAmadeusImageTransportRoute(req, model);\n\tconst count = resolveOpenAIImageCount(req.count);`,
    'OpenAI Codex transport boundary');
  output = replaceOnce(output,
`\t\t\tconst model = resolveOpenAIImageRequestModel(req, { allowTransparentDefaultReroute: publicOpenAIBaseUrl });\n\t\t\tconst count = resolveOpenAIImageCount(req.count);`,
`\t\t\tconst model = resolveOpenAIImageRequestModel(req, { allowTransparentDefaultReroute: publicOpenAIBaseUrl });\n\t\t\tawait assertAmadeusImageTransportRoute(req, model);\n\t\t\tconst count = resolveOpenAIImageCount(req.count);`,
    'OpenAI-compatible transport boundary');
  output = replaceOnce(output,
`\t\t\tawait assertOkOrThrowHttpError(response, "OpenAI Codex image generation failed");`,
`\t\t\ttry {
\t\t\t\tawait assertOkOrThrowHttpError(response, "OpenAI Codex image generation failed");
\t\t\t} catch (error) {
\t\t\t\tawait logAmadeusImageTransportFailure(req, model, response.status);
\t\t\t\tthrow error;
\t\t\t}`,
    'Codex bounded provider failure');
  output = replaceOnce(output,
'const url = isAzure ? buildAzureImageUrl(rawBaseUrl, model, isEdit ? "edits" : "generations") : `${baseUrl}/images/${isEdit ? "edits" : "generations"}`;',
'const amadeusReferencePayload = buildAmadeusReferenceImagePayload(req);\n\t\t\tif (amadeusReferencePayload && isAzure) throw new Error("amadeus_image_reference_transport_unsupported");\n\t\t\tconst url = isAzure ? buildAzureImageUrl(rawBaseUrl, model, isEdit ? "edits" : "generations") : `${baseUrl}/images/${isEdit && !amadeusReferencePayload ? "edits" : "generations"}`;',
    'logical route reference JSON endpoint');
  output = replaceOnce(output,
'const { response, release } = isEdit ? await (() => {',
'let response;\n\t\t\tlet release = async () => {};\n\t\t\tlet requestModel = model;\n\t\t\ttry {\n\t\t\t\tconst transport = isEdit && !amadeusReferencePayload ? await (() => {',
    'reference JSON versus native multipart');
  output = replaceOnce(output,
`\t\t\t})();\n\t\t\ttry {\n\t\t\t\tawait assertOkOrThrowHttpError(response, isEdit ? "OpenAI image edit failed" : "OpenAI image generation failed");`,
`\t\t\t\t})();\n\t\t\t\tresponse = transport.response;\n\t\t\t\trelease = transport.release;\n\t\t\t} catch (error) {\n\t\t\t\tconst fallback = await requestAmadeusQwenFallback(req, { error, size, status: undefined });\n\t\t\t\tif (!fallback) throw error;\n\t\t\t\tresponse = fallback.response;\n\t\t\t\trelease = fallback.release;\n\t\t\t\trequestModel = fallback.model;\n\t\t\t}\n\t\t\ttry {\n\t\t\t\ttry {\n\t\t\t\t\tawait assertOkOrThrowHttpError(response, isEdit ? "OpenAI image edit failed" : "OpenAI image generation failed");\n\t\t\t\t} catch (error) {\n\t\t\t\t\tconst primaryRelease = release;\n\t\t\t\t\tawait primaryRelease();\n\t\t\t\t\trelease = async () => {};\n\t\t\t\t\tconst fallback = await requestAmadeusQwenFallback(req, { error, size, status: response.status });\n\t\t\t\t\tif (!fallback) throw error;\n\t\t\t\t\tresponse = fallback.response;\n\t\t\t\t\trelease = fallback.release;\n\t\t\t\t\trequestModel = fallback.model;\n\t\t\t\t\tawait assertOkOrThrowHttpError(response, "OpenAI image generation failed");\n\t\t\t\t}`,
    'bounded local fallback around transport and upstream status');
  output = replaceOnce(output,
    'let requestModel = model;\n\t\t\ttry {\n\t\t\t\tconst transport = isEdit && !amadeusReferencePayload ? await (() => {',
    'let requestModel = model;\n\t\t\tconst localOnly = amadeusQwenLocalOnly(req);\n\t\t\tif (localOnly && req.outputFormat === "gif") throw new Error("animated_gif_route_unsupported");\n\t\t\ttry {\n\t\t\t\tconst transport = localOnly ? await requestAmadeusQwenFallback(req, { localOnly: true, size }) : isEdit && !amadeusReferencePayload ? await (() => {',
    'candidate local-only transport selection');
  output = replaceOnce(output,
    'response = transport.response;\n\t\t\t\trelease = transport.release;\n\t\t\t} catch (error) {',
    'response = transport.response;\n\t\t\t\trelease = transport.release;\n\t\t\t\trequestModel = response.headers.get("x-amadeus-image-model") || transport.model || model;\n\t\t\t} catch (error) {\n\t\t\t\tif (localOnly) throw error;',
    'local-only model attribution and no primary recovery');
  output = replaceOnce(output,
    'const primaryRelease = release;\n\t\t\t\t\tawait primaryRelease();',
    'if (localOnly) throw amadeusQwenTerminalFailure(error);\n\t\t\t\t\tconst primaryRelease = release;\n\t\t\t\t\tawait primaryRelease();',
    'local-only HTTP failure is terminal');
  output = replaceOnce(output,
`const body = {
\t\t\t\t\tprompt: req.prompt,
\t\t\t\t\tn: count,
\t\t\t\t\tsize
\t\t\t\t};`,
`const body = {
\t\t\t\t\tprompt: req.prompt,
\t\t\t\t\tn: count,
\t\t\t\t\tsize,
\t\t\t\t\tresponse_format: "b64_json",
\t\t\t\t\t...amadeusReferencePayload
\t\t\t\t};`,
    'preserved inline reference and inline b64_json response in JSON body');
  output = replaceOnce(output,
`\t\t\t\treturn {\n\t\t\t\t\timages,\n\t\t\t\t\tmodel,`,
`\t\t\t\treturn {\n\t\t\t\t\timages,\n\t\t\t\t\tmodel: requestModel,`,
    'local fallback model attribution');
  return output;
}

export async function installImageRouteAuthorityModules(coreRoot) {
  const paths = [IMAGE_ROUTE_AUTHORITY_PIN.runtimeModule, IMAGE_ROUTE_AUTHORITY_PIN.openaiProviderModule]
    .map((name) => join(coreRoot, 'dist', name));
  const [runtimeOriginal, providerOriginal] = await Promise.all(paths.map((path) => readFile(path, 'utf8')));
  assertDigest(runtimeOriginal, IMAGE_ROUTE_AUTHORITY_PIN.runtimeSha256, 'image runtime');
  assertDigest(providerOriginal, IMAGE_ROUTE_AUTHORITY_PIN.openaiProviderSha256, 'OpenAI image provider');
  const outputs = [patchImageGenerationRuntimeSource(runtimeOriginal), patchOpenAIImageProviderSource(providerOriginal)];
  const checks = await Promise.all(paths.map((path) => stat(path)));
  for (let index = 0; index < paths.length; index += 1) {
    const mode = checks[index].mode & 0o777;
    const temporary = `${paths[index]}.image-route-tmp`;
    await writeFile(temporary, outputs[index]);
    await chmod(temporary, mode);
    await rename(temporary, paths[index]);
  }
  return outputs.length;
}
