import { Type } from 'typebox';

export const introFields = {
  receiptText: Type.Optional(Type.String({ description: '用自己的口吻说一句中文。委托时自然提到由真由理来创作，怎么说随你，别给她提作画要求。' })),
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

export function singleImageReceipt(input: TaskIntro) {
  const intro = taskIntro(input);
  const limit = '普通生图单次最多 1 张，本次画 1 张。';
  return intro && intro.length + limit.length + 3 <= 120 ? intro + ' · ' + limit : limit;
}
