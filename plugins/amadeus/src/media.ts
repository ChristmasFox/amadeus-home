import type { OpenClawPluginToolContext } from 'openclaw/plugin-sdk/core';
import { withSpan } from '@agent/performance';
import { adaptWorldlineNotification } from '@rine-kit/presentation';
import type { AmadeusConfig } from './config.js';
import { requestJson } from './http.js';
import { ownerEvent, type OwnerNotifier } from './owner.js';

export type MediaAction = 'scan' | 'preview' | 'execute' | 'cancel';

interface MediaInput {
  action: MediaAction;
  sourceName?: string;
  candidateIndex?: number;
  previewId?: string;
  confirm?: boolean;
}

interface PendingPreview {
  previewId: string;
  createdAt: number;
}

export interface MediaOrganizerDependencies {
  requestJson?: typeof requestJson;
}

const pending = new Map<string, PendingPreview>();

function sessionKey(context: OpenClawPluginToolContext): string {
  const value = context.sessionKey?.trim() || context.sessionId?.trim();
  if (!value) throw new Error('OpenClaw session identity is unavailable');
  return `openclaw:${value}`;
}

function ownerOnly(context: OpenClawPluginToolContext): void {
  if (context.senderIsOwner !== true) throw new Error('媒体整理只允许 owner 身份执行');
}

function responseMessage(value: unknown): string {
  if (!value || typeof value !== 'object') return String(value ?? '媒体适配器没有返回结果');
  const item = value as Record<string, unknown>;
  return String(item.preview_text ?? item.message ?? item.reason ?? JSON.stringify(value));
}

export async function organizeMedia(
  config: AmadeusConfig,
  input: MediaInput,
  context: OpenClawPluginToolContext,
  notifier: OwnerNotifier,
  signal?: AbortSignal,
  dependencies: MediaOrganizerDependencies = {},
): Promise<unknown> {
  const key = sessionKey(context);
  const request = dependencies.requestJson ?? requestJson;
  if (input.action === 'cancel') {
    pending.delete(key);
    return { action: 'cancel', cancelled: true, message: '已取消当前整理 Preview，未修改任何媒体文件。' };
  }
  if (input.action === 'scan') {
    return withSpan('media.organize.scan', async () => {
      const result = await withSpan('media.adapter.scan', () => request(`${config.mediaAdapterBaseUrl}/scan`, {
        method: 'POST', body: { session_key: key }, ...(signal ? { signal } : {}), timeoutMs: 45_000,
      }), { phase: 'adapter_scan' });
      return { action: 'scan', result, message: responseMessage(result) };
    }, { phase: 'media_scan' });
  }
  ownerOnly(context);
  if (input.action === 'preview') {
    const sourceName = input.sourceName?.trim();
    const candidateIndex = input.candidateIndex;
    if (!sourceName && candidateIndex === undefined) throw new Error('preview requires an exact sourceName or candidateIndex from scan');
    const body: Record<string, unknown> = { session_key: key };
    if (sourceName) body.source_name = sourceName;
    else body.candidate_index = candidateIndex;
    return withSpan('media.organize.preview', async () => {
      const result = await withSpan('media.adapter.preview', () => request(`${config.mediaAdapterBaseUrl}/preview`, {
        method: 'POST', body, ...(signal ? { signal } : {}), timeoutMs: 60_000,
      }), { phase: 'adapter_preview' });
      const value = result && typeof result === 'object' ? result as Record<string, unknown> : {};
      const previewId = String(value.preview_id ?? '').trim();
      if (previewId && value.success !== false && value.can_execute === true) pending.set(key, { previewId, createdAt: Date.now() });
      else pending.delete(key);
      return { action: 'preview', result, message: responseMessage(result), ...(previewId ? { previewId } : {}) };
    }, { phase: 'media_preview' });
  }
  if (input.confirm !== true) throw new Error('execute requires confirm=true after showing the Preview');
  const current = pending.get(key);
  if (!current || Date.now() - current.createdAt > 30 * 60_000) {
    pending.delete(key);
    throw new Error('当前会话没有有效 Preview，请先重新预览');
  }
  if (input.previewId && input.previewId !== current.previewId) throw new Error('previewId does not belong to the current session');
  return withSpan('media.organize.execute', async () => {
    const result = await withSpan('media.adapter.execute', () => request(`${config.mediaAdapterBaseUrl}/execute`, {
      method: 'POST', body: { preview_id: current.previewId, session_key: key, confirm: true },
      ...(signal ? { signal } : {}), timeoutMs: 120_000,
    }), { phase: 'adapter_execute' });
    const value = result && typeof result === 'object' ? result as Record<string, unknown> : {};
    if (value.success === true) {
      pending.delete(key);
      const occurredAt = new Date().toISOString();
      const event = ownerEvent(adaptWorldlineNotification({
        type: 'worldline_notification_intent',
        eventType: 'media_organize_completed',
        kind: 'operation_completed',
        severity: 'success',
        significance: 'notable',
        eventKey: `media-organize:${current.previewId}:completed`,
        source: 'media-organize',
        headline: 'Emby 媒体整理完成',
        facts: Object.entries(value)
          .filter(([, item]) => item === null || typeof item === 'string' || typeof item === 'number' || typeof item === 'boolean')
          .slice(0, 12)
          .map(([label, item]) => ({ label, value: item as string | number | boolean | null, evidenceRefs: [] })),
        summary: responseMessage(result),
        occurredAt,
      }));
      const notification = await withSpan('media.owner_notification', () => notifier.notify(event),
        { phase: 'owner_notification' });
      return { action: 'execute', result, message: responseMessage(result), notification };
    }
    return { action: 'execute', result, message: responseMessage(result) };
  }, { phase: 'media_execute' });
}
