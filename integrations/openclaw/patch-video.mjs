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
    const active = (video && await globalThis.__amadeusVideoRouteV1?.(ctx.SessionKey)) ?? params.videoIntentModel ?? params.activeModel;
    const deep = video && params.processingMode !== "audio-only" && await wantsDeepVideo(ctx, cfg, originalUserText, active);
    const nativeVideo = deep ? await mainVideo(cache, video.index, cfg, active, originalUserText) : undefined;
    const results = await pMap(params.processingMode`],
  ['const results = await pMap(params.processingMode === "files-only" ? [] : params.processingMode === "audio-only" || params.processingMode === "audio-and-files" ? AUDIO_ONLY_CAPABILITY_ORDER : CAPABILITY_ORDER, async (capability)', `let capabilities = params.processingMode === "files-only" ? [] :
      ["audio-only", "audio-and-files"].includes(params.processingMode) ? AUDIO_ONLY_CAPABILITY_ORDER : CAPABILITY_ORDER;
    if (nativeVideo?.ok) capabilities = capabilities.filter(c => c !== "video");
    else if (deep && !capabilities.includes("video")) capabilities = [...capabilities, "video"];
    const results = await pMap(capabilities, async (capability)`],
  ['const mediaMarkers = renderMediaAttachmentMarkers({', `if (deep) {
      const standard = outputs.some(item => item.kind === "video.description");
      fileContext.blocks.push({ text: nativeVideo.ok ? nativeVideo.text : nativeVideo.text + (standard
        ? "已改用标准模式。自然说明依据来自抽帧和可用的转写，仅分析实际取得的内容，保留截断和失败说明。"
        : "标准模式也未获取可用内容，坦率说明，勿猜测。"), consumesMarkerBudget: false });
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
]);
