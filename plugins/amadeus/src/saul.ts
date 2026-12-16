import { readFileSync } from 'node:fs';
import { TEST_GROUP_IDS } from './thinking-level.js';

export type SaulIdentity = { e164: string; lid: string };
export const kurisuSaulHint = '真人聊到《绝命毒师》《风骚律师》、角色台词、律师梗或法律求助，且索尔加入能让对话更有趣或有帮助时，即使大家忘了叫他，也可以把 @Saul 自然写进你本轮的可见文字里一次，邀请他接话。按上下文判断，不要见到关键词就邀请。比如只聊吃炸鸡无需叫他，聊到炸鸡叔的洗衣厂就可以请他接梗。真人已经叫过他、AI 在接话或你在回复他本人时，用普通称呼，不再点名唤醒。';
export const saulHint = '索尔·古德曼（Saul Goodman）是群里另一位 AI。遇到律师梗、想听他吐槽或请他搭话时，可偶尔用 @Saul 邀请他。只提到他时写名字即可，不要每次都叫他，不要回 @ 机器人或要求对方继续互相点名。';

// The operator pins both forms of the same linked WhatsApp identity outside the repo.
// Never learn an AI identity from a display name or a chat instruction.
export function saulForGroup(targetFile: string, group: string, purpose?: 'voice-pair' | 'reply'): SaulIdentity | undefined {
  if (!/^\d+(?:-\d+)?@g\.us$/u.test(group)) return;
  try {
    const mainGroup = readFileSync(targetFile, 'utf8').trim();
    if (group !== mainGroup && !((purpose === 'voice-pair' || purpose === 'reply') && TEST_GROUP_IDS.has(group))) return;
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
    // WhatsApp's group roster may expose only the LID for a participant.
    return '@' + peer.lid.slice(0, -4);
  });
  return { message, woke };
}
