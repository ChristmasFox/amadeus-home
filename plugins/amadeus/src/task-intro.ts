import { Type } from 'typebox';

export const introFields = {
  receiptText: Type.Optional(Type.String({ description: '本轮接单时说的一句中文，结合委托内容和角色口吻，委托时不必反复介绍分工。' })),
  receiptEmoji: Type.Optional(Type.String({ description: '兼容旧版，留空。任务反应由系统管理。' })),
};

export type TaskIntro = { receiptText?: unknown; receiptEmoji?: unknown };

const leadingEmoji = new RegExp('^(?:\\p{RGI_Emoji} *)+', 'v');

export function taskIntro(input: TaskIntro) {
  const text = typeof input.receiptText === 'string' ? input.receiptText.trim().replace(leadingEmoji, '') : '';
  const safe = text && text.length <= 120
    && !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}@＠<>\[\]`{}]|https?:|MEDIA:|NO_REPLY|HEARTBEAT_OK/iu.test(text);
  return safe ? text : '';
}
