import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

function patch(file, edits) {
  const path = join(process.argv[2], file);
  let source = readFileSync(path, 'utf8');
  for (const [before, after] of edits) {
    if (source.split(before).length !== 2) throw Error('Review OpenClaw video hook in ' + file);
    source = source.replace(before, after);
  }
  writeFileSync(path, source);
}

patch('apply-z-ys1ST6.mjs', [
  ['const results = await pMap(params.processingMode', `const { wantsDeepVideo, mainVideo } = await import("/opt/amadeus/video-main.mjs");
    const video = attachments.find(item => resolveAttachmentKind(item) === "video");
    const deep = video && params.processingMode !== "audio-only" && await wantsDeepVideo(ctx, cfg, originalUserText, params.videoIntentModel ?? params.activeModel);
    const results = await pMap(params.processingMode`],
  [' : CAPABILITY_ORDER, async (capability)', ' : deep ? CAPABILITY_ORDER.filter(c => c !== "video") : CAPABILITY_ORDER, async (capability)'],
  ['const mediaMarkers = renderMediaAttachmentMarkers({', `if (deep) {
      const result = await mainVideo(cache, video.index, cfg.tools.media.video.maxBytes);
      fileContext.images.push(...result.images);
      fileContext.blocks.push({ text: result.text, consumesMarkerBudget: false });
    }
    const mediaMarkers = renderMediaAttachmentMarkers({`],
]);
patch('get-reply-DlAuUdnm.mjs', [
  ['selfServeLocalPaths: false,\n\t\t\t...utilityModelSelectionLocked', `videoIntentModel: {
        provider: preprocessingState?.sessionEntry?.providerOverride || provider,
        model: preprocessingState?.sessionEntry?.modelOverride || model
      },
      selfServeLocalPaths: false,
      ...utilityModelSelectionLocked`],
  ['const currentTurnImages = await traceRunPhase(', `const videoAwareImages = forMainModel(opts?.extractedFileImages, cfg, provider, model);
    if (videoAwareImages !== opts?.extractedFileImages) extraSystemPromptParts.push("当前主模型不支持直接查看视频画面。请用自己的角色口吻自然说明这项能力限制，不要假装看过、猜测画面或转交其他模型。");
    const currentTurnImages = await traceRunPhase(`],
  ['extractedFileImages: opts?.extractedFileImages\n', 'extractedFileImages: videoAwareImages\n'],
  ['async function executePreparedReplyRun(state) {', `import { forMainModel } from "/opt/amadeus/video-main.mjs";
async function executePreparedReplyRun(state) {`],
]);
