import { createHash, randomUUID } from 'node:crypto';
import type { ResolvedDeliveryAsset } from './delivery-assets.js';
import { createAttachmentPart, type AttachmentPart, type DeliveryEnvelope } from './delivery-envelope.js';

// WhatsApp scopes DMs by account before "direct"; groups use a thread suffix.
export function animationAgent(sessionKey: string | undefined): string | undefined {
  const route = /^agent:(main|okabe|mayuri):whatsapp:(?:group:|(?:([\w.-]+):)?direct:)\S+$/u.exec(sessionKey ?? '');
  if (!route) return;
  const [, agent, account] = route;
  if (account && account !== (agent === 'main' ? 'secondary' : agent)) return;
  return agent;
}

type PendingAnimation = { runId: string; asset: ResolvedDeliveryAsset; expires: number };
const shared = globalThis as typeof globalThis & { __amadeusAnimationsV1?: Map<string, PendingAnimation> };
const pending = shared.__amadeusAnimationsV1 ??= new Map<string, PendingAnimation>();
const TTL = 5 * 60_000;
const MAX_BYTES = 8 * 1024 * 1024;

export function registerAnimationAsset(runId: string, bytes: Buffer, gifPlayback = true): AttachmentPart {
  if (!runId.trim() || bytes.length < 16 || bytes.length > MAX_BYTES || bytes.toString('latin1', 4, 8) !== 'ftyp') {
    throw new Error('animation_asset_invalid');
  }
  const now = Date.now();
  let total = bytes.length;
  for (const [id, item] of pending) {
    if (item.expires <= now) pending.delete(id);
    else total += item.asset.byteSize;
  }
  if (pending.size >= 32 || total > 32 * 1024 * 1024) throw new Error('animation_queue_full');

  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const part = createAttachmentPart({
    assetId: 'animation:' + randomUUID(), disposition: 'inline', fileName: 'animation.mp4',
    mimeType: 'video/mp4', gifPlayback, byteSize: bytes.length, sha256,
  });
  const asset = { gifPlayback, bytes: Buffer.from(bytes), mimeType: part.mimeType, fileName: part.fileName, byteSize: bytes.length, sha256 };
  pending.set(part.assetId, { runId, asset, expires: now + TTL });
  setTimeout(() => pending.delete(part.assetId), TTL).unref();
  return part;
}

export function takeAnimationAsset(runId: string, part: AttachmentPart): ResolvedDeliveryAsset {
  const item = pending.get(part.assetId);
  if (!item || item.expires <= Date.now() || item.runId !== runId || part.disposition !== 'inline'
    || part.mimeType !== item.asset.mimeType || part.fileName !== item.asset.fileName
    || part.byteSize !== item.asset.byteSize || part.sha256 !== item.asset.sha256) {
    throw new Error('animation_asset_unavailable');
  }
  pending.delete(part.assetId);
  return item.asset;
}

export function animationCheckpoint(envelope: DeliveryEnvelope): string | undefined {
  const video = envelope.parts.find((part): part is AttachmentPart => part.kind === 'attachment' && part.mimeType === 'video/mp4');
  if (!video) return;
  const item = pending.get(video.assetId);
  if (item?.runId === envelope.runId) return item.asset.bytes.toString('base64');
}

export function restoreAnimation(envelope: DeliveryEnvelope, encoded?: string): DeliveryEnvelope {
  const parts = envelope.parts.map(part => {
    if (part.kind !== 'attachment' || part.mimeType !== 'video/mp4') return part;
    if (!encoded || encoded.length > Math.ceil(MAX_BYTES / 3) * 4) throw Error('animation_checkpoint_missing');
    const bytes = Buffer.from(encoded, 'base64');
    if (bytes.length !== part.byteSize || createHash('sha256').update(bytes).digest('hex') !== part.sha256) {
      throw Error('animation_checkpoint_invalid');
    }
    const restored = registerAnimationAsset(envelope.runId, bytes, part.gifPlayback);
    return part.caption ? { ...restored, caption: part.caption } : restored;
  });
  return { ...envelope, parts };
}
