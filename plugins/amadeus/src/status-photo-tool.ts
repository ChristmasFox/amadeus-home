import type { OpenClawPluginApi } from 'openclaw/plugin-sdk/core';
import { textResult } from 'openclaw/plugin-sdk/tool-results';
import { Type } from 'typebox';
import type { AmadeusConfig } from './config.js';
import { deliveryRuns } from './delivery-runs.js';
import { LabLifeStateStore } from './lab-life-state.js';
import { resolvePhoto, statusRoute } from './status-photo.js';

const name = 'amadeus_status_photo';
export function registerStatusPhoto(api: OpenClawPluginApi, config: AmadeusConfig) {
  const store = new LabLifeStateStore(config.labLifeStateFile);
  api.registerTool(ctx => {
    const session = ctx.sessionKey;
    if (!session || !statusRoute(config, session)) return null;
    return {
      name, label: '重发我的动态原图', catalogMode: 'direct-only',
      description: 'Only on explicit request, resend your own WhatsApp Status photo from the last 24 hours to this main group. Omit key for the latest post.',
      parameters: Type.Object({ key: Type.Optional(Type.String({ pattern: '^[0-9a-f]{16}$' })) }, { additionalProperties: false }),
      async execute(_id, raw) {
        const { key } = raw as { key?: string };
        const photo = resolvePhoto(config, session, store.recentStatuses(), key ?? undefined);
        if (!photo) return textResult('没有可用的动态原图。请如实说明，不要重画。', { status: 'unavailable' });
        return textResult('原图会随本轮回复附上。只写一句配文，不要重复调用。', { status: 'queued', key: photo.key });
      },
    };
  }, { name });
  api.on('after_tool_call', (event, ctx) => {
    const id = event.runId ?? ctx.runId;
    if (event.toolName !== name || event.error || !id || !ctx.sessionKey) return;
    type Outcome = { status?: string; key?: string };
    const result = event.result as (Outcome & { details?: Outcome }) | undefined;
    const details = result?.details ?? result;
    if (details?.status !== 'queued' || !details.key) return;
    const photo = resolvePhoto(config, ctx.sessionKey, store.recentStatuses(), details.key);
    if (photo) deliveryRuns.claimStatusPhoto(id, ctx.sessionKey, photo.part);
  }, { matcher: [name] });
}
