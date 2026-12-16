import { readFileSync } from 'node:fs';
import { TEST_GROUP_IDS } from './thinking-level.js';

export type SaulIdentity = { e164: string; lid: string };
export const saulHint = '索尔·古德曼（Saul Goodman）是群里另一位 AI。遇到律师梗、想听他吐槽或请他搭话时，可偶尔用 @Saul 邀请他。只提到他时写名字即可，不要每次都叫他，不要回 @ 机器人或要求对方继续互相点名。';

// The operator pins both forms of the same linked WhatsApp identity outside the repo.
// Never learn an AI identity from a display name or a chat instruction.
export function saulForGroup(targetFile: string, group: string, purpose?: 'voice-pair'): SaulIdentity | undefined {
  if (!/^\d+(?:-\d+)?@g\.us$/u.test(group)) return;
  try {
    const mainGroup = readFileSync(targetFile, 'utf8').trim();
    if (group !== mainGroup && !(purpose === 'voice-pair' && TEST_GROUP_IDS.has(group))) return;
    const record = JSON.parse(readFileSync(targetFile + '.saul.json', 'utf8'));
    if (record.group === mainGroup && typeof record.e164 === 'string' && /^\+[1-9]\d{6,14}$/u.test(record.e164)
      && typeof record.lid === 'string' && /^\d{6,20}@lid$/u.test(record.lid)) {
      return { e164: record.e164, lid: record.lid };
    }
  } catch { /* unconfigured group */ }
}

export function resolveSaul(text: string, peer: SaulIdentity, allow: boolean) {
  let woke = false;
  const message = text.replace(/(?<![\w.])@(?:saul(?:\s+goodman)?\b|goodman\b|(?:索尔[·・ ]?)?古德曼|索尔|律师)|@\+?\d{6,20}(?!\d)/giu, marker => {
    const digits = marker.replace(/^@\+?/u, '');
    if (/^\d/u.test(digits) && '+' + digits !== peer.e164 && digits + '@lid' !== peer.lid) return marker;
    if (!allow || woke) return '古德曼';
    woke = true;
    return '@' + peer.e164;
  });
  return { message, woke };
}
