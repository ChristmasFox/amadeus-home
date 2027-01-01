import { isPromise } from 'node:util/types';

const isolation = Symbol.for('amadeus.whatsapp.single-text');
export type Native = {
  body?: string; unchanged?: boolean; audio?: boolean; transcript?: string; provenance?: string;
  transport?: {
    senderJid?: string; senderE164?: string; groupJid?: string;
    forwarded?: boolean; batched?: boolean; fromMe?: boolean; plainText?: boolean;
    singleText?: { [isolation]?: Promise<boolean> };
  };
};
export type Turn = {
  session: string; messageId: string; owner: string; sender: string; account: string;
  body: string; to: string; at: number; single: Promise<boolean>;
  run?: string; claimed?: boolean;
};
export const phone = (value?: string) => /^(?:whatsapp:)?\+?([1-9]\d{6,14})(?:@s\.whatsapp\.net)?$/u.exec(value ?? '')?.[1];
export const fresh = (at: number) => Number.isSafeInteger(at) && at <= Date.now() + 999 && Date.now() - at < 120_000;
export const quoted = (v: { replyToId?: string; replyToIdFull?: string; replyToBody?: string; replyToSender?: string; replyToIsQuote?: boolean }) =>
  v.replyToIsQuote || [v.replyToId, v.replyToIdFull, v.replyToBody, v.replyToSender].some(x => x !== undefined);

export function createPowerTracker() {
  const turns = new Map<string, Turn>();
  const seen = new Set<string>();
  const running = new Map<string, Turn>();

  // Supersede the previous turn before checking the new body's eligibility.
  function begin(slot: string, messageKey: string, at: number) {
    const prior = turns.get(slot);
    if (!fresh(at) || (prior && prior.at > at) || seen.has(messageKey)) return false;
    turns.delete(slot);
    return true;
  }

  function remember(slot: string, messageKey: string, turn: Omit<Turn, 'single'>, transport: NonNullable<Native['transport']>) {
    const single = transport.singleText === undefined ? Promise.resolve(true) : transport.singleText?.[isolation];
    if (!isPromise(single) || seen.size >= 256) return;
    seen.add(messageKey);
    const entry = { ...turn, single: single.catch(() => false) };
    turns.set(slot, entry);
    setTimeout(() => {
      seen.delete(messageKey);
      if (turns.get(slot) === entry) turns.delete(slot);
    }, 331_000).unref();
  }

  return { turns, running, begin, remember };
}
