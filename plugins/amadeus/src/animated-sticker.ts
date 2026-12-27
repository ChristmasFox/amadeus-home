import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { TEST_GROUP_IDS } from '@agent/identity';
import { getChannelRuntimeContext } from 'openclaw/plugin-sdk/channel-runtime-context';
import type { OpenClawPluginApi } from 'openclaw/plugin-sdk/core';

type Listener = {
  assertSendReady(group: string): Promise<void>;
  sendSticker(group: string, bytes: Buffer, options: { messageId: string }, animated: true):
    Promise<{ providerAccepted?: boolean; messageId?: string }>;
};
type Controller = { getActiveListener(): Listener | undefined };

const check = `
from PIL import Image
import sys, io
im = Image.open(io.BytesIO(sys.stdin.buffer.read()), formats=["WEBP"])
if sys.argv[1] == "static":
    if im.size != (512,512) or im.n_frames != 1:
        raise ValueError()
    im.load()
    sys.exit(0)
if im.size != (512,512) or not 2 <= im.n_frames <= 150 or im.info.get("loop") != 0:
    raise ValueError()
total = 0
for n in range(im.n_frames):
    im.seek(n)
    im.load()
    duration = im.info["duration"]
    total += duration
    if duration < 20 or total > 10000:
        raise ValueError()
`;

export function validateAnimatedSticker(bytes: Buffer): Promise<void> {
  return validateWebP(bytes, 'animated');
}

export function validateStaticSticker(bytes: Buffer): Promise<void> {
  return validateWebP(bytes, 'static');
}

function validateWebP(bytes: Buffer, kind: 'static' | 'animated'): Promise<void> {
  if (!bytes.length || bytes.length > (kind === 'static' ? 100000 : 500000)) throw Error('invalid_sticker_size');
  const failure = kind === 'static' ? 'invalid_sticker' : 'invalid_animation';
  return new Promise((resolve, reject) => {
    const child = execFile('/usr/bin/python3', ['-I', '-c', check, kind], {
      timeout: 6000, maxBuffer: 4096, env: { PATH: '/usr/bin:/bin' },
    }, error => error ? reject(Error(failure)) : resolve());
    child.stdin!.on('error', () => reject(Error(failure)));
    child.stdin!.end(bytes);
  });
}

export function animatedStickerDelivery(listener: () => Listener | undefined, validate = validateAnimatedSticker) {
  const receipts = new Map<string, Promise<string>>();
  return async (params: Record<string, unknown>) => {
    const { group, buffer, idempotencyKey } = params;
    if (Object.keys(params).length !== 3 || typeof group !== 'string' || !TEST_GROUP_IDS.has(group) ||
        typeof idempotencyKey !== 'string' || !/^[a-zA-Z0-9_-]{12,96}$/u.test(idempotencyKey) ||
        typeof buffer !== 'string' || !buffer.length || buffer.length > 666668) throw Error('invalid_request');
    const bytes = Buffer.from(buffer, 'base64');
    if (bytes.toString('base64') !== buffer) throw Error('invalid_encoding');
    const messageId = createHash('sha256').update(group).update(':').update(idempotencyKey).digest('hex').slice(0,32).toUpperCase();
    const existing = receipts.get(messageId);
    if (existing) return existing;
    const send = async () => {
      await validate(bytes);
      const sender = listener();
      if (!sender?.sendSticker) throw Error('mayuri_unavailable');
      await sender.assertSendReady(group);
      const receipt = await sender.sendSticker(group, bytes, { messageId }, true);
      if (!receipt.providerAccepted || receipt.messageId !== messageId) throw Error('missing_receipt');
      return messageId;
    };
    if (receipts.size >= 128) receipts.delete(receipts.keys().next().value!);
    const task = send();
    receipts.set(messageId, task);
    return task;
  };
}

export function registerAnimatedSticker(api: OpenClawPluginApi) {
  const deliver = animatedStickerDelivery(() => {
    const controller = getChannelRuntimeContext({
      channelRuntime: api.runtime.channel, channelId: 'whatsapp', accountId: 'mayuri', capability: 'connection-controller',
    }) as Controller | undefined;
    return controller?.getActiveListener();
  });
  api.registerGatewayMethod('amadeus.sticker.preview', async ({ params, respond }) => {
    try { respond(true, { messageId: await deliver(params) }); }
    catch (error) {
      const reason = error instanceof Error && /^(invalid_request|invalid_encoding|invalid_sticker_size|invalid_animation|mayuri_unavailable|missing_receipt)$/.test(error.message)
        ? error.message : 'delivery_failed';
      respond(false, undefined, { code: 'UNAVAILABLE', message: reason });
    }
  }, { scope: 'operator.admin' });
}
