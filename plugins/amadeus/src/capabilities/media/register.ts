import { Static, Type } from 'typebox';
import type { OpenClawPluginApi } from 'openclaw/plugin-sdk/core';
import { configFor } from '../../config.js';
import { organizeMedia, type MediaOrganizerDependencies } from '../../media.js';
import type { PerformanceToolTraceRunner } from '../../performance-observability.js';
import { registerTool } from '../../shared/register-tool.js';

const MediaParameters = Type.Object({
  action: Type.Union([Type.Literal('scan'), Type.Literal('preview'), Type.Literal('execute'), Type.Literal('cancel')]),
  sourceName: Type.Optional(Type.String({ maxLength: 256 })),
  candidateIndex: Type.Optional(Type.Integer({ minimum: 1, maximum: 500 })),
  previewId: Type.Optional(Type.String({ maxLength: 256 })),
  confirm: Type.Optional(Type.Boolean()),
}, { additionalProperties: false });

export function registerMedia(
  api: OpenClawPluginApi,
  traceRunner?: PerformanceToolTraceRunner,
  dependencies: MediaOrganizerDependencies = {},
): void {
  registerTool(api, 'amadeus_media_organize', 'Scan, preview, execute, or cancel one explicit Emby download-folder organization. Execute only after explicit same-session confirmation.', MediaParameters, async (params, context, notifier, signal, toolCallId) => {
    const run = () => organizeMedia(configFor(api), params as Static<typeof MediaParameters>, context, notifier, signal, dependencies);
    return traceRunner && toolCallId
      ? traceRunner.runTool(toolCallId, 'amadeus_media_organize', run)
      : run();
  });
}
