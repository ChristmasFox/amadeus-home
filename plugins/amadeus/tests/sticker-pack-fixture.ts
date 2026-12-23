import type { StickerPack } from '../src/sticker-pack.js';

export const blue = Buffer.from('524946462c000000574542505650384c200000002fffc17f000710d1fffe070402c9fede3314d1ff8cfffce73ffff9cf7ffef37f', 'hex');

export async function buildTestPack(name: string, id: string, cards: string[]): Promise<StickerPack> {
  return {
    name, stickerPackId: id, trayIconFileName: id + '.png',
    stickers: cards.map((card, index) => ({
      fileName: index + '.webp', isAnimated: Buffer.from(card, 'base64').toString().startsWith('motion:'), mimetype: 'image/webp',
    })),
    archive: Buffer.from(JSON.stringify(cards)), preview: Buffer.from('preview'),
  };
}

export function unpack(pack: StickerPack): Buffer[] {
  return (JSON.parse(pack.archive.toString()) as string[]).map(item => Buffer.from(item, 'base64'));
}
