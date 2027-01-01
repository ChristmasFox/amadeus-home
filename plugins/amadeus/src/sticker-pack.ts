import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import type { OpenClawPluginApi } from 'openclaw/plugin-sdk/core';
import { getChannelRuntimeContext } from 'openclaw/plugin-sdk/channel-runtime-context';
import { ownerRouting } from './config.js';
import { ownerDigits } from './dm-digest.js';
import { StickerLocalFailure } from './sticker-render.js';
import { soundDelivery, type SoundSender } from './sound-sticker.js';
import { stickerLimit } from './mayuri-art.js';

export type StickerPack = {
  name: string;
  stickerPackId: string;
  trayIconFileName: string;
  stickers: { fileName: string; isAnimated: boolean; mimetype: string }[];
  archive: Buffer;
  preview: Buffer;
};
type PackReceipt = { messageId: string; providerAccepted: boolean; delivered: boolean };
type PackListener = {
  assertSendReady(to: string): Promise<void>;
  sendOwnerStickerPack(to: string, pack: StickerPack, messageId: string): Promise<PackReceipt>;
};
type Controller = { getActiveListener(): (PackListener & SoundSender) | undefined };

// Use the image's existing Pillow runtime. Preserve WebP bytes (including
// animation) and produce a stored ZIP, a tray icon and the chat preview.
const build = String.raw`
import base64, hashlib, io, json, sys, zipfile
from PIL import Image

def png(im):
    out = io.BytesIO()
    im.save(out, format="PNG")
    return out.getvalue()

def encode(data):
    return base64.b64encode(data).decode("ascii")

request = json.load(sys.stdin)
tray = request["id"] + ".png"
archive = io.BytesIO()
preview = Image.new("RGBA", (600, 600))
count = len(request["stickers"])
preview_count = min(count, 9)
columns = 2 if preview_count <= 4 else 3
pitch = preview.width // columns
side = 5 * pitch // 6
rows = (preview_count + columns - 1) // columns
items = []
with zipfile.ZipFile(archive, "w", compression=zipfile.ZIP_STORED, allowZip64=False) as z:
    for index, encoded in enumerate(request["stickers"]):
        data = base64.b64decode(encoded, validate=True)
        with Image.open(io.BytesIO(data), formats=["WEBP"]) as image:
            animated = image.n_frames > 1
            if max(image.size) > 512 or image.n_frames > 150 or (animated and image.size != (512, 512)):
                raise ValueError()
            if len(data) > (500000 if animated else 100000):
                raise ValueError()
            if animated and image.info.get("loop") != 0:
                raise ValueError()
            first = image.convert("RGBA")
            duration = 0
            for frame in range(image.n_frames):
                image.seek(frame)
                image.load()
                if animated:
                    duration += image.info["duration"]
                    if image.info["duration"] < 20 or duration > 10000:
                        raise ValueError()
        # A saved member sticker may be smaller than the native pack canvas.
        if first.size != (512, 512):
            canvas = Image.new("RGBA", (512, 512))
            canvas.alpha_composite(first, ((512 - first.width) // 2, (512 - first.height) // 2))
            first = canvas
            for quality in (100, 85, 70, 50, 35):
                out = io.BytesIO()
                first.save(out, format="WEBP", lossless=quality == 100, quality=quality)
                data = out.getvalue()
                if len(data) <= 100000:
                    break
            else:
                raise ValueError()
        name = encode(hashlib.sha256(data).digest()).replace("/", "-") + ".webp"
        if name in z.namelist():
            raise ValueError()
        z.writestr(name, data)
        items.append({"fileName": name, "isAnimated": animated, "mimetype": "image/webp"})
        if not index:
            icon = png(first.resize((252, 252), Image.Resampling.LANCZOS))
        if index < preview_count:
            row, col = divmod(index, columns)
            cells = min(columns, preview_count - row * columns)
            x = (preview.width - (cells - 1) * pitch - side) // 2 + col * pitch
            y = (preview.height - (rows - 1) * pitch - side) // 2 + row * pitch
            preview.alpha_composite(first.resize((side, side), Image.Resampling.LANCZOS), (x, y))
    z.writestr(tray, icon)
print(json.dumps({"stickers": items, "archive": encode(archive.getvalue()), "preview": encode(png(preview))}))
`;

export function preparePack(name: string, id: string, stickers: string[]): Promise<StickerPack> {
  return new Promise((resolve, reject) => {
    const child = execFile('/usr/bin/python3', ['-I', '-c', build], {
      timeout: 30_000, maxBuffer: 32 * 1024 * 1024, env: { PATH: '/usr/bin:/bin' },
    }, (error, output) => {
      if (error?.killed || error?.code === 'EAGAIN') return reject(new StickerLocalFailure('pack_busy'));
      if (error) return reject(Error('invalid_stickers'));
      try {
        const result = JSON.parse(output);
        resolve({
          name, stickerPackId: id, trayIconFileName: id + '.png', stickers: result.stickers,
          archive: Buffer.from(result.archive, 'base64'), preview: Buffer.from(result.preview, 'base64'),
        });
      } catch { reject(Error('invalid_stickers')); }
    });
    child.stdin!.on('error', () => reject(Error('invalid_stickers')));
    child.stdin!.end(JSON.stringify({ id, stickers }));
  });
}

// Admin preview has no recipient or account parameter and is never an agent
// tool. A lost receipt must not turn one pack into another send.
export function packDelivery(owner: () => Promise<string | undefined>, listener: () => PackListener | undefined,
  prepare = preparePack) {
  const receipts = new Map<string, Promise<PackReceipt>>();
  return async (params: Record<string, unknown>) => {
    const { name, idempotencyKey, stickers, stickerPackId } = params;
    const expectedKeys = stickerPackId === undefined ? 3 : 4;
    if (Object.keys(params).length !== expectedKeys || typeof name !== 'string' || !name.trim() || name.length > 64 || /\p{C}/u.test(name) ||
        typeof idempotencyKey !== 'string' || !/^[a-zA-Z0-9_-]{12,96}$/u.test(idempotencyKey) ||
        (stickerPackId !== undefined && (typeof stickerPackId !== 'string' || !/^[0-9A-F]{32}$/u.test(stickerPackId))) ||
        !Array.isArray(stickers) || stickers.length < 2 || stickers.length > stickerLimit(false) || new Set(stickers).size !== stickers.length ||
        !stickers.every(b => typeof b === 'string' && b.length > 0 && b.length <= 666668 && Buffer.from(b, 'base64').toString('base64') === b)) {
      throw Error('invalid_request');
    }
    const target = await owner();
    if (!target || !/^[1-9]\d{6,14}$/u.test(target)) throw Error('owner_unavailable');
    const id = createHash('sha256').update('sticker-pack:' + target + ':' + idempotencyKey).digest('hex').slice(0, 32).toUpperCase();
    const packId = typeof stickerPackId === 'string' ? stickerPackId : id;
    const existing = receipts.get(id);
    if (existing) return existing;
    const send = async () => {
      const pack = await prepare(name.trim(), packId, stickers);
      const sender = listener();
      if (!sender?.sendOwnerStickerPack) throw Error('owner_unavailable');
      const jid = target + '@s.whatsapp.net';
      await sender.assertSendReady(jid);
      if (await owner() !== target) throw Error('owner_unavailable');
      const receipt = await sender.sendOwnerStickerPack(jid, pack, id);
      if (receipt?.providerAccepted !== true || receipt.messageId !== id) throw Error('missing_receipt');
      return { messageId: id, providerAccepted: true, delivered: receipt.delivered === true };
    };
    if (receipts.size >= 128) receipts.delete(receipts.keys().next().value!);
    const task = send();
    receipts.set(id, task);
    return task;
  };
}

export function registerStickerPackPreview(api: OpenClawPluginApi) {
  const owner = async () => ownerRouting(api).ownerWhatsappAccountId === 'secondary' ? ownerDigits(api) : undefined;
  const listener =
    () => (getChannelRuntimeContext({
      channelRuntime: api.runtime.channel, channelId: 'whatsapp', accountId: 'secondary', capability: 'connection-controller',
    }) as Controller | undefined)?.getActiveListener();
  const deliver = packDelivery(owner, listener);
  const sound = soundDelivery(owner, listener);
  api.registerGatewayMethod('amadeus.sticker.sound.preview', async ({ params, respond }) => {
    try { respond(true, await sound(params)); }
    catch (error) {
      const reason = error instanceof Error && /^(invalid_request|invalid_audio|invalid_animation|invalid_sticker_size|owner_unavailable|missing_receipt)$/u.test(error.message)
        ? error.message : 'delivery_failed';
      respond(false, undefined, { code: 'UNAVAILABLE', message: reason });
    }
  }, { scope: 'operator.admin' });
  api.registerGatewayMethod('amadeus.sticker.pack.preview', async ({ params, respond }) => {
    try { respond(true, await deliver(params)); }
    catch (error) {
      const reason = error instanceof Error && /^(invalid_request|invalid_stickers|owner_unavailable|missing_receipt)$/u.test(error.message)
        ? error.message : 'delivery_failed';
      respond(false, undefined, { code: 'UNAVAILABLE', message: reason });
    }
  }, { scope: 'operator.admin' });
}
