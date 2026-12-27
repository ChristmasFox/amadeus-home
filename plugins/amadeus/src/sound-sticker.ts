import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { validateAnimatedSticker } from './animated-sticker.js';

type Receipt = { messageId: string; providerAccepted: boolean; delivered: boolean };
export type SoundSender = {
  assertSendReady(jid: string): Promise<void>;
  sendOwnerSoundSticker(jid: string, payload: { sticker: Buffer; sound: Buffer; seconds: number }, id: string): Promise<Receipt>;
};

function decode(value: unknown, max: number) {
  if (typeof value !== 'string' || !value.length || value.length > 4 * Math.ceil(max / 3))
    throw Error('invalid_request');
  const bytes = Buffer.from(value, 'base64');
  if (bytes.length > max || bytes.toString('base64') !== value) throw Error('invalid_request');
  return bytes;
}

export function opusSeconds(sound: Buffer): Promise<number> {
  if (sound.toString('latin1', 0, 4) !== 'OggS' || sound.indexOf('OpusHead') !== 27 + sound[26]!)
    throw Error('invalid_audio');
  return new Promise((resolve, reject) => {
    const child = execFile('/usr/bin/ffmpeg', ['-v', 'error', '-xerror', '-protocol_whitelist', 'pipe',
      '-f', 'ogg', '-c:a', 'opus', '-i', 'pipe:0', '-map', '0:a:0', '-ac', '1', '-ar', '16000', '-f', 's16le', 'pipe:1'],
    { encoding: 'buffer', timeout: 5000, maxBuffer: 320000 }, (err, pcm) => {
      if (err || !pcm.length) return reject(Error('invalid_audio'));
      resolve(Math.ceil(pcm.length / 32000));
    });
    child.stdin?.on('error', () => {});
    child.stdin?.end(sound);
  });
}

export function soundDelivery(owner: () => Promise<string | undefined>, listener: () => SoundSender | undefined,
  validate = validateAnimatedSticker, duration = opusSeconds) {
  const receipts = new Map<string, Promise<Receipt>>();
  return async (params: Record<string, unknown>) => {
    const { sticker, sound, idempotencyKey } = params;
    if (Object.keys(params).length !== 3 || typeof idempotencyKey !== 'string' ||
        !/^[a-zA-Z0-9_-]{12,96}$/u.test(idempotencyKey)) throw Error('invalid_request');
    const image = decode(sticker, 500000);
    const audio = decode(sound, 256000);
    const target = await owner();
    if (!target || !/^[1-9]\d{6,14}$/u.test(target)) throw Error('owner_unavailable');
    const id = createHash('sha256').update('sound-sticker:' + target + ':' + idempotencyKey).digest('hex').slice(0, 32).toUpperCase();
    const prior = receipts.get(id);
    if (prior) return prior;
    const send = async () => {
      await validate(image);
      const seconds = await duration(audio);
      const sender = listener();
      if (!sender?.sendOwnerSoundSticker) throw Error('owner_unavailable');
      const jid = target + '@s.whatsapp.net';
      await sender.assertSendReady(jid);
      if (await owner() !== target) throw Error('owner_unavailable');
      const result = await sender.sendOwnerSoundSticker(jid, { sticker: image, sound: audio, seconds }, id);
      if (result?.providerAccepted !== true || result.messageId !== id) throw Error('missing_receipt');
      return { messageId: id, providerAccepted: true, delivered: result.delivered === true };
    };
    if (receipts.size >= 128) receipts.delete(receipts.keys().next().value!);
    const task = send();
    receipts.set(id, task);
    return task;
  };
}
