import { takeAnimationAsset } from './animation-assets.js';
import type { AttachmentPart } from './delivery-envelope.js';
import type { ResolvedDeliveryAsset } from './delivery-assets.js';
import type { AttachmentPrimitive, DeliveryReceipt } from './delivery-settlement.js';

export type WhatsAppAttachmentProvider = Readonly<{
  sendImage(asset: ResolvedDeliveryAsset, caption?: string): Promise<DeliveryReceipt>;
  sendVideo?(asset: ResolvedDeliveryAsset, caption?: string): Promise<DeliveryReceipt>;
  sendDocument(asset: ResolvedDeliveryAsset): Promise<DeliveryReceipt>;
}>;
export function createWhatsAppAttachmentSender(resolveAsset: (part: AttachmentPart) => Promise<ResolvedDeliveryAsset>, provider: WhatsAppAttachmentProvider, runId?: string) {
  return async (part: AttachmentPart): Promise<DeliveryReceipt & { providerPrimitive: AttachmentPrimitive }> => {
    if (part.mimeType === 'video/mp4') {
      if (!runId || !provider.sendVideo) throw new Error('animation_port_unavailable');
      return { ...await provider.sendVideo(takeAnimationAsset(runId, part), part.caption), providerPrimitive: 'video' };
    }
    const asset = await resolveAsset(part);
    if (part.disposition === 'document') return { ...await provider.sendDocument(asset), providerPrimitive: 'document' };
    return { ...await provider.sendImage(asset, part.caption), providerPrimitive: 'image' };
  };
}
