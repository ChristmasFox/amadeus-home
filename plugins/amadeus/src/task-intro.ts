import { Type } from 'typebox';

export const introFields = {
  receiptText: Type.Optional(Type.String({ description: '本轮接单时说的一句中文，结合委托内容和角色口吻，转交时自然提及真由理。' })),
  receiptEmoji: Type.Optional(Type.String({ description: '接单时对原消息的反应，单个贴合语境的 emoji。' })),
};

export type TaskIntro = { receiptText?: unknown; receiptEmoji?: unknown };

const singleEmoji = new RegExp('^\\p{RGI_Emoji}$', 'v');

export function taskIntro(input: TaskIntro, handoff: boolean) {
  const text = typeof input.receiptText === 'string' ? input.receiptText.trim() : '';
  const icon = typeof input.receiptEmoji === 'string' ? input.receiptEmoji.trim() : '';
  const emoji = icon.length <= 32 && singleEmoji.test(icon) ? icon : '';
  const safe = text && text.length <= 120
    && !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}@＠<>\[\]`{}]|https?:|MEDIA:|NO_REPLY|HEARTBEAT_OK/iu.test(text);
  return {
    ack: safe ? (!handoff && emoji ? emoji + ' ' + text : text) : '',
    reaction: handoff ? emoji : '',
  };
}
