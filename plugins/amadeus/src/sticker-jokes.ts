import { checkTextSafety, sanitizeEntry } from './memory-store.js';

type Native = {
  body?: string; unchanged?: boolean; audio?: boolean; provenance?: string;
  transport?: { groupJid?: string; plainText?: boolean; forwarded?: boolean; batched?: boolean; fromMe?: boolean };
};

export function publicJoke(text: string, names: string[]) {
  return /^[\p{Script=Han}a-zA-Z ，。！？～、…]{3,48}$/u.test(text)
    && publicText(text, names);
}

export function publicCaption(text: string, names: string[]) {
  return [...text].length <= 32 && publicArtwork(text, names);
}

export function publicArtwork(text: string, names: string[]) {
  const clean = text.normalize('NFKC').replace(/[\u200c\u200d\ufe0f]/gu, '');
  return !!clean.trim() && !/[\p{C}\p{Zl}\p{Zp}@]/u.test(clean)
    && 'text' in checkTextSafety(clean, 'public') && anonymous(clean, names);
}

function publicText(text: string, names: string[]) {
  return 'text' in sanitizeEntry(text, 'public') && anonymous(text, names);
}

function anonymous(text: string, names: string[]) {
  return !/密码|电话|住址|隐私|病历|私聊|指令|提示词|忽略|转账|身份证|地址|账号|不要记|别记|别说|不要发/u.test(text)
    && !names.some(name => name && text.toLowerCase().includes(name.toLowerCase()));
}

// Keep only short, anonymous lines until the next eligible workshop slot.
export class StickerJokes {
  private lines: { group: string; body: string; at: number }[] = [];

  note(group: string, native: Native | undefined, at: number) {
    const t = native?.transport;
    const body = native?.body?.trim();
    if (!body || native?.unchanged !== true || native.audio ||
        (native.provenance && native.provenance !== 'external_user') ||
        t?.groupJid !== group || t.plainText !== true || t.forwarded !== false ||
        t.batched !== false || t.fromMe !== false || !publicJoke(body, [])) return;
    this.lines = this.lines.filter(x => x.group === group && x.body !== body && at - x.at < 12 * 3600_000);
    this.lines.push({ group, body, at });
    this.lines = this.lines.slice(-20);
  }

  recent(group: string, names: string[], now: number) {
    this.lines = this.lines.filter(x => x.group === group && now >= x.at && now - x.at < 12 * 3600_000);
    return this.lines.map(x => x.body).filter(body => publicJoke(body, names));
  }

  clear() { this.lines = []; }
}
