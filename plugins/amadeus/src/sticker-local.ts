import { setTimeout as delay } from 'node:timers/promises';

type LocalFault = 'render_busy' | 'render_timeout' | 'render_transport' | 'render_rejected' | 'render_credential' | 'pack_busy';

export class StickerLocalFailure extends Error {
  constructor(readonly reason: LocalFault) {
    super('sticker_' + reason);
  }
}

export async function localStickerStep<T>(run: () => Promise<T>, active: () => boolean, retry: (cause: LocalFault) => void) {
  try {
    return await run();
  } catch (error) {
    if (!(error instanceof StickerLocalFailure) || !active() ||
        error.reason === 'render_rejected' || error.reason === 'render_credential') throw error;
    retry(error.reason);
    await delay(250);
    if (!active()) throw Error('sticker_cancelled');
    return run();
  }
}
